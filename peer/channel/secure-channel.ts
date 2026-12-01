/**
 * SecureChannel - Kênh truyền thông bảo mật E2EE phi tập trung (Zero SPOF / Zero KDC)
 *
 * Cơ chế mật mã học thực tế:
 * 1. BẮT TAY KHÓA PHIÊN (ECDH X25519 + Ed25519):
 *    - Sinh cặp khóa tạm thời X25519 (Forward Secrecy).
 *    - Ký xác thực bằng cặp khóa Ed25519 gắn với Node ID (chống MITM).
 *    - Dẫn xuất khóa phiên 256-bit qua HKDF-SHA256.
 * 2. MÃ HÓA NỘI DUNG XÁC THỰC (AEAD):
 *    - Mã hóa đầu-cuối payload bằng AES-256-GCM với Nonce ngẫu nhiên 12-byte duy nhất.
 *    - Gắn Additional Authenticated Data (AAD) để bảo vệ sender/receiver/type/seq.
 * 3. CHỐNG PHÁT LẠI (ANTI-REPLAY):
 *    - Bộ nhớ đệm Nonce (Seen Nonce Cache) theo cặp (sender, nonce), tự dọn dẹp tránh tràn RAM.
 * 4. MÃ HÓA HỘP THƯ OFFLINE (ECIES / SEALED-BOX):
 *    - Dùng X25519 tĩnh của người nhận + ephemeral X25519 + AES-256-GCM + chữ ký Ed25519.
 */

import crypto from "node:crypto";
import { IChannel, MessageHandler } from "../../common/channel.js";
import {
  BaseMessage,
  MessageType,
  PeerInfo,
  KeyExchangeInitPayload,
  KeyExchangeRespPayload
} from "../../common/protocol.js";
import { signEd25519, verifyEd25519 } from "../../common/checksum.js";
import { generateNodeIdFromPublicKey, MailboxMessage } from "../dht/dht-types.js";
import { PlainChannel } from "./plain-channel.js";
import { Logger } from "../../common/logger.js";

export interface PeerIdentityBundle {
  publicKey: string;
  privateKey: string;
  nodeId: string;
  x25519PublicKey: string;
  x25519PrivateKey: string;
}

export interface SecureChannelConfig {
  listenHost: string;
  listenPort: number;
  logger: Logger;
  localName: string;
  getIdentity: () => PeerIdentityBundle;
  resolvePeerInfo: (peerName: string) => PeerInfo | null;
  sendControlMessage: (targetPeerName: string, message: BaseMessage, preferredRelay?: string) => Promise<boolean>;
  onPeerPublicKeyDiscovered?: (peerName: string, publicKey: string, x25519PublicKey?: string) => void;
}

interface E2EESession {
  key: Buffer;
  sessionId: string;
  peerPublicKey?: string;
  createdAt: number;
}

interface PendingInitState {
  peerName: string;
  privateKeyPem: string;
  expiresAt: number;
}

const E2EE_ENCRYPTED_TYPES = new Set<MessageType>([
  MessageType.CHAT,
  MessageType.CHAT_ACK,
  MessageType.FILE_META,
  MessageType.FILE_CHUNK,
  MessageType.FILE_ACK
]);

const NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_NONCES = 20000;

export class SecureChannel implements IChannel {
  private transport: PlainChannel;
  private sessionKeys: Map<string, E2EESession> = new Map();
  private pendingHandshakes: Map<string, Promise<boolean>> = new Map();
  private pendingInitKeys: Map<string, PendingInitState> = new Map();
  private pendingResolvers: Map<string, (ok: boolean) => void> = new Map();
  private seenNonces: Map<string, number> = new Map();
  private nonceCleanupTimer: NodeJS.Timeout | null = null;

  constructor(private cfg: SecureChannelConfig) {
    this.transport = new PlainChannel(cfg.listenHost, cfg.listenPort, cfg.logger);
  }

