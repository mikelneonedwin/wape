import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { hostname } from "node:os";
import Bonjour from "bonjour-service";
import {
  SYNC_PROTOCOL_VERSION,
  type SyncSnapshot,
  type SyncReceivedCounts,
  type SyncPeer,
  type SyncRunResult,
  type SyncRunOptions,
} from "./types";
import { normalizeSyncId, getSyncIdHash, createSyncSnapshot } from "./snapshot";
import { applySyncSnapshot } from "./merge";

const SYNC_SERVICE_TYPE = "wape-sync";

const MAX_SYNC_PAYLOAD_BYTES = 256 * 1024 * 1024;

interface SyncSealedPayload {
  iv: string;
  tag: string;
  data: string;
}

interface SyncEnvelope {
  v: number;
  type: string;
  syncHash: string;
  nonce: string;
  sealed: SyncSealedPayload;
}

interface SyncRequestInnerPayload {
  hostname: string;
  httpPort: number;
  snapshot: SyncSnapshot;
}

interface SyncResponseInnerPayload {
  received: SyncReceivedCounts;
  snapshot: SyncSnapshot;
}

interface DiscoveredSyncService {
  host: string;
  port: number;
  addresses?: string[];
  txt?: Record<string, unknown>;
}

export interface SyncSession {
  syncId: string;
  syncHash: string;
  nonce: string;
}

const SYNC_CIPHER_SALT = "wape-sync-cipher-v1";

const syncCipherKeys = new Map<string, Buffer>();

