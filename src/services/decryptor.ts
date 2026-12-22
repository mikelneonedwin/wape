import { spawn } from "node:child_process";
import { createDecipheriv, createHash, createHmac } from "node:crypto";
import {
  existsSync,
  openSync,
  readSync,
  closeSync,
  statSync,
  readdirSync,
  createReadStream,
  createWriteStream,
  renameSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createInflate } from "node:zlib";
import pc from "picocolors";
import {
  getAppConfig,
  getWapeConfigFile,
  getWapeDir,
  saveAppConfig,
} from "./wape-store";

/**
 * Checks if a file is already an unencrypted SQLite database by inspecting its header magic bytes.
 */
export function isSqliteDatabase(filePath: string): boolean {
  try {
    const fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(16);
    readSync(fd, buffer, 0, 16, 0);
    closeSync(fd);
    return buffer.toString("utf-8") === "SQLite format 3\0";
  } catch {
    return false;
  }
}

/**
 * Scans directories (Downloads, user home, ~/.wape or WAPE_HOME) for WhatsApp msgstore backup files matching:
 * "mgstore" -> optional content -> "db" -> optional content -> "crypt" -> optional content (case-insensitive).
 * Also accepts "msgstore" variation.
 * Returns paths sorted with the newest file (by date landed on drive) first.
 */
export function discoverMsgstoreBackups(): string[] {
  const candidateDirs = [join(homedir(), "Downloads"), homedir(), getWapeDir()];

  const pattern = /m[sg]?gstore.*db.*crypt.*/i;
  const discoveredMap = new Map<
    string,
    { path: string; timestamp: number; mtimeMs: number }
  >();

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;

    try {
      const entries = readdirSync(dir);
      for (const entry of entries) {
        if (pattern.test(entry)) {
          const fullPath = join(dir, entry);
          try {
            const stats = statSync(fullPath);
            if (
              stats.isFile() &&
              stats.size > 0 &&
              !discoveredMap.has(fullPath)
            ) {
              // Get timestamp when file landed on drive (birthtimeMs / mtimeMs / ctimeMs)
              const timestamp =
                stats.birthtimeMs && stats.birthtimeMs > 0
                  ? stats.birthtimeMs
                  : Math.max(stats.mtimeMs || 0, stats.ctimeMs || 0);
              discoveredMap.set(fullPath, {
                path: fullPath,
                timestamp,
                mtimeMs: stats.mtimeMs || 0,
              });
            }
          } catch (_err) {
            // Ignore unreadable candidate file
          }
        }
      }
    } catch (_err) {
      // Ignore unreadable directory
    }
  }

  // Sort descending by timestamp: newest date landed on drive first.
  // Birth times can tie at filesystem granularity, so fall back to the
  // modification time, which the newer file also wins.
  const sorted = Array.from(discoveredMap.values()).sort(
    (a, b) => b.timestamp - a.timestamp || b.mtimeMs - a.mtimeMs,
  );

  return sorted.map((item) => item.path);
}

function readVarint(
  buf: Buffer,
  offset: number,
): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
    if (shift > 28) return null;
  }
  return null;
}

function parseCrypt15IvFromProtobuf(protobuf: Buffer): Buffer | null {
  let pos = 0;
  while (pos < protobuf.length) {
    const tag = readVarint(protobuf, pos);
    if (!tag) return null;
    pos = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;

    if (wireType === 0) {
      const val = readVarint(protobuf, pos);
      if (!val) return null;
      pos = val.next;
    } else if (wireType === 2) {
      const len = readVarint(protobuf, pos);
      if (!len || len.next + len.value > protobuf.length) return null;
      const start = len.next;
      const end = start + len.value;
      if (fieldNumber === 2) return null; // crypt14 header
      if (fieldNumber === 3) {
        // C15IV submessage: field 1 is 16-byte IV
        let subPos = start;
        while (subPos < end) {
          const subTag = readVarint(protobuf, subPos);
          if (!subTag) return null;
          subPos = subTag.next;
          const subField = subTag.value >>> 3;
          const subWire = subTag.value & 0x7;
          if (subWire === 2) {
            const subLen = readVarint(protobuf, subPos);
            if (!subLen || subLen.next + subLen.value > end) return null;
            if (subField === 1 && subLen.value === 16) {
              return protobuf.subarray(subLen.next, subLen.next + 16);
            }
            subPos = subLen.next + subLen.value;
          } else if (subWire === 0) {
            const v = readVarint(protobuf, subPos);
            if (!v) return null;
            subPos = v.next;
          } else {
            return null;
          }
        }
      }
      pos = end;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      return null;
    }
  }
  return null;
}

function deriveCrypt15Key(hexKey: string): Buffer {
  const rootKey = Buffer.from(hexKey, "hex");
  const privateKey = createHmac("sha256", Buffer.alloc(32))
    .update(rootKey)
    .digest();
  return createHmac("sha256", privateKey)
    .update(Buffer.from("backup encryption"))
    .update(Buffer.from([1]))
    .digest();
}

/**
 * Fast native streaming decryptor for .crypt15 backups using OpenSSL AES-256-GCM and zlib.
 * Returns true if decryption succeeded and produced a valid SQLite database, false to fall back to wadecrypt.
 */
