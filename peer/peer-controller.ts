/**
 * PeerController - Bộ điều phối cốt lõi của Peer Backend
 * Kết nối Registry, quản lý danh sách Peer, điều phối Chat 1-1, PostgreSQL Store và Hàng đợi tin offline.
 */

import net from "node:net";
import crypto from "node:crypto";
import { Pool } from "pg";
import {
  BaseMessage,
  MessageType,
  PeerInfo,
  RegisterPayload,
  RegisterAckPayload,
  HeartbeatAckPayload,
  ChatPayload,
  ChatAckPayload,
  PeerLeftPayload,
  RelayForwardPayload,
  RelayAckPayload,
  LamportClock,
  VectorClock,
  type VectorClockMap
} from "../common/protocol.js";
import { IChannel } from "../common/channel.js";
import { SecureChannel } from "./channel/secure-channel.js";
import { signEd25519, deriveStaticX25519FromEd25519 } from "../common/checksum.js";
import { MessageStore, MessageRecord } from "./db/message-store.js";
import { UserService } from "./db/user-service.js";
import { createDatabasePool } from "./db/connection.js";
import { FileSender, FileTransferProgress } from "./transfer/file-sender.js";
import { FileReceiver } from "./transfer/file-receiver.js";
import { Logger } from "../common/logger.js";
import { config } from "../common/config.js";
import { FrameDecoder, encodeFrame } from "../common/framing.js";
import { DhtNode } from "./dht/dht-node.js";
import { getMailboxKey, MailboxMessage, generateNodeIdFromPublicKey } from "./dht/dht-types.js";
import { MetricsCollector } from "./metrics/metrics-collector.js";

export interface PeerControllerOptions {
  displayName: string;
  tcpPort: number;
  ip?: string;
  publicKey?: string;
  privateKey?: string;
  nodeId?: string;
  registryHost?: string;
  registryPort?: number;
  bootstrapPeers?: Array<{ ip: string; port: number }>;
  discoveryMode?: "dht" | "registry" | "hybrid";
  dbPath?: string;
  pool?: Pool;
  downloadDir?: string;
  partitionHealingIntervalMs?: number;
}

export type UIEventCallback = (event: string, data: any) => void;

export class PeerController {
  public displayName: string;
  public readonly tcpPort: number;
  public readonly ip: string;
  public publicKey: string;
  private privateKey: string;
  public x25519PublicKey: string;
  private x25519PrivateKey: string;
  public nodeId: string;
  public readonly discoveryMode: "dht" | "registry" | "hybrid";
  public readonly bootstrapPeers: Array<{ ip: string; port: number }>;
  private registryHost: string;
  private registryPort: number;
  private pool: Pool;
  private ownsPool = false;
  private opts: PeerControllerOptions;
  private knownPeersCache: Map<string, PeerInfo> = new Map();

  private logger: Logger;
  private store!: MessageStore;
  private userService: UserService;
  private channel: SecureChannel;
  private fileSender: FileSender;
  private fileReceiver: FileReceiver;
  private dht: DhtNode;

  // Socket kết nối tới Registry để đăng ký và heartbeat (dùng trong chế độ registry / legacy)
  private registrySocket: net.Socket | null = null;
  private registryDecoder = new FrameDecoder();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  // Bảng theo dõi các peer đang online trong bộ nhớ (Tối ưu RAM)
  private onlinePeers: Map<string, PeerInfo> = new Map();

  // Định tuyến đa chặng Mesh Relay:
  // 1. Giả lập chặn kết nối trực tiếp (Firewall / NAT / lỗi kết nối LAN)
  private simulatedBlockedPeers: Set<string> = new Set();
  // 2. Bộ nhớ đệm Node chuyển tiếp ưu tiên (Reverse Path Caching): peerName -> relayPeerName
  private preferredRelays: Map<string, string> = new Map();
  // 3. Cache ID các phiên relay gần nhất để chống xử lý lặp gói tin (Deduplication)
  private processedRelaySessions: Set<string> = new Set();

  // Callbacks thông báo tới UI Bridge
  private uiListeners: UIEventCallback[] = [];
  private mailboxPollTimer: NodeJS.Timeout | null = null;
  private isCheckingMailbox = false;
  private isClosing = false;

  // Leslie Lamport Logical Clock & Vector Clock (Thứ tự sự kiện và Tính nhân quả)
  public readonly lamportClock: LamportClock;
  public readonly vectorClock: VectorClock;

  constructor(opts: PeerControllerOptions) {
    this.opts = opts;
    this.displayName = opts.displayName;
    this.tcpPort = opts.tcpPort;
    this.ip = opts.ip || "127.0.0.1";
    this.registryHost = opts.registryHost || config.registry.host;
    this.registryPort = opts.registryPort || config.registry.port;
    this.bootstrapPeers = opts.bootstrapPeers || [];

    if (opts.pool) {
      this.pool = opts.pool;
      this.ownsPool = false;
    } else {
      this.pool = createDatabasePool();
      this.ownsPool = true;
    }
    this.userService = new UserService(this.pool);

    // Tự động phân định chế độ Discovery:
    // 1. Nếu chỉ định opts.discoveryMode -> Dùng đúng mode đó
    // 2. Nếu có bootstrapPeers hoặc DISCOVERY_MODE="dht" -> Dùng "dht" (Pure P2P)
    // 3. Nếu opts.registryPort được truyền trong các bài test cũ -> Dùng "registry"
    // 4. Mặc định: "dht"
    if (opts.discoveryMode) {
      this.discoveryMode = opts.discoveryMode;
    } else if (this.bootstrapPeers.length > 0 || process.env.DISCOVERY_MODE === "dht") {
      this.discoveryMode = "dht";
    } else if (opts.registryPort) {
      this.discoveryMode = "registry";
    } else {
      this.discoveryMode = "dht";
    }

    this.logger = new Logger(`Peer:${this.displayName}`, config.peer.maxLogEntries);
    this.logger.enableFileLogging();

    // Khởi tạo Lamport Clock tạm thời (sẽ nạp từ DB trong start())
    this.lamportClock = new LamportClock(0);
    this.vectorClock = new VectorClock({ [this.displayName]: 0 });

    // Khởi tạo hoặc tải danh tính mật mã học (Ed25519 KeyPair, X25519 & Node ID 160-bit SHA-1)
    if (opts.publicKey && opts.privateKey) {
      this.publicKey = opts.publicKey;
      this.privateKey = opts.privateKey;
      this.nodeId = opts.nodeId || generateNodeIdFromPublicKey(this.publicKey);
    } else {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
      this.publicKey = publicKey.export({ type: "spki", format: "pem" }).toString();
      this.privateKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      this.nodeId = generateNodeIdFromPublicKey(this.publicKey);
    }
    const { publicKeyPem: staticXPub, privateKeyPem: staticXPriv } = deriveStaticX25519FromEd25519(this.privateKey);
    this.x25519PublicKey = staticXPub;
    this.x25519PrivateKey = staticXPriv;

    // Giai đoạn 2: Kích hoạt kênh bảo mật E2EE phi tập trung (ECDH X25519 + Ed25519 + AES-256-GCM)
    this.channel = new SecureChannel({
      listenHost: this.ip,
      listenPort: this.tcpPort,
      logger: this.logger,
      localName: this.displayName,
      getIdentity: () => {
        const currentPriv = this.x25519PrivateKey;
        return {
          publicKey: this.publicKey,
          privateKey: this.privateKey,
          nodeId: this.nodeId,
          x25519PublicKey: this.x25519PublicKey,
          x25519PrivateKey: currentPriv
        };
      },
      resolvePeerInfo: (peerName) => this.resolvePeerContact(peerName),
      sendControlMessage: async (targetPeerName, message, preferredRelay) => {
        const res = await this.sendMessageToPeer(targetPeerName, message, preferredRelay);
        return res.success;
      },
      onPeerPublicKeyDiscovered: (peerName, pubKey, x25519Pub) => {
        const cached = this.knownPeersCache.get(peerName);
        if (cached) {
          cached.publicKey = pubKey;
          if (x25519Pub) cached.x25519PublicKey = x25519Pub;
        }
      }
    });

    // Khởi tạo File Transfer engine tích hợp SHA-256, Chữ ký Ed25519 & Mesh Relay Routing
    this.fileSender = new FileSender(
      (target, msg, preferredRelay) => this.sendMessageToPeer(target, msg, preferredRelay),
      this.displayName,
      this.logger,
      (data) => ({
        signature: signEd25519(data, this.privateKey),
        publicKey: this.publicKey
      })
    );
    this.fileReceiver = new FileReceiver(
      (target, msg, preferredRelay) => this.sendMessageToPeer(target, msg, preferredRelay),
      this.displayName,
      this.logger,
      opts.downloadDir,
      (peerName) => this.resolvePeerContact(peerName)?.publicKey
    );

    // Khởi tạo Kademlia DHT Node (persistentStore sẽ gắn trong start())
    this.dht = new DhtNode({
      displayName: this.displayName,
      ip: this.ip,
      tcpPort: this.tcpPort,
      publicKey: this.publicKey,
      nodeId: this.nodeId,
      channel: this.channel,
      logger: this.logger,
      persistentStore: undefined,
      bootstrapPeers: this.bootstrapPeers,
      partitionHealingIntervalMs: opts.partitionHealingIntervalMs
    });
    this.dht.localInfo.x25519PublicKey = this.x25519PublicKey;

    // Lắng nghe sự kiện khám phá peer từ DHT
    this.dht.onPeerJoined((peer) => {
      if (!this.isSelfPeer(peer)) {
        // Nhận diện peer theo nodeId để tránh ghi đè khi 2 người cùng nhập --name Alice
        const peerKey = this.getPeerKey(peer);
        const wasAlreadyOnline = this.onlinePeers.has(peerKey);
        const normIp = peer.ip.trim().toLowerCase();
        // Loại bỏ định danh cũ nếu trước đó từng dùng chung ip:tcpPort
        for (const [existingKey, existingPeer] of this.onlinePeers.entries()) {
          if (
            existingKey !== peerKey &&
            existingPeer.ip.trim().toLowerCase() === normIp &&
            existingPeer.tcpPort === peer.tcpPort
          ) {
            this.onlinePeers.delete(existingKey);
          }
        }
        if (!wasAlreadyOnline) {
          this.channel.invalidateSession(peer.displayName);
        }
        const prevCached = this.knownPeersCache.get(peer.displayName);
        const mergedPeer: PeerInfo = {
          ...peer,
          x25519PublicKey: peer.x25519PublicKey || prevCached?.x25519PublicKey
        };
        this.onlinePeers.set(peerKey, mergedPeer);
        this.knownPeersCache.set(mergedPeer.displayName, mergedPeer);
        if (mergedPeer.nodeId) this.knownPeersCache.set(mergedPeer.nodeId.toLowerCase(), mergedPeer);
        if (this.store) {
          this.store.upsertPeer(mergedPeer).catch(() => {});
        }
        this.emitPeerLists().catch(() => {});
        this.flushPendingMessages(mergedPeer.displayName).catch(() => {});
        // Tự động kéo tin nhắn offline từ Distributed Mailbox khi topology mạng mở rộng
        this.checkDistributedMailbox().catch(() => {});
      }
    });

    this.dht.onPeerLeft((peer) => {
      const peerKey = this.getPeerKey(peer);
      this.onlinePeers.delete(peerKey);
      this.emitPeerLists().catch(() => {});
    });
  }