function getSyncCipherKey(syncId: string): Buffer {
  const normalized = normalizeSyncId(syncId);
  const cached = syncCipherKeys.get(normalized);
  if (cached) return cached;
  const key = scryptSync(normalized, SYNC_CIPHER_SALT, 32, {
    N: 2 ** 15,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  syncCipherKeys.set(normalized, key);
  return key;
}

export function createSyncSession(
  syncId: string,
  nonce: string = randomUUID(),
): SyncSession {
  const normalized = normalizeSyncId(syncId);
  return { syncId: normalized, syncHash: getSyncIdHash(normalized), nonce };
}

function getSyncPayloadAad(session: SyncSession): Buffer {
  return Buffer.from(`${session.syncHash}:${session.nonce}`, "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSyncSealedPayload(value: unknown): SyncSealedPayload | null {
  if (!isRecord(value)) return null;
  const { iv, tag, data } = value;
  if (typeof iv !== "string" || iv.length === 0) return null;
  if (typeof tag !== "string" || tag.length === 0) return null;
  if (typeof data !== "string" || data.length === 0) return null;
  return { iv, tag, data };
}

function parseSyncEnvelope(
  value: unknown,
  expected: { type: string; syncHash: string; nonce?: string },
): SyncEnvelope | null {
  if (!isRecord(value)) return null;
  if (value.v !== SYNC_PROTOCOL_VERSION) return null;
  if (value.type !== expected.type) return null;
  if (value.syncHash !== expected.syncHash) return null;
  if (typeof value.nonce !== "string" || value.nonce.length === 0) return null;
  if (expected.nonce !== undefined && value.nonce !== expected.nonce)
    return null;
  const sealed = parseSyncSealedPayload(value.sealed);
  if (!sealed) return null;
  return {
    v: SYNC_PROTOCOL_VERSION,
    type: expected.type,
    syncHash: expected.syncHash,
    nonce: value.nonce,
    sealed,
  };
}

export function sealSyncPayload(
  session: SyncSession,
  value: SyncRequestInnerPayload | SyncResponseInnerPayload,
): SyncSealedPayload {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    getSyncCipherKey(session.syncId),
    iv,
  );
  cipher.setAAD(getSyncPayloadAad(session));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return {
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    data: data.toString("base64url"),
  };
}

export function openSyncPayload(
  session: SyncSession,
  sealed: SyncSealedPayload,
): unknown {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getSyncCipherKey(session.syncId),
    Buffer.from(sealed.iv, "base64url"),
  );
  decipher.setAAD(getSyncPayloadAad(session));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(sealed.data, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8"));
}

const SYNC_DATABASE_ARRAY_FIELDS = [
  "lists",
  "contacts",
  "listContacts",
  "sources",
  "groups",
  "contactGroupSources",
  "rooms",
  "roomGroups",
  "savedLinks",
  "ignoredGroups",
  "roomRankIgnores",
  "notedComparisons",
  "notedComparisonContacts",
] as const;

const SYNC_DATABASE_OPTIONAL_ARRAY_FIELDS = [
  "monitoredContacts",
  "monitorSightings",
] as const;

function isSyncSnapshot(value: unknown): value is SyncSnapshot {
  if (!isRecord(value)) return false;
  if (value.version !== SYNC_PROTOCOL_VERSION) return false;
  if (typeof value.generatedAt !== "number") return false;
  const device = value.device;
  if (!isRecord(device)) return false;
  if (
    typeof device.hostname !== "string" ||
    typeof device.platform !== "string" ||
    typeof device.nonce !== "string"
  ) {
    return false;
  }
  const config = value.config;
  if (!isRecord(config)) return false;
  if (!isRecord(config.config) || typeof config.updatedAt !== "number") {
    return false;
  }
  const database = value.database;
  if (!isRecord(database)) return false;
  for (const field of SYNC_DATABASE_ARRAY_FIELDS) {
    if (!Array.isArray(database[field])) return false;
  }
  for (const field of SYNC_DATABASE_OPTIONAL_ARRAY_FIELDS) {
    if (database[field] !== undefined && !Array.isArray(database[field])) {
      return false;
    }
  }
  return true;
}

function isSyncReceivedCounts(value: unknown): value is SyncReceivedCounts {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (count) =>
      typeof count === "number" && Number.isInteger(count) && count >= 0,
  );
}

function parseSyncRequestInner(value: unknown): SyncRequestInnerPayload | null {
  if (!isRecord(value)) return null;
  if (typeof value.hostname !== "string") return null;
  if (
    typeof value.httpPort !== "number" ||
    !Number.isInteger(value.httpPort) ||
    value.httpPort <= 0 ||
    value.httpPort > 65535
  ) {
    return null;
  }
  const snapshot = value.snapshot;
  if (!isSyncSnapshot(snapshot)) return null;
  return { hostname: value.hostname, httpPort: value.httpPort, snapshot };
}

function parseSyncResponseInner(
  value: unknown,
): SyncResponseInnerPayload | null {
  if (!isRecord(value)) return null;
  const received = value.received;
  if (!isSyncReceivedCounts(received)) return null;
  const snapshot = value.snapshot;
  if (!isSyncSnapshot(snapshot)) return null;
  return { received, snapshot };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_SYNC_PAYLOAD_BYTES) {
      throw new Error("Sync payload is too large.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: { error: string },
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startSyncServer(options: {
  session: SyncSession;
  onRequest: (peer: SyncPeer, received: SyncReceivedCounts) => void;
}): Promise<Server> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method !== "POST" || req.url !== "/sync") {
          sendJson(res, 404, { error: "Not found" });
          return;
        }

        const raw = await readRequestBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString("utf-8"));
        } catch {
          sendJson(res, 400, { error: "Invalid JSON" });
          return;
        }

        const envelope = parseSyncEnvelope(parsed, {
          type: "wape-sync-request",
          syncHash: options.session.syncHash,
        });
        if (!envelope) {
          sendJson(res, 403, { error: "Invalid sync request" });
          return;
        }

        const requestSession: SyncSession = {
          ...options.session,
          nonce: envelope.nonce,
        };
        let inner: SyncRequestInnerPayload | null = null;
        try {
          inner = parseSyncRequestInner(
            openSyncPayload(requestSession, envelope.sealed),
          );
        } catch {
          inner = null;
        }
        if (!inner) {
          sendJson(res, 403, { error: "Invalid sync request" });
          return;
        }

        const applied = applySyncSnapshot(inner.snapshot);
        const responseInner: SyncResponseInnerPayload = {
          received: applied.received,
          snapshot: createSyncSnapshot(),
        };
        const response: SyncEnvelope = {
          v: SYNC_PROTOCOL_VERSION,
          type: "wape-sync-response",
          syncHash: options.session.syncHash,
          nonce: envelope.nonce,
          sealed: sealSyncPayload(requestSession, responseInner),
        };

        const peer: SyncPeer = {
          address: req.socket.remoteAddress ?? "unknown",
          port: inner.httpPort,
          nonce: envelope.nonce,
          hostname: inner.hostname,
          source: "request",
        };

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(response), () => {
          options.onRequest(peer, applied.received);
        });
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    })();
  });

  server.requestTimeout = 120_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return server;
}

