/**
 * Kiểm thử Tự động Bảo mật E2EE Phi tập trung, Chống MITM, Anti-Replay,
 * Offline ECIES Mailbox và Toàn vẹn File SHA-256 + Chữ ký Ed25519.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { SecureChannel, PeerIdentityBundle } from "../peer/channel/secure-channel.js";
import { FileSender } from "../peer/transfer/file-sender.js";
import { FileReceiver } from "../peer/transfer/file-receiver.js";
import { Logger } from "../common/logger.js";
import { BaseMessage, MessageType, PeerInfo } from "../common/protocol.js";
import {
  calculateChecksum,
  calculateFileChecksum,
  deriveStaticX25519FromEd25519,
  signEd25519
} from "../common/checksum.js";
import { generateNodeIdFromPublicKey } from "../peer/dht/dht-types.js";
import { JwtService } from "../peer/db/jwt-service.js";

function createTestIdentity(): PeerIdentityBundle {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const nodeId = generateNodeIdFromPublicKey(pubPem);
  const { publicKeyPem: xPubPem, privateKeyPem: xPrivPem } = deriveStaticX25519FromEd25519(privPem);
  return {
    publicKey: pubPem,
    privateKey: privPem,
    nodeId,
    x25519PublicKey: xPubPem,
    x25519PrivateKey: xPrivPem
  };
}

function assert(cond: any, msg: string): void {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function runE2eeSecurityTests() {
  console.log("================================================================================");
  console.log("   KIỂM THỬ E2EE PHI TẬP TRUNG: X25519 + Ed25519 + AES-256-GCM + SHA-256 + JWT");
  console.log("================================================================================\n");

  const loggerA = new Logger("TestAlice", 100);
  const loggerB = new Logger("TestBob", 100);

  const idA = createTestIdentity();
  const idB = createTestIdentity();
  const portA = 19101;
  const portB = 19102;

  const peerMap = new Map<string, PeerInfo>([
    ["Alice", { displayName: "Alice", ip: "127.0.0.1", tcpPort: portA, nodeId: idA.nodeId, publicKey: idA.publicKey, x25519PublicKey: idA.x25519PublicKey }],
    ["Bob", { displayName: "Bob", ip: "127.0.0.1", tcpPort: portB, nodeId: idB.nodeId, publicKey: idB.publicKey, x25519PublicKey: idB.x25519PublicKey }]
  ]);

  let channelA!: SecureChannel;
  let channelB!: SecureChannel;

  channelA = new SecureChannel({
    listenHost: "127.0.0.1",
    listenPort: portA,
    logger: loggerA,
    localName: "Alice",
    getIdentity: () => idA,
    resolvePeerInfo: (name) => peerMap.get(name) || null,
    sendControlMessage: async (target, msg) => {
      const p = peerMap.get(target);
      return p ? channelA.sendMessage(p.ip, p.tcpPort, msg) : false;
    }
  });

  channelB = new SecureChannel({
    listenHost: "127.0.0.1",
    listenPort: portB,
    logger: loggerB,
    localName: "Bob",
    getIdentity: () => idB,
    resolvePeerInfo: (name) => peerMap.get(name) || null,
    sendControlMessage: async (target, msg) => {
      const p = peerMap.get(target);
      return p ? channelB.sendMessage(p.ip, p.tcpPort, msg) : false;
    }
  });

  const receivedByBob: BaseMessage[] = [];
  const tempDownloadDir = path.resolve("tests/temp_e2ee_downloads");
  const tempSrcDir = path.resolve("tests/temp_e2ee_src");
  fs.rmSync(tempDownloadDir, { recursive: true, force: true });
  fs.rmSync(tempSrcDir, { recursive: true, force: true });
  fs.mkdirSync(tempSrcDir, { recursive: true });

  const fileReceiver = new FileReceiver(
    async (target, msg) => {
      const sealed = await channelB.sealOutgoingMessage(target, msg);
      if (!sealed) return { success: false };
      const p = peerMap.get(target)!;
      return { success: await channelB.sendMessage(p.ip, p.tcpPort, sealed) };
    },
    "Bob",
    loggerB,
    tempDownloadDir,
    (name) => peerMap.get(name)?.publicKey
  );

  const fileSender = new FileSender(
    async (target, msg) => {
      const sealed = await channelA.sealOutgoingMessage(target, msg);
      if (!sealed) return { success: false };
      const p = peerMap.get(target)!;
      return { success: await channelA.sendMessage(p.ip, p.tcpPort, sealed) };
    },
    "Alice",
    loggerA,
    (data) => ({ signature: signEd25519(data, idA.privateKey), publicKey: idA.publicKey })
  );

  let fileCompletedHash = "";
  channelA.onReceive(async (msg) => {
    if (msg.type === MessageType.KEY_EXCHANGE_RESP) {
      channelA.handleKeyExchangeResp(msg);
      return;
    }
    if (msg.type === MessageType.FILE_ACK) {
      const res = channelA.openIncomingMessage(msg);
      if (res.valid) {
        fileSender.handleFileAck(msg.payload.file_id, msg.payload.chunkIndex, msg.payload.status);
      }
    }
  });

  channelB.onReceive(async (msg) => {
    if (msg.type === MessageType.KEY_EXCHANGE_INIT) {
      await channelB.handleKeyExchangeInit(msg);
      return;
    }
    const res = channelB.openIncomingMessage(msg);
    if (!res.valid) return;
    if (msg.type === MessageType.CHAT) {
      receivedByBob.push(msg);
    } else if (msg.type === MessageType.FILE_META) {
      fileReceiver.handleFileMeta(msg);
    } else if (msg.type === MessageType.FILE_CHUNK) {
      await fileReceiver.handleFileChunk(msg, peerMap.get("Alice"), undefined, (done) => {
        fileCompletedHash = done.hash;
      });
    }
  });

  await channelA.init();
  await channelB.init();

  try {
    // [TEST 1] Bắt tay X25519 + Ed25519 & Mã hóa AES-256-GCM
    console.log("[TEST 1] ECDH X25519 + Ed25519 Handshake & AES-256-GCM Chat:");
    const secretText = "MatKhauBiMat@2026_E2EE";
    const plainMsg: BaseMessage = {
      type: MessageType.CHAT,
      message_id: crypto.randomUUID(),
      sender: "Alice",
      receiver: "Bob",
      seq: 1,
      timestamp: Date.now(),
      payload: { body: secretText },
      nonce: null,
      mac_or_signature: null
    };

    const sealed = await channelA.sealOutgoingMessage("Bob", plainMsg);
    assert(sealed !== null, "sealOutgoingMessage phải thành công");
    assert(sealed!.payload.__e2ee === true && sealed!.payload.alg === "AES-256-GCM", "Phải gắn cờ AES-256-GCM");
    assert(!JSON.stringify(sealed).includes(secretText), "Bản mã truyền trên mạng KHÔNG được lộ plaintext!");
    assert(channelA.hasSession("Bob") && channelB.hasSession("Alice"), "Cả 2 bên phải thiết lập xong Session Key");

    // Lưu bản sao của sealed để kiểm thử Anti-Replay và Tampering
    const replayCopy = JSON.parse(JSON.stringify(sealed));
    const tamperedCopy = JSON.parse(JSON.stringify(sealed));

    await channelA.sendMessage("127.0.0.1", portB, sealed!);
    await new Promise((r) => setTimeout(r, 200));
    assert(receivedByBob.length === 1 && receivedByBob[0].payload.body === secretText, "Bob phải giải mã đúng nội dung gốc");
    console.log(`   ✅ Ciphertext ẩn hoàn toàn plaintext, Bob giải mã chuẩn xác (Session: ${channelA.getSessionId("Bob")})`);

    // [TEST 2] Chống Replay Attack (gửi lại gói tin cũ trùng nonce)
    console.log("\n[TEST 2] Chống tấn công phát lại (Anti-Replay Attack):");
    const replayRes = channelB.openIncomingMessage(replayCopy);
    assert(!replayRes.valid && replayRes.reason === "REPLAY_DETECTED", `Phải chặn Replay Attack, thực tế: ${replayRes.reason}`);
    console.log(`   ✅ Đã chặn gói tin phát lại trùng nonce (${replayRes.reason})`);

    // [TEST 3] Chống sửa đổi gói tin / giả mạo AAD (GCM Authentication Tag)
    console.log("\n[TEST 3] Chống giả mạo dữ liệu & header (AES-256-GCM Tag + AAD):");
    tamperedCopy.nonce = crypto.randomBytes(12).toString("base64");
    const tamperRes = channelB.openIncomingMessage(tamperedCopy);
    assert(!tamperRes.valid && tamperRes.reason === "AUTH_TAG_FAILED", `Phải từ chối khi Tag/IV bị sửa, thực tế: ${tamperRes.reason}`);
    console.log(`   ✅ Đã phát hiện can thiệp trái phép và hủy gói tin (${tamperRes.reason})`);

    // [TEST 4] Chống tấn công hạ cấp Plaintext (Downgrade Rejection)
    console.log("\n[TEST 4] Chống tấn công hạ cấp giao thức Plaintext (Downgrade Attack):");
    const downgradeRes = channelB.openIncomingMessage({
      type: MessageType.CHAT,
      message_id: crypto.randomUUID(),
      sender: "Alice",
      receiver: "Bob",
      seq: 2,
      timestamp: Date.now(),
      payload: { body: "Plaintext fake" },
      nonce: null,
      mac_or_signature: null
    });
    assert(!downgradeRes.valid && downgradeRes.reason === "DOWNGRADE_REJECTED", "Phải từ chối gói tin plaintext");
    console.log(`   ✅ Đã chặn gói tin plaintext chưa mã hóa (${downgradeRes.reason})`);

    // [TEST 5] Chống MITM giả mạo khóa công khai lúc Handshake
    console.log("\n[TEST 5] Chống tấn công xen giữa (MITM) lúc trao đổi khóa X25519:");
    const attacker = createTestIdentity();
    const prevSid = channelB.getSessionId("Alice");
    await channelB.handleKeyExchangeInit({
      type: MessageType.KEY_EXCHANGE_INIT,
      message_id: crypto.randomUUID(),
      sender: "Alice",
      receiver: "Bob",
      seq: 0,
      timestamp: Date.now(),
      payload: {
        ephemeralPublicKey: attacker.x25519PublicKey,
        signature: signEd25519("forged", attacker.privateKey),
        senderPublicKey: attacker.publicKey,
        timestamp: Date.now()
      },
      nonce: crypto.randomBytes(12).toString("base64"),
      mac_or_signature: "forged"
    });
    assert(channelB.getSessionId("Alice") === prevSid, "MITM giả mạo key KHÔNG được phép ghi đè session của Alice");
    console.log("   ✅ Chặn thành công KEY_EXCHANGE_INIT giả mạo khóa công khai Ed25519");

    // [TEST 6] Offline ECIES Mailbox (X25519 + AES-256-GCM + Ed25519)
    console.log("\n[TEST 6] Mã hóa Hộp thư Offline (ECIES X25519 + AES-256-GCM + Ed25519):");
    const offlineMsgId = crypto.randomUUID();
    const offlinePlain = "Tin nhan offline bao mat tuyet doi";
    const sealedOffline = channelA.sealOfflineMailbox("Bob", idB.x25519PublicKey, offlineMsgId, offlinePlain);
    assert(!sealedOffline.body.includes(offlinePlain), "Dữ liệu lưu trên DHT phải ở dạng ciphertext");
    const openedOffline = channelB.openOfflineMailbox(
      {
        message_id: offlineMsgId,
        sender: "Alice",
        receiver: "Bob",
        timestamp: Date.now(),
        body: sealedOffline.body,
        seq: 3,
        nonce: sealedOffline.nonce,
        mac_or_signature: sealedOffline.mac_or_signature
      },
      idA.publicKey
    );
    assert(openedOffline.valid && openedOffline.encrypted && openedOffline.body === offlinePlain, "Giải mã Offline Mailbox thất bại");
    console.log("   ✅ DHT trung gian chỉ thấy bản mã ECIES; Bob giải mã chuẩn xác");

    // [TEST 7] SHA-256 Checksum + Chữ ký Ed25519 truyền File qua E2EE
    console.log("\n[TEST 7] Truyền File E2EE + SHA-256 Checksum + Chữ ký số Ed25519:");
    const sampleFile = path.join(tempSrcDir, "secret_doc.bin");
    const buf = crypto.randomBytes(130 * 1024);
    fs.writeFileSync(sampleFile, buf);
    const expectedSha256 = calculateChecksum(buf);
    const streamSha256 = await calculateFileChecksum(sampleFile);
    assert(expectedSha256.length === 64 && expectedSha256 === streamSha256, "Checksum phải là SHA-256 hex 64 ký tự");

    const sendRes = await fileSender.sendFile("Bob", sampleFile);
    assert(sendRes.success, "Gửi file qua kênh E2EE thất bại");
    await new Promise((r) => setTimeout(r, 300));
    assert(fileCompletedHash === expectedSha256, `SHA-256 file nhận không khớp: ${fileCompletedHash} !== ${expectedSha256}`);

    // Thử gửi FILE_META có chữ ký giả mạo
    const badMetaAccepted = fileReceiver.handleFileMeta({
      type: MessageType.FILE_META,
      message_id: crypto.randomUUID(),
      sender: "Alice",
      receiver: "Bob",
      seq: 0,
      timestamp: Date.now(),
      payload: {
        file_id: "forged-file-1",
        fileName: "../../etc/passwd",
        fileSize: 100,
        chunkSize: 65536,
        totalChunks: 1,
        fileHash: expectedSha256,
        fileSignature: "invalid_signature_base64",
        senderPublicKey: idA.publicKey
      },
      nonce: null,
      mac_or_signature: null
    });
    assert(badMetaAccepted === false, "FileReceiver phải từ chối FILE_META có chữ ký Ed25519 giả mạo");
    console.log(`   ✅ Truyền file SHA-256 (${expectedSha256.slice(0, 16)}...) + chữ ký Ed25519 thành công, chặn chữ ký giả!`);

    // [TEST 8] JWT WebSocket Token Verification
    console.log("\n[TEST 8] Kiểm tra xác thực JWT Token cho WebSocket Handshake:");
    const validJwt = JwtService.sign({ userId: "u1", username: "alice", displayName: "Alice", nodePort: 3001 }, 60);
    assert(JwtService.verify(validJwt).valid === true, "JWT hợp lệ phải pass");
    assert(JwtService.verify("invalid.jwt.token").valid === false, "JWT giả mạo phải bị chặn");
    const srv = http.createServer();
    const wss = new WebSocketServer({ server: srv });
    wss.on("connection", (ws, req) => {
      const u = new URL(req.url || "/", "http://localhost");
      const tk = u.searchParams.get("token") || "";
      if (!JwtService.verify(tk).valid) {
        ws.close(4001, "Unauthorized");
        return;
      }
      ws.send("OK");
    });
    await new Promise<void>((r) => srv.listen(19109, "127.0.0.1", r));
    const unauthCode = await new Promise<number>((resolve) => {
      const c = new WebSocket("ws://127.0.0.1:19109/?token=fake_token");
      c.on("close", (code) => resolve(code));
    });
    const authMsg = await new Promise<string>((resolve) => {
      const c = new WebSocket(`ws://127.0.0.1:19109/?token=${encodeURIComponent(validJwt)}`);
      c.on("message", (d) => {
        resolve(d.toString());
        c.close();
      });
    });
    await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
    assert(unauthCode === 4001 && authMsg === "OK", "WebSocket phải trả 4001 khi sai JWT và cho qua khi đúng JWT");
    console.log("   ✅ WebSocket chặn kết nối thiếu/sai JWT (4001 Unauthorized) và cho phép đúng JWT");

    console.log("\n================================================================================");
    console.log("🎉 TOÀN BỘ 8 BÀI KIỂM THỬ BẢO MẬT E2EE & TOÀN VẸN ĐỀU VƯỢT QUA 100%! 🎉");
    console.log("================================================================================\n");
  } finally {
    await channelA.close();
    await channelB.close();
    loggerA.close();
    loggerB.close();
    fs.rmSync(tempDownloadDir, { recursive: true, force: true });
    fs.rmSync(tempSrcDir, { recursive: true, force: true });
  }
}

runE2eeSecurityTests().catch((err) => {
  console.error("❌ KIỂM THỬ E2EE THẤT BẠI:", err);
  process.exit(1);
});