  public async init(): Promise<void> {
    await this.transport.init();
    this.nonceCleanupTimer = setInterval(() => this.pruneExpiredNonces(), 60000);
    this.nonceCleanupTimer.unref();
    this.cfg.logger.info(
      "SECURITY",
      `🔐 [E2EE-SECURITY] SecureChannel (X25519 + Ed25519 + AES-256-GCM, Zero KDC) sẵn sàng tại cổng ${this.cfg.listenPort}`,
      undefined,
      { direction: "INTERNAL", messageType: "E2EE_INIT", actor: this.cfg.localName }
    );
  }

  public simulateBlockEndpoint(ip: string, port: number, blocked: boolean = true): void {
    this.transport.simulateBlockEndpoint(ip, port, blocked);
  }

  public sendMessage(targetIp: string, targetPort: number, message: BaseMessage): Promise<boolean> {
    return this.transport.sendMessage(targetIp, targetPort, message);
  }

  public onReceive(handler: MessageHandler): void {
    this.transport.onReceive(handler);
  }

  public isSecure(): boolean {
    return true;
  }

  public shouldEncryptType(type: MessageType): boolean {
    return E2EE_ENCRYPTED_TYPES.has(type);
  }

  public hasSession(peerName: string): boolean {
    return this.sessionKeys.has(peerName);
  }

  public getSessionId(peerName: string): string | undefined {
    return this.sessionKeys.get(peerName)?.sessionId;
  }

  public invalidateSession(peerName: string): void {
    const existing = this.sessionKeys.get(peerName);
    if (existing) {
      existing.key.fill(0);
      this.sessionKeys.delete(peerName);
    }
  }

  private setSession(peerName: string, session: E2EESession): void {
    this.invalidateSession(peerName);
    this.sessionKeys.set(peerName, session);
  }

  private checkAndRecordNonce(sender: string, nonce: string | null | undefined): boolean {
    if (!nonce) return false;
    const key = `${sender}:${nonce}`;
    if (this.seenNonces.has(key)) {
      return false;
    }
    this.seenNonces.set(key, Date.now());
    if (this.seenNonces.size > MAX_SEEN_NONCES) {
      this.pruneExpiredNonces();
    }
    return true;
  }

  private pruneExpiredNonces(): void {
    const cutoff = Date.now() - NONCE_TTL_MS;
    for (const [k, ts] of this.seenNonces.entries()) {
      if (ts < cutoff) {
        this.seenNonces.delete(k);
      }
    }
  }

  private buildAad(msg: Pick<BaseMessage, "type" | "message_id" | "sender" | "receiver" | "seq">): Buffer {
    return Buffer.from(`${msg.type}:${msg.message_id}:${msg.sender}:${msg.receiver}:${msg.seq}`);
  }

  /**
   * Kiểm tra Public Key hợp lệ chống MITM dựa trên danh bạ DHT / Node ID
   */
  private verifyTrustedPublicKey(peerName: string, claimedPubKey?: string): { valid: boolean; publicKey?: string; error?: string } {
    const knownPeer = this.cfg.resolvePeerInfo(peerName);
    if (knownPeer?.publicKey && claimedPubKey && knownPeer.publicKey !== claimedPubKey) {
      return { valid: false, error: `PublicKey gửi lên không khớp khóa Ed25519 đã biết của '${peerName}' (nghi ngờ MITM).` };
    }
    const pubKey = knownPeer?.publicKey || claimedPubKey;
    if (!pubKey) {
      return { valid: false, error: `Không có Public Key Ed25519 để xác thực '${peerName}'.` };
    }
    if (knownPeer?.nodeId) {
      const derivedId = generateNodeIdFromPublicKey(pubKey).toLowerCase();
      if (derivedId !== knownPeer.nodeId.toLowerCase()) {
        return { valid: false, error: `SHA1(PublicKey) không khớp Node ID của '${peerName}'.` };
      }
    }
    return { valid: true, publicKey: pubKey };
  }