function isLoopbackAddress(address: string): boolean {
  if (isIP(address) === 4) return address.startsWith("127.");
  return address === "::1";
}

function isLinkLocalAddress(address: string): boolean {
  return isIP(address) === 6 && /^fe[89ab]/i.test(address);
}

function addressRank(address: string): number {
  if (isIP(address) === 4) return isLoopbackAddress(address) ? 2 : 0;
  if (isLoopbackAddress(address)) return 3;
  return 1;
}

export function selectSyncAddresses(service: {
  addresses?: string[];
  host?: string;
}): string[] {
  const candidates = [...(service.addresses ?? [])];
  if (service.host && isIP(service.host) !== 0) candidates.push(service.host);
  return [...new Set(candidates)]
    .filter(
      (address) =>
        isIP(address) !== 0 &&
        address !== "0.0.0.0" &&
        address !== "::" &&
        !isLinkLocalAddress(address),
    )
    .sort((a, b) => addressRank(a) - addressRank(b));
}

function peerSyncUrl(peer: SyncPeer): string {
  const host = peer.address.includes(":") ? `[${peer.address}]` : peer.address;
  return `http://${host}:${peer.port}/sync`;
}

function peersFromService(
  service: DiscoveredSyncService,
  syncHash: string,
  nonce: string,
): SyncPeer[] {
  const txt = service.txt ?? {};
  const peerNonce = typeof txt.nonce === "string" ? txt.nonce : "";
  if (
    txt.v !== String(SYNC_PROTOCOL_VERSION) ||
    txt.sync !== syncHash ||
    peerNonce.length === 0 ||
    peerNonce === nonce ||
    !Number.isInteger(service.port) ||
    service.port <= 0 ||
    service.port > 65535
  ) {
    return [];
  }
  const hostname =
    typeof txt.host === "string" && txt.host.length > 0
      ? txt.host
      : service.host || undefined;
  return selectSyncAddresses(service).map((address) => ({
    address,
    port: service.port,
    nonce: peerNonce,
    hostname,
    source: "discovery",
  }));
}

async function startSyncDiscovery(options: {
  syncHash: string;
  nonce: string;
  httpPort: number;
  onPeer: (peer: SyncPeer) => void;
  onError?: (error: unknown) => void;
}): Promise<{ stop: () => Promise<void> }> {
  const bonjour = new Bonjour(undefined, (error: unknown) => {
    options.onError?.(error);
  });
  bonjour.publish({
    name: `wape-${options.nonce}`,
    type: SYNC_SERVICE_TYPE,
    protocol: "tcp",
    port: options.httpPort,
    txt: {
      v: String(SYNC_PROTOCOL_VERSION),
      sync: options.syncHash,
      nonce: options.nonce,
      host: hostname(),
    },
  });
  const handleService = (service: DiscoveredSyncService) => {
    for (const peer of peersFromService(
      service,
      options.syncHash,
      options.nonce,
    )) {
      options.onPeer(peer);
    }
  };
  const browser = bonjour.find(
    { type: SYNC_SERVICE_TYPE, protocol: "tcp" },
    handleService,
  );
  browser.on("txt-update", handleService);
  browser.on("srv-update", handleService);

  return {
    stop: async () => {
      browser.stop();
      await settleWithin(1000, (done) => bonjour.unpublishAll(done));
      await settleWithin(1000, (done) => bonjour.destroy(done));
    },
  };
}

