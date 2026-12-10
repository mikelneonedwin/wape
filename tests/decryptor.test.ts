import { describe, expect, it } from "bun:test";
import {
  createCipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  isSqliteDatabase,
  tryDecryptCrypt15Native,
} from "../src/services/decryptor";

function buildSyntheticCrypt15(sqliteBytes: Buffer, hexKey: string): Buffer {
  const iv = randomBytes(16);
  // BackupPrefix { field 3 (C15IV): { field 1 (IV): 16 bytes } }
  const c15IvMsg = Buffer.concat([Buffer.from([0x0a, 0x10]), iv]);
  const protobuf = Buffer.concat([
    Buffer.from([0x1a, c15IvMsg.length]),
    c15IvMsg,
  ]);
  const header = Buffer.concat([
    Buffer.from([protobuf.length, 0x01]),
    protobuf,
  ]);

  const rootKey = Buffer.from(hexKey, "hex");
  const privateKey = createHmac("sha256", Buffer.alloc(32))
    .update(rootKey)
    .digest();
  const aesKey = createHmac("sha256", privateKey)
    .update(Buffer.from("backup encryption"))
    .update(Buffer.from([1]))
    .digest();

  const compressed = deflateSync(sqliteBytes);
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const checksum = createHash("md5")
    .update(header)
    .update(encrypted)
    .update(authTag)
    .digest();

  return Buffer.concat([header, encrypted, authTag, checksum]);
}

describe("Native .crypt15 decryptor", () => {
  it("decrypts a valid .crypt15 backup into a SQLite database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wape-crypt15-test-"));
    try {
      const hexKey = "0123456789abcdef".repeat(4);
      const fakeSqlite = Buffer.concat([
        Buffer.from("SQLite format 3\0", "utf-8"),
        Buffer.alloc(128),
      ]);
      const cryptPath = join(dir, "msgstore.db.crypt15");
      const outPath = join(dir, "out.db");
      writeFileSync(cryptPath, buildSyntheticCrypt15(fakeSqlite, hexKey));

      const ok = await tryDecryptCrypt15Native(cryptPath, hexKey, outPath);
      expect(ok).toBe(true);
      expect(isSqliteDatabase(outPath)).toBe(true);
      expect(readFileSync(outPath).equals(fakeSqlite)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns false when the key or auth tag is invalid", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wape-crypt15-fail-"));
    try {
      const hexKey = "0123456789abcdef".repeat(4);
      const wrongKey = "fedcba9876543210".repeat(4);
      const fakeSqlite = Buffer.concat([
        Buffer.from("SQLite format 3\0", "utf-8"),
        Buffer.alloc(64),
      ]);
      const cryptPath = join(dir, "msgstore.db.crypt15");
      const outPath = join(dir, "out.db");
      writeFileSync(cryptPath, buildSyntheticCrypt15(fakeSqlite, hexKey));

      const ok = await tryDecryptCrypt15Native(cryptPath, wrongKey, outPath);
      expect(ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