  /**
   * Đảm bảo có khóa phiên ECDH X25519 + Ed25519 với targetPeerName trước khi mã hóa gửi đi
   */
  public async ensureSession(targetPeerName: string): Promise<boolean> {
    if (this.sessionKeys.has(targetPeerName)) {
      return true;
    }

    const existingPromise = this.pendingHandshakes.get(targetPeerName);
    if (existingPromise) {
      return existingPromise;
    }

    const handshakePromise = this.performHandshake(targetPeerName).finally(() => {
      this.pendingHandshakes.delete(targetPeerName);
    });
    this.pendingHandshakes.set(targetPeerName, handshakePromise);
    return handshakePromise;
  }

  private async performHandshake(targetPeerName: string): Promise<boolean> {
    const identity = this.cfg.getIdentity();
    const { publicKey: ephPubObj, privateKey: ephPrivObj } = crypto.generateKeyPairSync("x25519");
    const ephPubPem = ephPubObj.export({ type: "spki", format: "pem" }).toString();
    const ephPrivPem = ephPrivObj.export({ type: "pkcs8", format: "pem" }).toString();

    const msgId = crypto.randomUUID();
    const ts = Date.now();
    const signStr = `INIT:${this.cfg.localName}:${targetPeerName}:${ephPubPem}:${ts}:${msgId}`;
    const signature = signEd25519(signStr, identity.privateKey);

    const initMsg: BaseMessage<KeyExchangeInitPayload> = {
      type: MessageType.KEY_EXCHANGE_INIT,
      message_id: msgId,
      sender: this.cfg.localName,
      receiver: targetPeerName,
      seq: 0,
      timestamp: ts,
      payload: {
        ephemeralPublicKey: ephPubPem,
        signature,
        senderPublicKey: identity.publicKey,
        x25519PublicKey: identity.x25519PublicKey,
        timestamp: ts
      },
      nonce: crypto.randomBytes(12).toString("base64"),
      mac_or_signature: signature
    };

    this.pendingInitKeys.set(msgId, {
      peerName: targetPeerName,
      privateKeyPem: ephPrivPem,
      expiresAt: ts + 10000
    });

    const waitPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingInitKeys.delete(msgId);
        this.pendingResolvers.delete(msgId);
        resolve(false);
      }, 4500);

      this.pendingResolvers.set(msgId, (ok: boolean) => {
        clearTimeout(timer);
        this.pendingResolvers.delete(msgId);
        resolve(ok);
      });
    });

    const sent = await this.cfg.sendControlMessage(targetPeerName, initMsg);
    if (!sent) {
      const resolver = this.pendingResolvers.get(msgId);
      this.pendingInitKeys.delete(msgId);
      if (resolver) resolver(false);
      return false;
    }

    return waitPromise;
  }

  /**
   * Xử lý gói tin KEY_EXCHANGE_INIT từ Peer đối phương (trực tiếp hoặc qua Mesh Relay)
   */
  public async handleKeyExchangeInit(msg: BaseMessage<KeyExchangeInitPayload>, relayedBy?: string): Promise<void> {
    if (!this.checkAndRecordNonce(msg.sender, msg.nonce)) {
      this.cfg.logger.warn("SECURITY", `🚫 [ANTI-REPLAY] Phát hiện KEY_EXCHANGE_INIT trùng lặp nonce từ '${msg.sender}'.`);
      return;
    }

    const payload = msg.payload;
    const trustCheck = this.verifyTrustedPublicKey(msg.sender, payload.senderPublicKey);
    if (!trustCheck.valid || !trustCheck.publicKey) {
      this.cfg.logger.error("SECURITY", `🚫 [MITM BLOCKED] ${trustCheck.error}`);
      return;
    }

    const expectedStr = `INIT:${msg.sender}:${this.cfg.localName}:${payload.ephemeralPublicKey}:${payload.timestamp}:${msg.message_id}`;
    if (!verifyEd25519(expectedStr, payload.signature, trustCheck.publicKey)) {
      this.cfg.logger.error("SECURITY", `🚫 [MITM BLOCKED] Chữ ký số Ed25519 trong KEY_EXCHANGE_INIT từ '${msg.sender}' không hợp lệ!`);
      return;
    }

    const identity = this.cfg.getIdentity();
    const { publicKey: ephPubObj, privateKey: ephPrivObj } = crypto.generateKeyPairSync("x25519");
    const ephPubPem = ephPubObj.export({ type: "spki", format: "pem" }).toString();
    const ephPrivPem = ephPrivObj.export({ type: "pkcs8", format: "pem" }).toString();

    const sharedSecret = crypto.diffieHellman({
      privateKey: crypto.createPrivateKey(ephPrivPem),
      publicKey: crypto.createPublicKey(payload.ephemeralPublicKey)
    });
    const sessionKey = Buffer.from(
      crypto.hkdfSync("sha256", sharedSecret, Buffer.from(msg.message_id), "p2p-e2ee-aes256gcm-v1", 32)
    );
    const sessionId = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 12);

    this.setSession(msg.sender, {
      key: sessionKey,
      sessionId,
      peerPublicKey: trustCheck.publicKey,
      createdAt: Date.now()
    });
    this.cfg.onPeerPublicKeyDiscovered?.(msg.sender, trustCheck.publicKey, payload.x25519PublicKey);

    const respId = crypto.randomUUID();
    const respTs = Date.now();
    const respSignStr = `RESP:${this.cfg.localName}:${msg.sender}:${msg.message_id}:${ephPubPem}:${respTs}:${respId}`;
    const respSignature = signEd25519(respSignStr, identity.privateKey);

    const respMsg: BaseMessage<KeyExchangeRespPayload> = {
      type: MessageType.KEY_EXCHANGE_RESP,
      message_id: respId,
      sender: this.cfg.localName,
      receiver: msg.sender,
      seq: 0,
      timestamp: respTs,
      payload: {
        req_id: msg.message_id,
        ephemeralPublicKey: ephPubPem,
        signature: respSignature,
        senderPublicKey: identity.publicKey,
        x25519PublicKey: identity.x25519PublicKey,
        timestamp: respTs
      },
      nonce: crypto.randomBytes(12).toString("base64"),
      mac_or_signature: respSignature
    };

    await this.cfg.sendControlMessage(msg.sender, respMsg, relayedBy);

    this.cfg.logger.info(
      "SECURITY",
      `🔐 [E2EE HANDSHAKE] Bắt tay ECDH X25519 + Ed25519 với '${msg.sender}' hoàn tất (Session: ${sessionId}${relayedBy ? `, qua Relay: ${relayedBy}` : ""})`,
      { sessionId, peer: msg.sender, relayedBy },
      { direction: "INTERNAL", messageType: "E2EE_HANDSHAKE", peer: msg.sender, traceId: msg.message_id, actor: this.cfg.localName }
    );
  }

  /**
   * Xử lý gói tin KEY_EXCHANGE_RESP để hoàn tất khóa phiên E2EE phía khởi tạo
   */
  public handleKeyExchangeResp(msg: BaseMessage<KeyExchangeRespPayload>): void {
    const payload = msg.payload;
    const pending = this.pendingInitKeys.get(payload.req_id);
    if (!pending) return;

    if (!this.checkAndRecordNonce(msg.sender, msg.nonce)) {
      this.cfg.logger.warn("SECURITY", `🚫 [ANTI-REPLAY] Phát hiện KEY_EXCHANGE_RESP trùng lặp nonce từ '${msg.sender}'.`);
      return;
    }

    const trustCheck = this.verifyTrustedPublicKey(msg.sender, payload.senderPublicKey);
    if (!trustCheck.valid || !trustCheck.publicKey) {
      this.cfg.logger.error("SECURITY", `🚫 [MITM BLOCKED] ${trustCheck.error}`);
      this.pendingInitKeys.delete(payload.req_id);
      this.pendingResolvers.get(payload.req_id)?.(false);
      return;
    }

    const expectedStr = `RESP:${msg.sender}:${this.cfg.localName}:${payload.req_id}:${payload.ephemeralPublicKey}:${payload.timestamp}:${msg.message_id}`;
    if (!verifyEd25519(expectedStr, payload.signature, trustCheck.publicKey)) {
      this.cfg.logger.error("SECURITY", `🚫 [MITM BLOCKED] Chữ ký Ed25519 trong KEY_EXCHANGE_RESP từ '${msg.sender}' không hợp lệ!`);
      this.pendingInitKeys.delete(payload.req_id);
      this.pendingResolvers.get(payload.req_id)?.(false);
      return;
    }

    const sharedSecret = crypto.diffieHellman({
      privateKey: crypto.createPrivateKey(pending.privateKeyPem),
      publicKey: crypto.createPublicKey(payload.ephemeralPublicKey)
    });
    const sessionKey = Buffer.from(
      crypto.hkdfSync("sha256", sharedSecret, Buffer.from(payload.req_id), "p2p-e2ee-aes256gcm-v1", 32)
    );
    const sessionId = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 12);

    this.setSession(msg.sender, {
      key: sessionKey,
      sessionId,
      peerPublicKey: trustCheck.publicKey,
      createdAt: Date.now()
    });
    this.cfg.onPeerPublicKeyDiscovered?.(msg.sender, trustCheck.publicKey, payload.x25519PublicKey);

    this.pendingInitKeys.delete(payload.req_id);
    this.cfg.logger.info(
      "SECURITY",
      `🔐 [E2EE HANDSHAKE] Đã thiết lập khóa phiên AES-256-GCM với '${msg.sender}' (Session: ${sessionId})`,
      { sessionId, peer: msg.sender },
      { direction: "INTERNAL", messageType: "E2EE_HANDSHAKE", peer: msg.sender, traceId: payload.req_id, actor: this.cfg.localName }
    );
    this.pendingResolvers.get(payload.req_id)?.(true);
  }

  /**
   * Mã hóa đầu-cuối thông điệp gửi đi bằng AES-256-GCM + AAD + Nonce duy nhất
   */
  public async sealOutgoingMessage(targetPeerName: string, message: BaseMessage): Promise<BaseMessage | null> {
    const ready = await this.ensureSession(targetPeerName);
    if (!ready) {
      return null;
    }

    const session = this.sessionKeys.get(targetPeerName);
    if (!session) {
      return null;
    }

    const sealed: BaseMessage = { ...message };
    const iv = crypto.randomBytes(12);
    const aad = this.buildAad(sealed);
    const cipher = crypto.createCipheriv("aes-256-gcm", session.key, iv);
    cipher.setAAD(aad);

    const plaintext = Buffer.from(JSON.stringify(sealed.payload), "utf-8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    sealed.nonce = iv.toString("base64");
    sealed.mac_or_signature = authTag.toString("base64");
    sealed.payload = {
      __e2ee: true,
      alg: "AES-256-GCM",
      sid: session.sessionId,
      ct: ciphertext.toString("base64")
    };

    return sealed;
  }

  /**
   * Giải mã và kiểm chứng Anti-Replay + GCM Auth Tag cho gói tin đến
   */
  public openIncomingMessage(msg: BaseMessage): {
    valid: boolean;
    reason?: "DOWNGRADE_REJECTED" | "REPLAY_DETECTED" | "UNKNOWN_SESSION" | "AUTH_TAG_FAILED";
    error?: string;
  } {
    if (!this.shouldEncryptType(msg.type)) {
      return { valid: true };
    }

    const encPayload = msg.payload;
    if (!encPayload || encPayload.__e2ee !== true || typeof encPayload.ct !== "string") {
      return {
        valid: false,
        reason: "DOWNGRADE_REJECTED",
        error: `Từ chối gói tin [${msg.type}] không được mã hóa AES-256-GCM.`
      };
    }

    if (!msg.nonce || !msg.mac_or_signature) {
      return {
        valid: false,
        reason: "AUTH_TAG_FAILED",
        error: "Thiếu Nonce hoặc GCM Authentication Tag."
      };
    }

    if (!this.checkAndRecordNonce(msg.sender, msg.nonce)) {
      return {
        valid: false,
        reason: "REPLAY_DETECTED",
        error: `Phát hiện tấn công phát lại (Replay Attack): trùng nonce '${msg.nonce.slice(0, 10)}...' từ '${msg.sender}'.`
      };
    }

    const session = this.sessionKeys.get(msg.sender);
    if (!session || (encPayload.sid && session.sessionId !== encPayload.sid)) {
      return {
        valid: false,
        reason: "UNKNOWN_SESSION",
        error: `Chưa có hoặc lệch khóa phiên E2EE '${encPayload.sid}' với '${msg.sender}'.`
      };
    }

    try {
      const iv = Buffer.from(msg.nonce, "base64");
      const authTag = Buffer.from(msg.mac_or_signature, "base64");
      const ciphertext = Buffer.from(encPayload.ct, "base64");
      const aad = this.buildAad(msg);

      const decipher = crypto.createDecipheriv("aes-256-gcm", session.key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);

      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
      msg.payload = JSON.parse(plaintext);
      return { valid: true };
    } catch {
      return {
        valid: false,
        reason: "AUTH_TAG_FAILED",
        error: "Xác thực AES-256-GCM Tag thất bại (gói tin bị giả mạo hoặc sai khóa phiên)."
      };
    }
  }

  /**
   * Mã hóa tin nhắn Offline gửi lên DHT Distributed Mailbox (ECIES X25519 + AES-256-GCM + Ed25519)
   */
  public sealOfflineMailbox(
    recipientName: string,
    recipientX25519Pub: string | undefined,
    message_id: string,
    body: string
  ): { body: string; nonce: string; mac_or_signature: string } {
    const identity = this.cfg.getIdentity();
    const iv = crypto.randomBytes(12);
    const ivB64 = iv.toString("base64");

    if (recipientX25519Pub) {
      const { publicKey: ephPubObj, privateKey: ephPrivObj } = crypto.generateKeyPairSync("x25519");
      const ephPubPem = ephPubObj.export({ type: "spki", format: "pem" }).toString();
      const sharedSecret = crypto.diffieHellman({
        privateKey: ephPrivObj,
        publicKey: crypto.createPublicKey(recipientX25519Pub)
      });
      const encKey = Buffer.from(
        crypto.hkdfSync("sha256", sharedSecret, Buffer.from(message_id), "p2p-offline-mailbox-v1", 32)
      );
      const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
      cipher.setAAD(Buffer.from(`OFFLINE:${message_id}:${this.cfg.localName}:${recipientName}`));
      const ct = Buffer.concat([cipher.update(Buffer.from(body, "utf-8")), cipher.final()]);
      const tagB64 = cipher.getAuthTag().toString("base64");
      const ctB64 = ct.toString("base64");
      const sigB64 = signEd25519(`OFFLINE:${message_id}:${ctB64}:${ivB64}`, identity.privateKey);
      encKey.fill(0);

      return {
        body: JSON.stringify({
          __e2ee_offline: true,
          alg: "X25519-ECIES-AES256GCM",
          epk: ephPubPem,
          ct: ctB64,
          spk: identity.publicKey
        }),
        nonce: ivB64,
        mac_or_signature: `${tagB64}.${sigB64}`
      };
    }

    const sigB64 = signEd25519(`OFFLINE_PLAIN:${message_id}:${body}`, identity.privateKey);
    return { body, nonce: ivB64, mac_or_signature: sigB64 };
  }

  /**
   * Giải mã tin nhắn Offline lấy từ DHT Distributed Mailbox
   */
  public openOfflineMailbox(item: MailboxMessage, trustedSenderPubKey?: string): { valid: boolean; body: string; encrypted: boolean; error?: string } {
    try {
      const parsed = JSON.parse(item.body);
      if (parsed && parsed.__e2ee_offline === true && typeof parsed.ct === "string" && typeof parsed.epk === "string") {
        if (!item.nonce || !item.mac_or_signature) {
          return { valid: false, body: item.body, encrypted: true, error: "Thiếu nonce hoặc chữ ký mailbox" };
        }
        const [tagB64, sigB64] = item.mac_or_signature.split(".");
        const verifyKey = trustedSenderPubKey || parsed.spk;
        if (trustedSenderPubKey && parsed.spk && trustedSenderPubKey !== parsed.spk) {
          return { valid: false, body: item.body, encrypted: true, error: "PublicKey người gửi offline không khớp danh bạ" };
        }
        if (verifyKey && sigB64) {
          const sigOk = verifyEd25519(`OFFLINE:${item.message_id}:${parsed.ct}:${item.nonce}`, sigB64, verifyKey);
          if (!sigOk) {
            return { valid: false, body: item.body, encrypted: true, error: "Chữ ký Ed25519 trên mailbox offline không hợp lệ" };
          }
        }

        const identity = this.cfg.getIdentity();
        const sharedSecret = crypto.diffieHellman({
          privateKey: crypto.createPrivateKey(identity.x25519PrivateKey),
          publicKey: crypto.createPublicKey(parsed.epk)
        });
        const decKey = Buffer.from(
          crypto.hkdfSync("sha256", sharedSecret, Buffer.from(item.message_id), "p2p-offline-mailbox-v1", 32)
        );
        const decipher = crypto.createDecipheriv("aes-256-gcm", decKey, Buffer.from(item.nonce, "base64"));
        decipher.setAAD(Buffer.from(`OFFLINE:${item.message_id}:${item.sender}:${this.cfg.localName}`));
        decipher.setAuthTag(Buffer.from(tagB64, "base64"));
        const plain = Buffer.concat([decipher.update(Buffer.from(parsed.ct, "base64")), decipher.final()]).toString("utf-8");
        decKey.fill(0);
        return { valid: true, body: plain, encrypted: true };
      }
    } catch (e: any) {
      if (item.body.startsWith("{") && item.body.includes("__e2ee_offline")) {
        return { valid: false, body: item.body, encrypted: true, error: e.message };
      }
    }

    if (trustedSenderPubKey && item.mac_or_signature && !item.mac_or_signature.includes(".")) {
      const ok = verifyEd25519(`OFFLINE_PLAIN:${item.message_id}:${item.body}`, item.mac_or_signature, trustedSenderPubKey);
      if (!ok) {
        return { valid: false, body: item.body, encrypted: false, error: "Chữ ký Ed25519 mailbox không hợp lệ" };
      }
    }
    return { valid: true, body: item.body, encrypted: false };
  }

  public async close(): Promise<void> {
    if (this.nonceCleanupTimer) {
      clearInterval(this.nonceCleanupTimer);
      this.nonceCleanupTimer = null;
    }
    for (const session of this.sessionKeys.values()) {
      session.key.fill(0);
    }
    this.sessionKeys.clear();
    this.pendingInitKeys.clear();
    for (const resolve of this.pendingResolvers.values()) {
      resolve(false);
    }
    this.pendingResolvers.clear();
    this.pendingHandshakes.clear();
    this.seenNonces.clear();
    await this.transport.close();
  }
}