  private isSelfPeer(peer: PeerInfo): boolean {
    if (peer.nodeId && peer.nodeId.toLowerCase() === this.nodeId.toLowerCase()) {
      return true;
    }
    if (peer.publicKey && peer.publicKey === this.publicKey) {
      return true;
    }
    if (
      peer.ip &&
      peer.tcpPort &&
      peer.ip.trim().toLowerCase() === this.ip.trim().toLowerCase() &&
      peer.tcpPort === this.tcpPort
    ) {
      return true;
    }
    return false;
  }

  public setDisplayName(name: string): void {
    if (name && name !== this.displayName) {
      this.displayName = name;
      this.logger.info("SYSTEM", `Đã cập nhật danh tính node: ${name}`);
    }
  }

  private getPeerKey(peer: PeerInfo): string {
    return peer.nodeId ? peer.nodeId.toLowerCase() : peer.displayName;
  }

  public getLogger(): Logger {
    return this.logger;
  }

  public getStore(): MessageStore {
    return this.store;
  }

  public getUserService(): UserService {
    return this.userService;
  }

  public getDhtNode(): DhtNode {
    return this.dht;
  }

  public getNodeId(): string {
    return this.dht.localNodeId;
  }

  public getChannelStatus(): string {
    return this.channel.isSecure()
      ? "AES-256-GCM E2EE (X25519 + Ed25519, Zero KDC)"
      : "Plaintext (Chưa mã hóa - DHT Pure P2P)";
  }

  public onUIEvent(listener: UIEventCallback): void {
    this.uiListeners.push(listener);
  }

  private emitUI(event: string, data: any): void {
    for (const listener of this.uiListeners) {
      try {
        listener(event, data);
      } catch (e) {
        // Tránh lỗi UI ảnh hưởng tới controller
      }
    }
  }

  private async emitPeerLists(): Promise<void> {
    this.emitUI("PEER_LIST_UPDATE", this.getOnlinePeers());
    const known = await this.getKnownPeersForUI();
    this.emitUI("KNOWN_PEERS_UPDATE", known);
  }

  /**
   * Khởi động Peer Node
   */
  public async start(): Promise<void> {
    this.logger.info(
      "SYSTEM",
      `Khởi động Peer Node '${this.displayName}' trên cổng TCP ${this.tcpPort}... [Chế độ Discovery: ${this.discoveryMode.toUpperCase()}]`
    );

    // 0. Khởi tạo PostgreSQL MessageStore
    this.store = await MessageStore.create(this.pool, this.displayName);
    (this.dht as any).persistentStore = this.store;

    // Khôi phục Lamport Logical Clock từ DB
    const maxClock = await this.store.getSavedLamportClock();
    (this as any).lamportClock = new LamportClock(maxClock);
    (this as any).vectorClock = new VectorClock({ [this.displayName]: maxClock });

    // Khôi phục hoặc tạo danh tính mật mã học bền vững từ DB
    if (!this.opts.publicKey || !this.opts.privateKey) {
      const identity = await this.store.getOrGenerateIdentity(this.displayName);
      this.publicKey = identity.publicKey;
      this.privateKey = identity.privateKey;
      const derived = deriveStaticX25519FromEd25519(identity.privateKey);
      this.x25519PublicKey = derived.publicKeyPem;
      this.x25519PrivateKey = derived.privateKeyPem;
      this.nodeId = identity.nodeId;
      (this.dht as any).localNodeId = identity.nodeId;
      this.dht.localInfo.nodeId = identity.nodeId;
      this.dht.localInfo.publicKey = identity.publicKey;
      this.dht.localInfo.x25519PublicKey = this.x25519PublicKey;
    }

    // Nạp cache danh sách known peers từ DB
    const knownFromDb = await this.store.getKnownPeers();
    for (const p of knownFromDb) {
      this.knownPeersCache.set(p.displayName, p);
      if (p.nodeId) this.knownPeersCache.set(p.nodeId.toLowerCase(), p);
    }

    // 1. Khởi động P2P Channel
    await this.channel.init();

    // 2. Lắng nghe tin nhắn P2P từ các peer khác
    this.channel.onReceive((msg, from) => {
      this.handleIncomingP2PMessage(msg, from);
    });

    // 3. Khởi động DHT Node
    await this.dht.start();

    // 4. Gia nhập mạng theo chế độ đã chọn
    if (this.discoveryMode === "dht") {
      this.logger.info("DHT", "🚀 Mạng hoạt động chế độ Phi tập trung hoàn toàn (Pure P2P DHT Kademlia). Không cần Registry SPOF!");
      await this.dht.bootstrap(this.bootstrapPeers);
      await this.checkDistributedMailbox();
    } else if (this.discoveryMode === "registry") {
      await this.connectAndRegisterToRegistry();
    } else if (this.discoveryMode === "hybrid") {
      await this.dht.bootstrap(this.bootstrapPeers);
      await this.connectAndRegisterToRegistry();
      await this.checkDistributedMailbox();
    }

    // 5. Khởi động tiến trình kiểm tra định kỳ Distributed Mailbox trên DHT
    this.startMailboxPollLoop();
  }

