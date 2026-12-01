/**
 * Module mật mã học cho tính toàn vẹn dữ liệu & xác thực chữ ký (SHA-256 + Ed25519 + X25519)
 * Tối ưu RAM: Xử lý stream từng đoạn nhỏ 64KB, không bao giờ load toàn bộ file lớn vào bộ nhớ.
 */

import fs from "node:fs";
import crypto from "node:crypto";

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/**
 * Tính mã băm mật mã học SHA-256 (hex 64 ký tự) cho Buffer dữ liệu / chunk
 */
export function calculateChecksum(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * Tính mã băm SHA-256 toàn bộ file trên đĩa theo luồng Stream (Tối ưu RAM)
 * Không bao giờ load cả file lớn vào RAM.
 */
export async function calculateFileChecksum(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });

    stream.on("data", (chunk: any) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
    });

    stream.on("end", () => {
      resolve(hash.digest("hex"));
    });

    stream.on("error", (err) => {
      reject(err);
    });
  });
}

/**
 * Ký số dữ liệu bằng Ed25519 Private Key (PEM PKCS8), trả về chuỗi Base64.
 */
export function signEd25519(data: string | Buffer, privateKeyPem: string): string {
  return crypto.sign(null, Buffer.from(data), privateKeyPem).toString("base64");
}

/**
 * Xác thực chữ ký số Ed25519 (Base64) với Public Key (PEM SPKI).
 */
export function verifyEd25519(data: string | Buffer, signatureB64: string, publicKeyPem: string): boolean {
  try {
    return crypto.verify(null, Buffer.from(data), publicKeyPem, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

/**
 * Dẫn xuất cặp khóa X25519 tĩnh bền vững từ Ed25519 Private Key lưu trong DB,
 * phục vụ mã hóa E2EE bất đồng bộ (Distributed Mailbox khi người nhận offline).
 */
export function deriveStaticX25519FromEd25519(ed25519PrivateKeyPem: string): {
  publicKeyPem: string;
  privateKeyPem: string;
} {
  const edPrivObj = crypto.createPrivateKey(ed25519PrivateKeyPem);
  const edDer = edPrivObj.export({ type: "pkcs8", format: "der" });
  const seed = Buffer.from(
    crypto.hkdfSync("sha256", edDer, Buffer.from("p2p-static-x25519-salt"), Buffer.from("p2p-e2ee-offline-v1"), 32)
  );
  const xPrivObj = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8"
  });
  const xPubObj = crypto.createPublicKey(xPrivObj);
  return {
    publicKeyPem: xPubObj.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: xPrivObj.export({ type: "pkcs8", format: "pem" }).toString()
  };
}