export async function tryDecryptCrypt15Native(
  backupPath: string,
  hexKey: string,
  outputPath: string,
): Promise<boolean> {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) return false;

  const fileSize = statSync(backupPath).size;
  if (fileSize < 64) return false;

  const fd = openSync(backupPath, "r");
  let headerLength: number;
  let iv: Buffer | null;
  const trailer = Buffer.alloc(32);

  try {
    const head = Buffer.alloc(Math.min(512, fileSize));
    const headRead = readSync(fd, head, 0, head.length, 0);
    if (headRead < 4) return false;

    const protobufSize = head[0]!;
    const hasFeatureFlag = head[1] === 1;
    const pbStart = hasFeatureFlag ? 2 : 1;
    headerLength = pbStart + protobufSize;
    if (headerLength > headRead || headerLength + 32 >= fileSize) return false;

    iv = parseCrypt15IvFromProtobuf(head.subarray(pbStart, headerLength));
    if (!iv) return false;

    readSync(fd, trailer, 0, 32, fileSize - 32);
  } finally {
    closeSync(fd);
  }

  const aesKey = deriveCrypt15Key(hexKey);
  const tempPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;

  try {
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAuthTag(trailer.subarray(0, 16));
    // 4 MiB read/write buffers (1 MiB inflate chunks) cut pipeline overhead
    // versus 1 MiB reads on this CPU-bound decrypt+inflate path.
    const inflate = createInflate({ chunkSize: 1024 * 1024 });

    await pipeline(
      createReadStream(backupPath, {
        start: headerLength,
        end: fileSize - 33,
        highWaterMark: 4 * 1024 * 1024,
      }),
      decipher,
      inflate,
      createWriteStream(tempPath, { highWaterMark: 4 * 1024 * 1024 }),
    );

    if (!isSqliteDatabase(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure
      }
      return false;
    }

    renameSync(tempPath, outputPath);
    return true;
  } catch {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure
    }
    return false;
  }
}

/**
 * Backward-compatible single discovery helper
 */
export function discoverMsgstoreBackup(): string | null {
  const all = discoverMsgstoreBackups();
  return all.length > 0 ? (all[0] ?? null) : null;
}

/**
 * Resolves the backup path and decryption key from options, WAPE_BACKUP / WAPE_KEY env vars, config.json, or auto-discovery (auto-picking newest).
 */
export async function resolveBackupCredentials(options?: {
  backupPath?: string;
  backupKey?: string;
}): Promise<{ backupPath: string; backupKey?: string }> {
  const appConfig = getAppConfig();

  // 1. Resolve Backup Path
  let backupPath =
    options?.backupPath ?? process.env.WAPE_BACKUP ?? appConfig.backupPath;

  if (!backupPath || !existsSync(backupPath)) {
    const discoveredList = discoverMsgstoreBackups();

    if (discoveredList.length === 1 && discoveredList[0]) {
      const discovered = discoveredList[0];
      console.error(
        pc.cyan(
          `🔎 Discovered WhatsApp backup file at: ${pc.bold(discovered)}`,
        ),
      );
      backupPath = discovered;
    } else if (discoveredList.length > 1 && discoveredList[0]) {
      const newest = discoveredList[0];
      const stats = statSync(newest);
      const sizeMb = (stats.size / (1024 * 1024)).toFixed(1);
      const fileDate = new Date(
        stats.birthtimeMs && stats.birthtimeMs > 0
          ? stats.birthtimeMs
          : stats.mtimeMs,
      ).toLocaleString();

      console.error(
        pc.cyan(
          `🔎 Discovered ${discoveredList.length} WhatsApp backup files. Automatically selected newest (landed ${fileDate}):\n   ${pc.bold(newest)} ${pc.dim(`(${sizeMb} MB)`)}\n`,
        ),
      );
      backupPath = newest;
    }
  }

  if (!backupPath || !existsSync(backupPath)) {
    throw new Error(
      `WhatsApp backup database not found. Provide a path via '--backup <path>', set WAPE_BACKUP env, or set 'backupPath' in ${getWapeConfigFile()}, or place your msgstore.db.crypt* file in ~/Downloads, ~, or ${getWapeDir()}.`,
    );
  }

  // 2. Resolve Decryption Key
  const backupKey =
    options?.backupKey ??
    process.env.WAPE_KEY ??
    process.env.WAPE_DECRYPTION_KEY ??
    appConfig.key;

  return {
    backupPath: resolve(backupPath),
    backupKey: backupKey?.trim(),
  };
}

/**
 * Ensures the target WhatsApp backup is available as a readable SQLite database.
 * If the backup is already an unencrypted SQLite file, it returns the path directly.
 * If encrypted (.crypt15, .crypt14, .crypt12, etc.), it decrypts it via wa-crypt-tools.
 */