function settleWithin(
  ms: number,
  run: (done: () => void) => void,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    run(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function runWapeSync(
  options: SyncRunOptions,
): Promise<SyncRunResult> {
  const startedAt = Date.now();
  const syncId = normalizeSyncId(options.syncId);
  if (!syncId) {
    throw new Error("Sync ID cannot be empty.");
  }
  const timeoutMs = options.timeoutMs ?? 60_000;
  const session = createSyncSession(syncId);
  const { syncHash, nonce } = session;
  const status = options.onStatus ?? (() => {});

  const peers = new Map<string, SyncPeer>();
  const incomingRequest = createDeferred<{
    peer: SyncPeer;
    received: SyncReceivedCounts;
  }>();
  let roleStarted = false;
  let incomingRequestSettled = false;
  let server: Server | null = null;
  let discovery: { stop: () => Promise<void> } | null = null;
  let httpPort = 0;
  let finish!: (result: SyncRunResult) => void;
  let fail!: (error: unknown) => void;
  const completion = new Promise<SyncRunResult>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });

  const totalReceived = (received: SyncReceivedCounts) =>
    Object.values(received).reduce((sum, count) => sum + count, 0);

  const buildResult = (
    role: SyncRunResult["role"],
    peer: SyncPeer,
    received: SyncReceivedCounts,
    peerReceived?: SyncReceivedCounts,
  ): SyncRunResult => ({
    role,
    peer,
    received,
    totalReceived: totalReceived(received),
    peerReceived,
    peerTotalReceived: peerReceived ? totalReceived(peerReceived) : undefined,
    durationMs: Date.now() - startedAt,
  });

  const actAsResponder = async () => {
    status("Waiting for the other device to send its wape data...");
    const incoming = await incomingRequest.promise;
    finish(buildResult("responder", incoming.peer, incoming.received));
  };

  const candidatePeers = (peerNonce: string) =>
    Array.from(peers.values())
      .filter((peer) => peer.nonce === peerNonce)
      .sort((a, b) => addressRank(a.address) - addressRank(b.address));

  const actAsInitiator = async (target: SyncPeer) => {
    status(`Connecting to ${target.hostname ?? target.address}...`);
    const innerRequest: SyncRequestInnerPayload = {
      hostname: hostname(),
      httpPort,
      snapshot: createSyncSnapshot(),
    };
    const body = JSON.stringify({
      v: SYNC_PROTOCOL_VERSION,
      type: "wape-sync-request",
      syncHash,
      nonce,
      sealed: sealSyncPayload(session, innerRequest),
    } satisfies SyncEnvelope);
    const deadline = startedAt + timeoutMs;
    let lastError: unknown = null;

    while (Date.now() < deadline) {
      for (const peer of candidatePeers(target.nonce)) {
        try {
          const remaining = Math.max(deadline - Date.now(), 1);
          const response = await fetch(peerSyncUrl(peer), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal: AbortSignal.timeout(Math.min(remaining, 120_000)),
          });
          if (!response.ok) {
            throw new Error(`Peer returned HTTP ${response.status}`);
          }
          const envelope = parseSyncEnvelope(await response.json(), {
            type: "wape-sync-response",
            syncHash,
            nonce,
          });
          if (!envelope) {
            throw new Error("Peer returned an invalid sync response.");
          }
          const innerResponse = parseSyncResponseInner(
            openSyncPayload(session, envelope.sealed),
          );
          if (!innerResponse) {
            throw new Error("Peer returned an invalid sync response.");
          }
          const applied = applySyncSnapshot(innerResponse.snapshot);
          finish(
            buildResult(
              "initiator",
              peer,
              applied.received,
              innerResponse.received,
            ),
          );
          return;
        } catch (error) {
          lastError = error;
        }
      }
      await sleep(500);
    }
    fail(
      lastError instanceof Error
        ? lastError
        : new Error("Timed out waiting for the other wape device."),
    );
  };

  const tryStartRole = () => {
    if (roleStarted) return;
    if (incomingRequestSettled) {
      roleStarted = true;
      void actAsResponder().catch(fail);
      return;
    }
    const peer = Array.from(peers.values()).sort((a, b) =>
      a.nonce.localeCompare(b.nonce),
    )[0];
    if (!peer) return;
    roleStarted = true;
    status(`Found ${peer.hostname ?? peer.address}.`);
    if (nonce < peer.nonce) {
      void actAsInitiator(peer).catch(fail);
    } else {
      void actAsResponder().catch(fail);
    }
  };

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    status("Starting local sync listener...");
    server = await startSyncServer({
      session,
      onRequest: (peer, received) => {
        incomingRequestSettled = true;
        incomingRequest.resolve({ peer, received });
        tryStartRole();
      },
    });
    httpPort = (server.address() as AddressInfo).port;

    status("Searching for wape devices on this network...");
    discovery = await startSyncDiscovery({
      syncHash,
      nonce,
      httpPort,
      onPeer: (peer) => {
        peers.set(`${peer.address}:${peer.nonce}`, peer);
        tryStartRole();
      },
      onError: (error) => {
        status(
          `Discovery warning: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });

    timeout = setTimeout(() => {
      fail(new Error("Timed out waiting for another wape device."));
    }, timeoutMs);
    timeout.unref?.();

    return await completion;
  } finally {
    if (timeout) clearTimeout(timeout);
    await discovery?.stop();
    if (server) {
      await closeServer(server);
    }
  }
}