  /**
   * Kết nối TCP tới Registry, gửi message REGISTER và duy trì HEARTBEAT
   */
  private async connectAndRegisterToRegistry(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.registrySocket = new net.Socket();

      this.registrySocket.connect(this.registryPort, this.registryHost, () => {
        this.logger.info("NETWORK", `Đã kết nối tới Registry tại ${this.registryHost}:${this.registryPort}`);

        // Gửi REGISTER message
        const regMsg: BaseMessage<RegisterPayload> = {
          type: MessageType.REGISTER,
          message_id: crypto.randomUUID(),
          sender: this.displayName,
          receiver: "REGISTRY",
          seq: 1,
          timestamp: Date.now(),
          payload: {
            ip: this.ip,
            tcpPort: this.tcpPort
          },
          nonce: null,
          mac_or_signature: null
        };

        this.registrySocket!.write(encodeFrame(regMsg));
      });

      this.registrySocket.on("data", (chunk: Buffer) => {
        this.registryDecoder.push(chunk, (msg: BaseMessage) => {
          this.handleRegistryMessage(msg, resolve, reject);
        });
      });

      this.registrySocket.on("error", (err: Error) => {
        this.logger.error("NETWORK", `Lỗi kết nối Registry: ${err.message}`);
      });

      this.registrySocket.on("close", () => {
        if (this.isClosing) return;
        this.logger.warn("NETWORK", "Mất kết nối với Registry. Sẽ thử kết nối lại sau 5s...");
        this.stopHeartbeat();
        setTimeout(() => {
          if (!this.isClosing) {
            this.connectAndRegisterToRegistry().catch(() => {});
          }
        }, config.peer.reconnectIntervalMs);
      });
    });
  }

  /**
   * Xử lý các phản hồi và sự kiện từ Registry
   */
  private handleRegistryMessage(
    msg: BaseMessage,
    onRegistered?: () => void,
    onRegisterError?: (err: Error) => void
  ): void {
    this.logger.info(
      "PROTOCOL",
      `Nhận thông điệp từ Registry: [${msg.type}]`,
      msg.payload,
      { direction: "IN", messageType: msg.type, peer: "REGISTRY" }
    );

    switch (msg.type) {
      case MessageType.REGISTER_ACK: {
        const payload = msg.payload as RegisterAckPayload;
        if (payload.status === "OK") {
          this.logger.info("PROTOCOL", `Đăng ký thành công! Danh sách peer online: ${payload.peers.length}`);

          // Cập nhật danh sách peer online
          this.onlinePeers.clear();
          for (const p of payload.peers) {
            if (p.displayName !== this.displayName) {
              this.onlinePeers.set(p.displayName, p);
              this.knownPeersCache.set(p.displayName, p);
              if (p.nodeId) this.knownPeersCache.set(p.nodeId.toLowerCase(), p);
              if (this.store) {
                this.store.upsertPeer(p).catch(() => {});
              }
            }
          }

          // Bắt đầu gửi Heartbeat định kỳ 5s
          this.startHeartbeat();

          this.emitPeerLists().catch(() => {});
          if (onRegistered) onRegistered();
        } else {
          const err = new Error(`Đăng ký bị từ chối: ${payload.reason}`);
          this.logger.error("PROTOCOL", err.message);
          this.emitUI("ERROR_ALERT", payload.reason || "Đăng ký thất bại");
          if (onRegisterError) onRegisterError(err);
        }
        break;
      }

      case MessageType.HEARTBEAT_ACK: {
        // Heartbeat thành công, không cần xử lý thêm
        break;
      }

      case MessageType.PEER_JOINED: {
        const p = msg.payload as PeerInfo;
        if (p.displayName !== this.displayName) {
          this.logger.info("PROTOCOL", `Peer mới online: '${p.displayName}' (${p.ip}:${p.tcpPort})`);
          this.onlinePeers.set(p.displayName, p);
          this.knownPeersCache.set(p.displayName, p);
          if (p.nodeId) this.knownPeersCache.set(p.nodeId.toLowerCase(), p);
          if (this.store) {
            this.store.upsertPeer(p).catch(() => {});
          }
          this.emitPeerLists().catch(() => {});

          // Khi peer đối tác vừa online, tự động gửi các tin nhắn đang chờ (Offline queue flush)
          this.flushPendingMessages(p.displayName).catch(() => {});
        }
        break;
      }

      case MessageType.PEER_LEFT: {
        const payload = msg.payload as PeerLeftPayload;
        this.logger.warn("PROTOCOL", `Peer offline: '${payload.displayName}' (${payload.reason})`);
        this.onlinePeers.delete(payload.displayName);
        this.emitPeerLists().catch(() => {});
        break;
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const interval = config.registry.heartbeatIntervalMs;
    this.heartbeatTimer = setInterval(() => {
      if (this.registrySocket && !this.registrySocket.destroyed) {
        const hb: BaseMessage = {
          type: MessageType.HEARTBEAT,
          message_id: crypto.randomUUID(),
          sender: this.displayName,
          receiver: "REGISTRY",
          seq: 0,
          timestamp: Date.now(),
          payload: {},
          nonce: null,
          mac_or_signature: null
        };
        this.registrySocket.write(encodeFrame(hb));
      }
    }, interval);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Giả lập chặn kết nối trực tiếp (Firewall / NAT / lỗi đường truyền mạng LAN)
   * Phục vụ kiểm thử định tuyến đa chặng Mesh Relay
   */
  public simulateFirewallBlock(peerName: string, blocked = true): void {
    if (blocked) {
      this.simulatedBlockedPeers.add(peerName);
      this.logger.warn("ROUTING", `🛡️ [FIREWALL SIMULATION] Đã kích hoạt tường lửa chặn kết nối trực tiếp với '${peerName}'`);
    } else {
      this.simulatedBlockedPeers.delete(peerName);
      this.logger.info("ROUTING", `🔓 [FIREWALL SIMULATION] Đã mở lại kết nối trực tiếp với '${peerName}'`);
    }

    const peer = this.resolvePeerContact(peerName);
    if (peer && (this.channel as any).simulateBlockEndpoint) {
      (this.channel as any).simulateBlockEndpoint(peer.ip, peer.tcpPort, blocked);
    }

    this.emitUI("FIREWALL_STATUS_UPDATE", { peer: peerName, blocked });
  }

  public isSimulatedBlocked(peerName: string): boolean {
    return this.simulatedBlockedPeers.has(peerName);
  }

  public getBlockedPeers(): string[] {
    return Array.from(this.simulatedBlockedPeers);
  }

  /**
   * Tìm kiếm thông tin liên lạc (IP:Port) của một Peer từ RAM, DHT hoặc SQLite
   * Hỗ trợ tìm kiếm theo cả Node ID (chính xác) và displayName (tên hiển thị)
   */
  public resolvePeerContact(target: string): PeerInfo | null {
    // 1. Thử tìm trực tiếp theo nodeId hoặc key trong onlinePeers
    let peer = this.onlinePeers.get(target) || this.onlinePeers.get(target.toLowerCase());
    if (peer && !this.isSelfPeer(peer)) return peer;

    // 2. Thử tìm theo displayName trong onlinePeers
    for (const p of this.onlinePeers.values()) {
      if (p.displayName === target && !this.isSelfPeer(p)) {
        return p;
      }
    }

    // 3. Thử tìm trong DHT Routing Table
    peer = this.dht
      .getKnownPeers()
      .find((p) => !this.isSelfPeer(p) && (p.nodeId?.toLowerCase() === target.toLowerCase() || p.displayName === target));
    if (peer) {
      this.onlinePeers.set(this.getPeerKey(peer), peer);
      return peer;
    }

    // 4. Thử tìm trong knownPeersCache (đồng bộ từ PostgreSQL Store)
    const stored = this.knownPeersCache.get(target) || this.knownPeersCache.get(target.toLowerCase());
    if (stored && !this.isSelfPeer(stored) && stored.displayName !== this.displayName) {
      return stored;
    }
    return null;
  }

  /**
   * Lấy danh sách các Peer trung gian tiềm năng để chuyển tiếp gói tin (Relay Candidates)
   */
  private getCandidateRelays(excludeTarget: string, excludeRoutes: string[] = []): PeerInfo[] {
    const list: PeerInfo[] = [];
    const seen = new Set<string>();

    const all = [
      ...Array.from(this.onlinePeers.values()),
      ...this.dht.getKnownPeers(),
      ...Array.from(this.knownPeersCache.values())
    ];

    for (const p of all) {
      if (
        !this.isSelfPeer(p) &&
        p.displayName !== this.displayName &&
        p.displayName !== excludeTarget &&
        !excludeRoutes.includes(p.displayName) &&
        !this.simulatedBlockedPeers.has(p.displayName) &&
        !seen.has(p.displayName)
      ) {
        seen.add(p.displayName);
        list.push(p);
      }
    }

    return list;
  }

  /**
   * Gửi thông điệp tới một peer mục tiêu:
   * 1. Thử gửi trực tiếp 1-chặng (Direct P2P Socket).
   * 2. Nếu đường truyền trực tiếp bị lỗi (hoặc bị chặn firewall/NAT), tự động kích hoạt định tuyến đa chặng (Mesh Relay) qua peer thứ 3.
   */
  public async sendMessageToPeer(
    targetPeerName: string,
    message: BaseMessage,
    preferredRelay?: string
  ): Promise<{ success: boolean; relayedVia?: string; route?: string[] }> {
    const targetContact = this.resolvePeerContact(targetPeerName);
    if (!targetContact && !this.simulatedBlockedPeers.has(targetPeerName)) {
      this.logger.warn(
        "ROUTING",
        `Peer '${targetPeerName}' hiện không online trong mạng. Không thể gửi hoặc định tuyến.`
      );
      return { success: false };
    }

    // Đảm bảo thông điệp luôn mang Lamport Logical Clock & Vector Clock theo dõi nhân quả
    if (message.lamport_clock === undefined || message.lamport_clock === null) {
      message.lamport_clock = this.lamportClock.tick();
    }
    if (!message.vector_clock) {
      message.vector_clock = this.vectorClock.tick(this.displayName);
    }

    // Mã hóa đầu-cuối (E2EE AES-256-GCM + ECDH X25519) nếu là dữ liệu nghiệp vụ người dùng
    let wireMessage: BaseMessage = message;
    if (this.channel.shouldEncryptType(message.type)) {
      const sealed = await this.channel.sealOutgoingMessage(targetPeerName, message);
      if (!sealed) {
        this.logger.warn(
          "SECURITY",
          `⚠️ [E2EE] Không thể thiết lập khóa phiên E2EE với '${targetPeerName}' cho [${message.type}].`
        );
        return { success: false };
      }
      wireMessage = sealed;
    }

    // 1. KIỂM TRA ĐƯỜNG TRUYỀN TRỰC TIẾP (1-HOP DIRECT SOCKET)
    const isDirectBlocked = this.simulatedBlockedPeers.has(targetPeerName);

    if (!isDirectBlocked) {
      const peer = targetContact;
      if (peer) {
        const sentDirect = await this.channel.sendMessage(peer.ip, peer.tcpPort, wireMessage);
        if (sentDirect) {
          this.logger.info(
            "ROUTING",
            `⚡ [DIRECT P2P] Gửi trực tiếp 1-chặng thành công tới '${targetPeerName}' (${peer.ip}:${peer.tcpPort})${wireMessage.payload?.__e2ee ? " [AES-256-GCM E2EE]" : ""}`,
            { messageType: message.type, target: targetPeerName, encrypted: Boolean(wireMessage.payload?.__e2ee) },
            { direction: "OUT", messageType: message.type, peer: targetPeerName }
          );
          return { success: true, route: [this.displayName, targetPeerName] };
        } else {
          this.logger.warn(
            "ROUTING",
            `⚠️ [DIRECT FAILED] Không thể kết nối trực tiếp tới '${targetPeerName}' (${peer.ip}:${peer.tcpPort}). Kích hoạt Mesh Relay đa chặng...`
          );
        }
      }
    } else {
      this.logger.warn(
        "ROUTING",
        `🛡️ [FIREWALL/NAT] Kết nối trực tiếp 1-chặng tới '${targetPeerName}' bị chặn bởi Firewall/NAT. Tự động chuyển hướng qua Mesh Relay...`
      );
    }

    // 2. KÍCH HOẠT ĐỊNH TUYẾN ĐA CHẶNG QUA PEER THỨ BA (MESH OVERLAY ROUTING)
    const candidates = this.getCandidateRelays(targetPeerName, [this.displayName]);

    // Ưu tiên relay đã biết (Reverse path caching) hoặc preferredRelay được chỉ định
    const relayToTryFirst = preferredRelay || this.preferredRelays.get(targetPeerName);
    if (relayToTryFirst) {
      const idx = candidates.findIndex((c) => c.displayName === relayToTryFirst);
      if (idx > -1) {
        const [preferred] = candidates.splice(idx, 1);
        candidates.unshift(preferred);
      }
    }

    if (candidates.length === 0) {
      this.logger.warn(
        "ROUTING",
        `❌ [MESH ROUTING] Không tìm thấy Peer trung gian nào khả dụng trong mạng để chuyển tiếp tới '${targetPeerName}'.`
      );
      return { success: false };
    }

    for (const relay of candidates) {
      const relaySessionId = crypto.randomUUID();
      const relayPayload: RelayForwardPayload = {
        relaySessionId,
        originSender: this.displayName,
        finalReceiver: targetPeerName,
        hopCount: 1,
        maxHops: 3,
        route: [this.displayName],
        innerMessage: wireMessage
      };

      const relayEnvelope: BaseMessage<RelayForwardPayload> = {
        type: MessageType.RELAY_FORWARD,
        message_id: crypto.randomUUID(),
        sender: this.displayName,
        receiver: relay.displayName,
        seq: 0,
        timestamp: Date.now(),
        payload: relayPayload,
        nonce: null,
        mac_or_signature: null
      };

      const sentToRelay = await this.channel.sendMessage(relay.ip, relay.tcpPort, relayEnvelope);
      if (sentToRelay) {
        const routePath = [this.displayName, relay.displayName, targetPeerName];
        this.preferredRelays.set(targetPeerName, relay.displayName);
        this.logger.info(
          "ROUTING",
          `🔀 [MESH RELAY] Đã định tuyến gói tin [${message.type}] qua Peer trung gian '${relay.displayName}' (Tuyến: ${routePath.join(" ➔ ")})`,
          { relaySessionId, route: routePath },
          { direction: "OUT", messageType: "RELAY_FORWARD", peer: relay.displayName, traceId: message.message_id, actor: this.displayName }
        );
        return {
          success: true,
          relayedVia: relay.displayName,
          route: routePath
        };
      } else {
        this.logger.warn(
          "ROUTING",
          `Không thể kết nối tới Peer trung gian '${relay.displayName}'. Đang thử peer kế tiếp...`
        );
      }
    }

    return { success: false };
  }

  /**
   * Xử lý gói tin định tuyến RELAY_FORWARD nhận được từ một Peer khác
   */
  private async handleRelayForwardMessage(
    relayPayload: RelayForwardPayload,
    from?: { ip: string; port: number }
  ): Promise<void> {
    const { relaySessionId, originSender, finalReceiver, hopCount, maxHops, route, innerMessage } = relayPayload;

    // 1. Chống xử lý lặp lại phiên relay (Deduplication)
    if (this.processedRelaySessions.has(relaySessionId)) {
      this.logger.warn("ROUTING", `[RELAY DROP] Bỏ qua gói tin relay trùng lặp session: ${relaySessionId}`);
      return;
    }
    this.processedRelaySessions.add(relaySessionId);
    // Tự động xóa khỏi cache sau 60s (unref để không block process shutdown)
    setTimeout(() => {
      this.processedRelaySessions.delete(relaySessionId);
    }, 60000).unref();

    // 2. NẾU ĐÍCH CUỐI CÙNG LÀ CHÍNH MÌNH (Destination reached!)
    if (finalReceiver === this.displayName) {
      const fullRoute = [...route, this.displayName];
      const directRelayPeer = route[route.length - 1]; // Peer trung gian trực tiếp chuyển cho mình (VD: Charlie)

      this.logger.info(
        "ROUTING",
        `🎯 [RELAY REACHED] Đã nhận gói tin [${innerMessage.type}] từ '${originSender}' qua tuyến Mesh Relay: [${fullRoute.join(" ➔ ")}] (Tổng số chặng: ${hopCount})`,
        { relaySessionId, fullRoute, innerType: innerMessage.type },
        { direction: "IN", messageType: "RELAY_FORWARD", peer: originSender, traceId: innerMessage.message_id, actor: this.displayName }
      );

      // Cập nhật reverse route cache để khi gửi lại ACK hoặc reply ta ưu tiên đi qua relay này
      if (directRelayPeer) {
        this.preferredRelays.set(originSender, directRelayPeer);
      }

      // Bóc tách gói tin gốc và xử lý nội bộ
      await this.handleIncomingP2PMessage(innerMessage, from, fullRoute, directRelayPeer);
      return;
    }

    // 3. NẾU MÌNH LÀ NODE TRUNG GIAN (INTERMEDIARY ROUTER - VD: CHARLIE)
    // 3.1 Chống lặp vòng định tuyến (Routing Loop Prevention)
    if (route.includes(this.displayName)) {
      this.logger.warn(
        "ROUTING",
        `⚠️ [RELAY LOOP] Phát hiện vòng lặp định tuyến! Tuyến: [${route.join(" ➔ ")}] đã đi qua '${this.displayName}'. Hủy gói tin.`,
        { relaySessionId }
      );
      return;
    }

    // 3.2 Kiểm tra giới hạn số chặng (TTL / Max Hops check)
    if (hopCount >= maxHops) {
      this.logger.warn(
        "ROUTING",
        `⚠️ [RELAY TTL EXCEEDED] Gói tin từ '${originSender}' tới '${finalReceiver}' vượt quá số chặng tối đa (${hopCount}/${maxHops}). Hủy gói tin.`,
        { relaySessionId }
      );
      return;
    }

    const isEncryptedInner = Boolean(innerMessage.payload && (innerMessage.payload as any).__e2ee);
    const cipherSnippet =
      isEncryptedInner && typeof (innerMessage.payload as any).ct === "string"
        ? `${(innerMessage.payload as any).ct.slice(0, 36)}...`
        : undefined;

    this.logger.info(
      "ROUTING",
      `🔄 [RELAY FORWARD] Node '${this.displayName}' đóng vai trò ROUTER CHUYỂN TIẾP ${isEncryptedInner ? "[E2EE CIPHERTEXT] " : ""}: '${originSender}' ➔ '${finalReceiver}' (Chặng ${hopCount + 1}/${maxHops})`,
      {
        relaySessionId,
        currentRoute: [...route, this.displayName],
        e2eeEncrypted: isEncryptedInner,
        payloadVisibleToRelay: cipherSnippet
          ? { alg: "AES-256-GCM", ciphertextPreview: cipherSnippet, note: "Node trung gian chỉ thấy bản mã, không giải mã được" }
          : innerMessage.type
      },
      { direction: "INTERNAL", messageType: "RELAY_FORWARD", peer: finalReceiver, traceId: innerMessage.message_id, actor: this.displayName }
    );

    const updatedRoute = [...route, this.displayName];
    const nextHopPayload: RelayForwardPayload = {
      ...relayPayload,
      hopCount: hopCount + 1,
      route: updatedRoute
    };

    const forwardEnvelope: BaseMessage<RelayForwardPayload> = {
      type: MessageType.RELAY_FORWARD,
      message_id: crypto.randomUUID(),
      sender: this.displayName,
      receiver: finalReceiver,
      seq: 0,
      timestamp: Date.now(),
      payload: nextHopPayload,
      nonce: null,
      mac_or_signature: null
    };

    // 3.3 Thử chuyển tiếp trực tiếp tới đích cuối cùng (finalReceiver)
    let targetContact = this.resolvePeerContact(finalReceiver);
    let forwarded = false;

    if (targetContact && !this.simulatedBlockedPeers.has(finalReceiver)) {
      forwarded = await this.channel.sendMessage(targetContact.ip, targetContact.tcpPort, forwardEnvelope);
      if (forwarded) {
        this.logger.info(
          "ROUTING",
          `✅ [RELAY SUCCESS] Đã chuyển tiếp thành công gói tin tới đích '${finalReceiver}' qua tuyến: [${updatedRoute.join(" ➔ ")} ➔ ${finalReceiver}]`
        );
        return;
      }
    }

    // 3.4 Nếu không gửi trực tiếp được tới finalReceiver, thử tìm relay kế tiếp (Dynamic Multi-hop Mesh)
    if (!forwarded && nextHopPayload.hopCount < nextHopPayload.maxHops) {
      const candidates = this.getCandidateRelays(finalReceiver, updatedRoute);
      for (const nextRelay of candidates) {
        forwardEnvelope.receiver = nextRelay.displayName;
        const sent = await this.channel.sendMessage(nextRelay.ip, nextRelay.tcpPort, forwardEnvelope);
        if (sent) {
          this.logger.info(
            "ROUTING",
            `🔀 [RELAY MULTI-HOP] Không kết nối trực tiếp được '${finalReceiver}', đã chuyển tiếp qua node phụ '${nextRelay.displayName}' (Chặng ${nextHopPayload.hopCount}/${nextHopPayload.maxHops})`
          );
          forwarded = true;
          break;
        }
      }
    }

    if (!forwarded) {
      this.logger.error(
        "ROUTING",
        `❌ [RELAY FAILED] Node '${this.displayName}' không thể tìm thấy đường chuyển tiếp tới '${finalReceiver}'. Gói tin bị hủy.`
      );
      if (innerMessage.type === MessageType.CHAT && originSender !== this.displayName) {
        const originContact = this.resolvePeerContact(originSender);
        const ackTargetIp = originContact?.ip || from?.ip;
        const ackTargetPort = originContact?.tcpPort || from?.port;
        if (ackTargetIp && ackTargetPort) {
          const dropAck: BaseMessage<RelayAckPayload> = {
            type: MessageType.RELAY_ACK,
            message_id: crypto.randomUUID(),
            sender: this.displayName,
            receiver: originSender,
            seq: 0,
            timestamp: Date.now(),
            payload: {
              relaySessionId,
              originSender,
              finalReceiver,
              status: "DROPPED",
              hopCount,
              reason: "TARGET_UNREACHABLE",
              innerMessageId: innerMessage.message_id
            },
            nonce: null,
            mac_or_signature: null
          };
          this.channel.sendMessage(ackTargetIp, ackTargetPort, dropAck).catch(() => {});
        }
      }
    }
  }

  /**
   * Xử lý gói tin P2P nhận được từ một Peer khác (trực tiếp hoặc qua Relay)
   */
  private async handleIncomingP2PMessage(
    msg: BaseMessage,
    from?: { ip: string; port: number },
    viaRoute?: string[],
    relayedBy?: string
  ): Promise<void> {
    // Nếu sender bị chặn đường truyền trực tiếp (Firewall/NAT/phân mảnh) và gói tin KHÔNG đi qua Relay
    if (!relayedBy && this.simulatedBlockedPeers.has(msg.sender)) {
      return;
    }

    // 1. Nếu là thông điệp thuộc giao thức DHT Kademlia, chuyển trực tiếp cho DHT Node xử lý
    if (msg.type.startsWith("DHT_")) {
      await this.dht.handleIncomingMessage(msg, from);
      return;
    }

    // 2. Nếu là gói tin định tuyến RELAY_FORWARD, chuyển cho Relay Router xử lý
    if (msg.type === MessageType.RELAY_FORWARD) {
      await this.handleRelayForwardMessage(msg.payload as RelayForwardPayload, from);
      return;
    }

    // 2a. Bắt tay trao đổi khóa phiên E2EE phi tập trung (ECDH X25519 + Ed25519)
    if (msg.type === MessageType.KEY_EXCHANGE_INIT) {
      await this.channel.handleKeyExchangeInit(msg, relayedBy);
      return;
    }
    if (msg.type === MessageType.KEY_EXCHANGE_RESP) {
      this.channel.handleKeyExchangeResp(msg);
      return;
    }

    // 2a-bis. Đồng bộ lại khóa phiên E2EE nếu đối tác vừa restart mất session RAM
    if (msg.type === MessageType.ERROR && msg.payload?.code === "E2EE_SESSION_RESET") {
      this.channel.invalidateSession(msg.sender);
      const retryMsgId = msg.payload?.message;
      if (retryMsgId && this.store) {
        const rec = await this.store.getMessage(retryMsgId);
        if (rec && rec.direction === "out" && rec.status !== "delivered") {
          this.logger.info("SECURITY", `🔄 [E2EE RESYNC] Thiết lập lại phiên mã hóa với '${msg.sender}' và gửi lại tin ${retryMsgId}...`);
          await this.attemptSendMessage(rec);
        }
      }
      return;
    }

    // 2b. Nếu node trung gian báo chuyển tiếp thất bại (target vừa tắt trước khi DHT kịp đánh dấu offline) -> fallback Mailbox
    if (msg.type === MessageType.RELAY_ACK) {
      const ack = msg.payload as RelayAckPayload;
      if (ack.status === "DROPPED" && ack.innerMessageId) {
        const rec = await this.store.getMessage(ack.innerMessageId);
        if (rec && rec.direction === "out" && rec.status !== "delivered") {
          this.logger.warn(
            "ROUTING",
            `⚠️ [RELAY DROPPED] Peer trung gian '${msg.sender}' không liên lạc được '${ack.finalReceiver}'. Chuyển tin nhắn ${rec.message_id} sang Distributed Mailbox trên DHT...`
          );
          await this.store.updateMessageStatus(rec.message_id, "pending");
          rec.status = "pending";
          this.emitUI("MESSAGE_STATUS_UPDATE", { message_id: rec.message_id, status: "pending" });
          await this.depositToDistributedMailbox(rec);
        }
      }
      return;
    }

    // 2c. Giải mã E2EE AES-256-GCM & kiểm chứng Anti-Replay cho gói tin nghiệp vụ
    const wasE2ee = Boolean(msg.payload && (msg.payload as any).__e2ee);
    if (this.channel.shouldEncryptType(msg.type)) {
      const openRes = this.channel.openIncomingMessage(msg);
      if (!openRes.valid) {
        this.logger.error(
          "SECURITY",
          `🚫 [E2EE REJECTED] Từ chối [${msg.type}] từ '${msg.sender}': ${openRes.error}`,
          { reason: openRes.reason, messageId: msg.message_id },
          { direction: "IN", messageType: msg.type, peer: msg.sender, traceId: msg.message_id, actor: this.displayName }
        );
        if (openRes.reason === "UNKNOWN_SESSION") {
          this.channel.invalidateSession(msg.sender);
          const resetMsg: BaseMessage = {
            type: MessageType.ERROR,
            message_id: crypto.randomUUID(),
            sender: this.displayName,
            receiver: msg.sender,
            seq: 0,
            timestamp: Date.now(),
            payload: { code: "E2EE_SESSION_RESET", message: msg.message_id },
            nonce: null,
            mac_or_signature: null
          };
          this.sendMessageToPeer(msg.sender, resetMsg, relayedBy).catch(() => {});
        }
        return;
      }
    }

    // Cập nhật Lamport Logical Clock & Vector Clock từ thông điệp nhận được
    if (msg.lamport_clock !== undefined && msg.lamport_clock !== null) {
      this.lamportClock.update(msg.lamport_clock);
    } else {
      this.lamportClock.tick();
    }
    this.vectorClock.update(msg.vector_clock, this.displayName);

    this.logger.info(
      "PROTOCOL",
      `Nhận [${msg.type}] từ peer '${msg.sender}' (seq: ${msg.seq}, Lamport: L${msg.lamport_clock ?? 0})${wasE2ee ? " [E2EE Decrypted]" : ""}${relayedBy ? ` [qua Relay: ${relayedBy}]` : ""}`,
      msg.payload,
      { direction: "IN", messageType: msg.type, peer: msg.sender, traceId: msg.message_id, actor: this.displayName }
    );

    switch (msg.type) {
      case MessageType.CHAT: {
        const payload = msg.payload as ChatPayload;
        const recordClock = msg.lamport_clock !== undefined && msg.lamport_clock !== null
          ? msg.lamport_clock
          : this.lamportClock.getClock();

        const record: MessageRecord = {
          message_id: msg.message_id,
          conversation_id: `conv_${msg.sender}`,
          sender: msg.sender,
          receiver: this.displayName,
          direction: "in",
          seq: msg.seq,
          timestamp: msg.timestamp,
          lamport_clock: recordClock,
          vector_clock: msg.vector_clock || null,
          body: payload.body,
          status: "delivered",
          type: "chat",
          created_at: Date.now(),
          nonce: msg.nonce,
          mac_or_signature: msg.mac_or_signature,
          route: viaRoute || [msg.sender, this.displayName],
          relayed_by: relayedBy || null
        };

        // Lưu vào DB với cơ chế Deduplication
        const { isDuplicate } = await this.store.saveMessage(record);

        // Luôn gửi lại CHAT_ACK để bên gửi biết tin đã tới (kể cả khi nhận trùng lặp)
        // Ưu tiên gửi lại qua Relay nếu tin nhắn này đến qua Relay
        await this.sendChatAck(msg.sender, msg.message_id, relayedBy);

        if (!isDuplicate) {
          // Chỉ phát thông báo lên UI nếu đây là tin mới
          this.emitUI("NEW_MESSAGE", record);
        } else {
          this.logger.warn("PROTOCOL", `Bỏ qua tin nhắn trùng lặp message_id: ${msg.message_id}`);
        }
        break;
      }

      case MessageType.CHAT_ACK: {
        const payload = msg.payload as ChatAckPayload;
        await this.store.updateMessageStatus(payload.ack_message_id, "delivered", viaRoute, relayedBy);
        this.logger.info(
          "PROTOCOL",
          `Tin nhắn ${payload.ack_message_id} đã được ACK (delivered)${relayedBy ? ` [qua Relay: ${relayedBy}]` : ""}.`,
          undefined,
          { direction: "IN", messageType: MessageType.CHAT_ACK, peer: msg.sender, traceId: payload.ack_message_id, actor: this.displayName }
        );
        this.emitUI("MESSAGE_STATUS_UPDATE", {
          message_id: payload.ack_message_id,
          status: "delivered",
          relayed_by: relayedBy,
          route: viaRoute
        });
        break;
      }

      case MessageType.FILE_META: {
        const metaPayload = msg.payload;
        const metaAccepted = this.fileReceiver.handleFileMeta(
          msg,
          (prog) => {
            this.emitUI("FILE_PROGRESS", prog);
          },
          relayedBy
        );
        if (!metaAccepted) {
          break;
        }

        // Lưu thông tin file vào database
        await this.store.saveFileMeta({
          file_id: metaPayload.file_id,
          conversation_id: `conv_${msg.sender}`,
          file_name: metaPayload.fileName,
          size: metaPayload.fileSize,
          hash: metaPayload.fileHash,
          status: "transferring",
          local_path: "",
          direction: "in",
          created_at: Date.now()
        });

        // Tạo tin nhắn thông báo file trong cuộc hội thoại
        const recordClock = msg.lamport_clock !== undefined && msg.lamport_clock !== null
          ? msg.lamport_clock
          : this.lamportClock.getClock();

        const fileMsgRecord: MessageRecord = {
          message_id: crypto.randomUUID(),
          conversation_id: `conv_${msg.sender}`,
          sender: msg.sender,
          receiver: this.displayName,
          direction: "in",
          seq: msg.seq,
          timestamp: msg.timestamp,
          lamport_clock: recordClock,
          vector_clock: msg.vector_clock || null,
          body: `[File đính kèm: ${metaPayload.fileName} (${(metaPayload.fileSize / 1024).toFixed(1)} KB)]`,
          status: "delivered",
          type: "file",
          file_id: metaPayload.file_id,
          created_at: Date.now(),
          route: viaRoute || [msg.sender, this.displayName],
          relayed_by: relayedBy || null
        };
        await this.store.saveMessage(fileMsgRecord);
        this.emitUI("NEW_MESSAGE", fileMsgRecord);
        break;
      }

      case MessageType.FILE_CHUNK: {
        const senderInfo = this.resolvePeerContact(msg.sender) || undefined;
        await this.fileReceiver.handleFileChunk(
          msg,
          senderInfo,
          (prog) => {
            this.emitUI("FILE_PROGRESS", prog);
          },
          async (completed) => {
            await this.store.updateFileStatus(completed.file_id, "completed");
            this.logger.info("SYSTEM", `Tệp ${completed.fileName} đã được lưu thành công tại: ${completed.localPath}`);
            this.emitUI("FILE_COMPLETED", completed);
          },
          relayedBy
        );
        break;
      }

      case MessageType.FILE_ACK: {
        this.fileSender.handleFileAck(msg.payload.file_id, msg.payload.chunkIndex, msg.payload.status);
        break;
      }

      default:
        this.logger.warn("PROTOCOL", `Chưa hỗ trợ P2P message type: ${msg.type}`);
        break;
    }
  }

  /**
   * Gửi phản hồi CHAT_ACK cho bên gửi (Hỗ trợ cả gửi trực tiếp và qua Mesh Relay)
   */
  private async sendChatAck(targetPeer: string, originalMessageId: string, preferredRelay?: string): Promise<void> {
    const ackClock = this.lamportClock.tick();
    const ackVector = this.vectorClock.tick(this.displayName);

    const ackMsg: BaseMessage<ChatAckPayload> = {
      type: MessageType.CHAT_ACK,
      message_id: crypto.randomUUID(),
      sender: this.displayName,
      receiver: targetPeer,
      seq: 0,
      timestamp: Date.now(),
      lamport_clock: ackClock,
      vector_clock: ackVector,
      payload: { ack_message_id: originalMessageId },
      nonce: null,
      mac_or_signature: null
    };

    await this.sendMessageToPeer(targetPeer, ackMsg, preferredRelay);
  }

  /**
   * Gửi tin nhắn Chat văn bản tới một peer
   */
  public async sendChatMessage(receiver: string, body: string): Promise<MessageRecord> {
    const message_id = crypto.randomUUID();
    const now = Date.now();
    const seq = await this.store.getNextSeq(receiver);
    const clock = this.lamportClock.tick();
    const vclock = this.vectorClock.tick(this.displayName);

    const record: MessageRecord = {
      message_id,
      conversation_id: `conv_${receiver}`,
      sender: this.displayName,
      receiver,
      direction: "out",
      seq,
      timestamp: now,
      lamport_clock: clock,
      vector_clock: vclock,
      body,
      status: "pending",
      type: "chat",
      created_at: now,
      nonce: null,
      mac_or_signature: null
    };

    // 1. Lưu tin nhắn vào DB với trạng thái ban đầu là "pending"
    await this.store.saveMessage(record);
    this.logger.info(
      "PROTOCOL",
      `Chuẩn bị gửi [${MessageType.CHAT}] tới peer '${receiver}' (seq: ${seq}, Lamport: L${clock})`,
      { message_id, receiver, seq, lamport_clock: clock },
      { direction: "OUT", messageType: MessageType.CHAT, peer: receiver, traceId: message_id, actor: this.displayName }
    );
    this.emitUI("NEW_MESSAGE", record);
    MetricsCollector.getInstance().messagesCounter.inc({ node: this.displayName, direction: "out", type: "chat" });

    // 2. Thử gửi (Direct P2P trước, tự động Relay nếu direct lỗi)
    await this.attemptSendMessage(record);

    return record;
  }

  /**
   * Thử gửi một tin nhắn đi (tự động thử Direct trước, fallback sang Mesh Relay,
   * và nếu peer offline hoặc mọi đường truyền đều ngắt -> Tự động lưu vào Distributed Mailbox trên DHT).
   */
  private async attemptSendMessage(record: MessageRecord): Promise<boolean> {
    const isOnline = this.getOnlinePeers().some((p) => p.displayName === record.receiver);

    if (!isOnline && !this.simulatedBlockedPeers.has(record.receiver)) {
      this.logger.warn(
        "PROTOCOL",
        `Peer '${record.receiver}' hiện đang offline. Đang gửi tin nhắn ${record.message_id} vào Distributed Mailbox trên DHT...`,
        undefined,
        { direction: "OUT", messageType: "DHT_STORE", peer: record.receiver, traceId: record.message_id, actor: this.displayName }
      );
      await this.depositToDistributedMailbox(record);
      return false;
    }

    const chatMsg: BaseMessage<ChatPayload> = {
      type: MessageType.CHAT,
      message_id: record.message_id,
      sender: this.displayName,
      receiver: record.receiver,
      seq: record.seq,
      timestamp: record.timestamp,
      lamport_clock: record.lamport_clock,
      vector_clock: record.vector_clock || undefined,
      payload: { body: record.body },
      nonce: null,
      mac_or_signature: null
    };

    const res = await this.sendMessageToPeer(record.receiver, chatMsg);
    if (res.success) {
      await this.store.updateMessageStatus(record.message_id, "sent", res.route, res.relayedVia);
      record.status = "sent";
      record.route = res.route;
      record.relayed_by = res.relayedVia;
      this.emitUI("MESSAGE_STATUS_UPDATE", {
        message_id: record.message_id,
        status: "sent",
        relayed_by: res.relayedVia,
        route: res.route
      });
      return true;
    } else {
      this.logger.warn(
        "ROUTING",
        `Không thể chuyển phát tin nhắn ${record.message_id} tới '${record.receiver}' (cả Direct và Relay đều thất bại). Đang lưu vào Distributed Mailbox trên DHT...`,
        undefined,
        { direction: "INTERNAL", messageType: "DHT_STORE", peer: record.receiver, traceId: record.message_id, actor: this.displayName }
      );
      // Đưa tin nhắn offline vào Distributed Mailbox trên DHT
      await this.depositToDistributedMailbox(record);
      return false;
    }
  }

  /**
   * Đưa tin nhắn vào Distributed Mailbox trên DHT (Replicated trên K node gần hash(receiver))
   */
  public async depositToDistributedMailbox(record: MessageRecord): Promise<boolean> {
    const mailboxKey = getMailboxKey(record.receiver);
    this.logger.info(
      "DHT",
      `📬 [DISTRIBUTED MAILBOX] Đang lưu tin nhắn offline (ID: ${record.message_id}) vào Distributed Mailbox của '${record.receiver}' trên DHT (Key: ${mailboxKey.substring(0, 10)}...)...`
    );

    const recipientPeer = this.resolvePeerContact(record.receiver) || (await this.store.getPeer(record.receiver));
    const sealedOffline = this.channel.sealOfflineMailbox(
      record.receiver,
      recipientPeer?.x25519PublicKey,
      record.message_id,
      record.body
    );

    const mailboxItem: MailboxMessage = {
      message_id: record.message_id,
      sender: record.sender,
      receiver: record.receiver,
      timestamp: record.timestamp,
      lamport_clock: record.lamport_clock,
      vector_clock: record.vector_clock || undefined,
      body: sealedOffline.body,
      seq: record.seq,
      nonce: sealedOffline.nonce,
      mac_or_signature: sealedOffline.mac_or_signature
    };

    const success = await this.dht.depositMailbox(mailboxKey, mailboxItem);
    if (success) {
      this.logger.info(
        "DHT",
        `✅ [DISTRIBUTED MAILBOX] Đã lưu tin nhắn offline vào Distributed Mailbox trên DHT thành công (Replicated trên K node gần '${record.receiver}').`
      );
      this.emitUI("MAILBOX_DEPOSITED", {
        message_id: record.message_id,
        receiver: record.receiver,
        mailboxKey
      });
      return true;
    } else {
      this.logger.warn(
        "DHT",
        `⚠️ [DISTRIBUTED MAILBOX] Không thể lưu vào Distributed Mailbox trên DHT. Giữ trạng thái pending tại SQLite cục bộ.`
      );
      return false;
    }
  }

  /**
   * Truy vấn Distributed Mailbox trên DHT để kéo các tin nhắn gửi cho mình khi offline
   */
  public async checkDistributedMailbox(): Promise<number> {
    if (this.isCheckingMailbox || this.isClosing) return 0;
    this.isCheckingMailbox = true;
    const mailboxKey = getMailboxKey(this.displayName);
    try {
      const res = await this.dht.fetchMailbox(mailboxKey);
      if (!res.found || !Array.isArray(res.messages) || res.messages.length === 0) {
        return 0;
      }

      const messages: MailboxMessage[] = res.messages;

      this.logger.info(
        "DHT",
        `📬 [DISTRIBUTED MAILBOX] Tìm thấy ${messages.length} tin nhắn offline trong Distributed Mailbox trên DHT! Bắt đầu đồng bộ về máy...`
      );

      let newCount = 0;
      const onlinePeers = this.getOnlinePeers();
      for (const msg of messages) {
        const senderContact = this.resolvePeerContact(msg.sender) || (await this.store.getPeer(msg.sender));
        const openedOffline = this.channel.openOfflineMailbox(msg, senderContact?.publicKey);
        if (!openedOffline.valid) {
          this.logger.error(
            "SECURITY",
            `🚫 [MAILBOX REJECTED] Tin nhắn offline ${msg.message_id} từ '${msg.sender}' thất bại xác thực bảo mật: ${openedOffline.error}`
          );
          continue;
        }

        if (msg.lamport_clock !== undefined && msg.lamport_clock !== null) {
          this.lamportClock.update(msg.lamport_clock);
        } else {
          this.lamportClock.tick();
        }
        this.vectorClock.update(msg.vector_clock, this.displayName);

        const record: MessageRecord = {
          message_id: msg.message_id,
          conversation_id: `conv_${msg.sender}`,
          sender: msg.sender,
          receiver: this.displayName,
          direction: "in",
          seq: msg.seq,
          timestamp: msg.timestamp,
          lamport_clock: msg.lamport_clock || this.lamportClock.getClock(),
          vector_clock: msg.vector_clock || null,
          body: openedOffline.body,
          status: "delivered",
          type: "chat",
          created_at: Date.now(),
          nonce: msg.nonce || null,
          mac_or_signature: msg.mac_or_signature || null,
          route: ["DHT_MAILBOX", this.displayName],
          relayed_by: "DHT_MAILBOX"
        };

        const { isDuplicate } = await this.store.saveMessage(record);
        if (!isDuplicate) {
          newCount++;
          this.logger.info(
            "PROTOCOL",
            `📥 [MAILBOX RECEIVED] Nhận tin nhắn offline từ '${msg.sender}'${openedOffline.encrypted ? " [ECIES-AES256GCM Decrypted]" : ""}: "${openedOffline.body}" (ID: ${msg.message_id})`
          );
          this.emitUI("NEW_MESSAGE", record);
        }

        // Chỉ gửi CHAT_ACK trực tiếp nếu người gửi hiện đang online
        const isSenderOnline = onlinePeers.some((p) => p.displayName === msg.sender);
        if (isSenderOnline) {
          this.sendChatAck(msg.sender, msg.message_id).catch(() => {});
        }
      }

      if (newCount > 0) {
        this.emitPeerLists().catch(() => {});
      }

      // Xóa các tin nhắn đã đọc khỏi Distributed Mailbox trên DHT
      await this.dht.clearMailbox(mailboxKey, this.displayName);
      this.logger.info(
        "DHT",
        `📬 [DISTRIBUTED MAILBOX] Đã dọn dẹp ${messages.length} tin nhắn trong Distributed Mailbox trên DHT.`
      );

      return newCount;
    } catch (err: any) {
      this.logger.warn("DHT", `Lỗi khi kiểm tra Distributed Mailbox: ${err.message}`);
      return 0;
    } finally {
      this.isCheckingMailbox = false;
    }
  }

  /**
   * Tiến trình định kỳ thăm dò Distributed Mailbox (Poll interval 5s)
   */
  private startMailboxPollLoop(): void {
    if (this.mailboxPollTimer) clearInterval(this.mailboxPollTimer);
    this.mailboxPollTimer = setInterval(() => {
      if (!this.isClosing) {
        this.checkDistributedMailbox().catch(() => {});
      }
    }, 5000);
  }

  /**
   * Tự động gửi lại các tin nhắn pending khi peer đối tác vừa online (Offline Queue)
   */
  public async flushPendingMessages(peerName: string): Promise<void> {
    const pendingList = await this.store.getPendingMessages(peerName);
    if (pendingList.length > 0) {
      this.logger.info("PROTOCOL", `Đang gửi lại ${pendingList.length} tin nhắn pending cho '${peerName}'...`);
      for (const msg of pendingList) {
        await this.attemptSendMessage(msg);
      }
    }
  }

  /**
   * Gửi file dạng chunk 64KB tới peer đối tác (Tự động hỗ trợ Direct và Mesh Relay)
   */
  public async sendFile(receiver: string, filePath: string): Promise<{ file_id: string; success: boolean; error?: string }> {
    const peer = this.resolvePeerContact(receiver);
    if (!peer && !this.simulatedBlockedPeers.has(receiver)) {
      return { file_id: "", success: false, error: `Peer '${receiver}' hiện không online.` };
    }

    const res = await this.fileSender.sendFile(receiver, filePath, (prog) => {
      this.emitUI("FILE_PROGRESS", prog);
    });

    if (res.success) {
      const fileName = filePath.split(/[/\\]/).pop() || "file";
      const fileClock = this.lamportClock.tick();
      const fileVector = this.vectorClock.tick(this.displayName);
      const fileMsgRecord: MessageRecord = {
        message_id: crypto.randomUUID(),
        conversation_id: `conv_${receiver}`,
        sender: this.displayName,
        receiver,
        direction: "out",
        seq: await this.store.getNextSeq(receiver),
        timestamp: Date.now(),
        lamport_clock: fileClock,
        vector_clock: fileVector,
        body: `[File đính kèm: ${fileName}]`,
        status: "delivered",
        type: "file",
        file_id: res.file_id,
        created_at: Date.now(),
        route: res.route || (res.relayedVia ? [this.displayName, res.relayedVia, receiver] : [this.displayName, receiver]),
        relayed_by: res.relayedVia || null
      };
      await this.store.saveMessage(fileMsgRecord);
      this.emitUI("NEW_MESSAGE", fileMsgRecord);
    }

    return res;
  }

  public getOnlinePeers(): PeerInfo[] {
    if (this.discoveryMode === "dht") {
      const dhtPeers = this.dht.getKnownPeers().filter((p) => !this.isSelfPeer(p));
      this.onlinePeers.clear();
      for (const p of dhtPeers) {
        this.onlinePeers.set(this.getPeerKey(p), p);
      }
    } else if (this.discoveryMode === "hybrid" || this.onlinePeers.size === 0) {
      const dhtPeers = this.dht.getKnownPeers();
      for (const p of dhtPeers) {
        const peerKey = this.getPeerKey(p);
        if (!this.isSelfPeer(p) && !this.onlinePeers.has(peerKey)) {
          this.onlinePeers.set(peerKey, p);
        }
      }
    }
    return Array.from(this.onlinePeers.values());
  }

  /**
   * Trả về danh sách đầy đủ các Peer cho UI Sidebar:
   * bao gồm cả peer đang ONLINE (online: true) và peer từng biết / từng chat nhưng hiện OFFLINE (online: false).
   */
  public async getKnownPeersForUI(): Promise<PeerInfo[]> {
    const online = this.getOnlinePeers();
    const onlineList: PeerInfo[] = online.map((p) => ({ ...p, online: true }));
    const seenNames = new Set(onlineList.map((p) => p.displayName));
    const seenIds = new Set(onlineList.filter((p) => p.nodeId).map((p) => p.nodeId!.toLowerCase()));

    const offlineList: PeerInfo[] = [];

    const storedPeers = await this.store.getKnownPeers();
    for (const p of storedPeers) {
      if (this.isSelfPeer(p) || p.displayName === this.displayName) continue;
      if (seenNames.has(p.displayName)) continue;
      if (p.nodeId && seenIds.has(p.nodeId.toLowerCase())) continue;

      seenNames.add(p.displayName);
      if (p.nodeId) seenIds.add(p.nodeId.toLowerCase());
      offlineList.push({ ...p, online: false });
    }

    const convPeers = await this.store.getConversationPeers();
    for (const convPeer of convPeers) {
      if (convPeer === this.displayName || seenNames.has(convPeer)) continue;
      seenNames.add(convPeer);
      offlineList.push({
        displayName: convPeer,
        ip: "offline",
        tcpPort: 0,
        online: false
      });
    }

    offlineList.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    return [...onlineList, ...offlineList];
  }

  public getPublicKey(): string {
    return this.publicKey;
  }

  /**
   * Hàn gắn phân mảnh mạng (Network Partition Healing):
   * Tái kết nối bootstrap peers và hợp nhất routing table khi đường truyền hồi phục.
   */
  public async healPartition(): Promise<boolean> {
    const healed = await this.dht.healPartition();
    if (healed) {
      await this.emitPeerLists();
      await this.checkDistributedMailbox();
    }
    return healed;
  }

  public async getKnownPeers(): Promise<PeerInfo[]> {
    return await this.store.getKnownPeers();
  }

  public async getChatHistory(peer: string, limit = 50, beforeClockOrTimestamp?: number): Promise<MessageRecord[]> {
    return await this.store.getHistory(peer, limit, beforeClockOrTimestamp);
  }

  public async deleteChatHistory(peer: string): Promise<void> {
    await this.store.deleteConversation(peer);
    this.emitUI("CHAT_HISTORY_CLEARED", { peer });
  }

  public async close(): Promise<void> {
    this.isClosing = true;
    this.stopHeartbeat();
    if (this.mailboxPollTimer) {
      clearInterval(this.mailboxPollTimer);
      this.mailboxPollTimer = null;
    }
    await this.dht.close();
    if (this.registrySocket) {
      this.registrySocket.removeAllListeners();
      if (!this.registrySocket.destroyed) {
        this.registrySocket.destroy();
      }
      this.registrySocket = null;
    }
    await this.channel.close();
    try {
      if (this.store) {
        await this.store.saveLamportClock(this.lamportClock.getClock());
      }
    } catch {}
    if (this.store) {
      await this.store.close();
    }
    if (this.ownsPool && this.pool) {
      await this.pool.end();
    }
    this.logger.close();
  }
}