export async function ensureDecryptedDatabase(options?: {
  backupPath?: string;
  backupKey?: string;
  customOutputPath?: string;
  saveKeyToConfig?: boolean;
}): Promise<string> {
  const { backupPath, backupKey } = await resolveBackupCredentials(options);

  // If already an unencrypted SQLite database, use it directly
  if (isSqliteDatabase(backupPath)) {
    return backupPath;
  }

  let key = backupKey;

  if (!key) {
    console.error(
      pc.yellow(
        `\n🔑 WhatsApp backup decryption key is required for:\n${pc.bold(backupPath)}\n`,
      ),
    );
    // Loaded lazily: the prompt library is heavy and only needed when no
    // key was supplied through options, environment, or config.
    const { input } = await import("@inquirer/prompts");
    key = await input({
      message: "Enter your 64-character WhatsApp decryption key (hex string):",
      validate: (val) => {
        const trimmed = val.trim();
        if (!trimmed) return "Decryption key cannot be empty.";
        if (trimmed.length !== 64 && !existsSync(trimmed)) {
          return "The key should either be a 64-character hex string or a path to a key file.";
        }
        return true;
      },
    });

    key = key.trim();
    if (options?.saveKeyToConfig !== false) {
      saveAppConfig({ key });
      console.error(
        pc.green(`✅ Decryption key saved to ${getWapeConfigFile()}\n`),
      );
    }
  }

  // Generate a distinct cache filename in OS temp directory
  const stats = statSync(backupPath);
  const hash = createHash("sha256")
    .update(`${backupPath}:${stats.size}:${stats.mtimeMs}:${key}`)
    .digest("hex")
    .slice(0, 12);

  const outputPath = options?.customOutputPath
    ? resolve(options.customOutputPath)
    : join(tmpdir(), `wape_msgstore_${hash}.db`);

  // Check if decrypted file already exists, is valid, and matches cache
  if (
    existsSync(outputPath) &&
    statSync(outputPath).size > 0 &&
    isSqliteDatabase(outputPath)
  ) {
    return outputPath;
  }

  if (
    backupPath.toLowerCase().endsWith(".crypt15") &&
    (await tryDecryptCrypt15Native(backupPath, key, outputPath))
  ) {
    return outputPath;
  }

  const projectRoot = resolve(import.meta.dir, "../../");
  const candidateWadecrypt = [
    resolve(projectRoot, ".venv/bin/wadecrypt"),
    resolve(projectRoot, ".venv/Scripts/wadecrypt.exe"),
    resolve(projectRoot, ".venv/Scripts/wadecrypt"),
  ];
  const candidatePython = [
    resolve(projectRoot, ".venv/bin/python3"),
    resolve(projectRoot, ".venv/bin/python"),
    resolve(projectRoot, ".venv/Scripts/python.exe"),
    resolve(projectRoot, ".venv/Scripts/python"),
  ];

  const foundWadecrypt = candidateWadecrypt.find((p) => existsSync(p));
  const foundPython = candidatePython.find((p) => existsSync(p));

  function runProcess(
    cmd: string,
    args: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((res) => {
      const child = spawn(cmd, args);
      let stdout = "";
      let stderr = "";

      child.stdout?.on("data", (data) => {
        stdout += data.toString();
      });

      child.stderr?.on("data", (data) => {
        stderr += data.toString();
      });

      child.on("close", (code) => {
        res({ exitCode: code ?? 0, stdout, stderr });
      });

      child.on("error", (err) => {
        res({ exitCode: 1, stdout, stderr: err.message });
      });
    });
  }

  let result: { exitCode: number; stdout: string; stderr: string } | null =
    null;

  if (foundWadecrypt) {
    result = await runProcess(foundWadecrypt, [key, backupPath, outputPath]);
  } else if (foundPython) {
    result = await runProcess(foundPython, [
      "-m",
      "wa_crypt_tools.wadecrypt",
      key,
      backupPath,
      outputPath,
    ]);
  } else {
    // Fallback to global wadecrypt / python3 / python / py
    const globalCommands: [string, string[]][] = [
      ["wadecrypt", [key, backupPath, outputPath]],
      [
        "python3",
        ["-m", "wa_crypt_tools.wadecrypt", key, backupPath, outputPath],
      ],
      [
        "python",
        ["-m", "wa_crypt_tools.wadecrypt", key, backupPath, outputPath],
      ],
      ["py", ["-m", "wa_crypt_tools.wadecrypt", key, backupPath, outputPath]],
    ];

    let lastError: unknown;
    for (const [cmd, args] of globalCommands) {
      try {
        result = await runProcess(cmd, args);
        if (result.exitCode === 0) {
          break;
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (!result) {
      throw new Error(
        `Failed to find or execute wadecrypt / python. Ensure python and wa-crypt-tools are installed in .venv or on your PATH: ${String(lastError)}`,
      );
    }
  }

  if (result.exitCode !== 0) {
    throw new Error(
      `Decryption failed with exit code ${result.exitCode}.\nStdout: ${result.stdout}\nStderr: ${result.stderr}`,
    );
  }

  if (
    !existsSync(outputPath) ||
    statSync(outputPath).size === 0 ||
    !isSqliteDatabase(outputPath)
  ) {
    throw new Error(
      `Decrypted output file was not generated or is invalid at: ${outputPath}`,
    );
  }

  return outputPath;
}
