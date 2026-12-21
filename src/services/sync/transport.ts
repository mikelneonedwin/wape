import { randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, networkInterfaces, platform } from "node:os";
import { applySyncSnapshot } from "./merge";
import {
  createSyncSnapshot,
  getSyncIdHash,
  getSyncProof,
  getSyncProofForJson,
  normalizeSyncId,
  syncProofsEqual,
} from "./snapshot";
import {
  SYNC_PROTOCOL_VERSION,
  type SyncDeviceInfo,
  type SyncPeer,
  type SyncReceivedCounts,
  type SyncRunOptions,
  type SyncRunResult,
  type SyncSnapshot,
} from "./types";

const SYNC_DISCOVERY_PORT = 43821;
const SYNC_DISCOVERY_INTERVAL_MS = 500;
const MAX_SYNC_PAYLOAD_BYTES = 256 * 1024 * 1024;

interface SyncResponsePayload {
  v: number;
  type: string;
  syncHash: string;
  nonce: string;
  proof: string;
  device: SyncDeviceInfo;
  received: SyncReceivedCounts;
  snapshot: SyncSnapshot;
}

interface SyncRequestPayload {
  v?: number;
  type?: string;
  syncHash?: string;
  nonce?: string;
  proof?: string;
  hostname?: string;
  httpPort?: number;
  snapshot?: SyncSnapshot;
}

interface SyncBeaconPayload {
  v?: number;
  type?: string;
  syncHash?: string;
  nonce?: string;
  port?: number;
  hostname?: string;
  platform?: string;
}

function getBroadcastAddresses(): string[] {
  const addresses = new Set<string>(["255.255.255.255", "127.0.0.1"]);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      addresses.add(entry.address);
      const mask = entry.netmask;
      if (mask && mask !== "255.255.255.255") {
        const broadcast = entry.address
          .split(".")
          .map((part, index) => {
            const maskPart = Number(mask.split(".")[index] ?? "255");
            return String(Number(part) | (~maskPart & 255));
          })
          .join(".");
        addresses.add(broadcast);
      }
    }
  }
  return Array.from(addresses);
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

async function startSyncServer(options: {
  syncHash: string;
  syncSecret: string;
  onRequest: (peer: SyncPeer, received: SyncReceivedCounts) => void;
}): Promise<Server> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method !== "POST" || req.url !== "/sync") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }

        const raw = await readRequestBody(req);
        const payload = JSON.parse(raw.toString("utf-8")) as SyncRequestPayload;

        if (
          payload.v !== SYNC_PROTOCOL_VERSION ||
          payload.type !== "wape-sync-request" ||
          payload.syncHash !== options.syncHash ||
          typeof payload.nonce !== "string" ||
          typeof payload.proof !== "string" ||
          !payload.snapshot ||
          !syncProofsEqual(
            payload.proof,
            getSyncProof(options.syncSecret, payload.nonce, payload.snapshot),
          )
        ) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid sync request" }));
          return;
        }

        const applied = applySyncSnapshot(payload.snapshot);
        const responseSnapshot = createSyncSnapshot();
        const response: SyncResponsePayload = {
          v: SYNC_PROTOCOL_VERSION,
          type: "wape-sync-response",
          syncHash: options.syncHash,
          nonce: payload.nonce,
          proof: getSyncProof(
            options.syncSecret,
            payload.nonce,
            responseSnapshot,
          ),
          device: {
            hostname: hostname(),
            platform: platform(),
            nonce: randomUUID(),
          },
          received: applied.received,
          snapshot: responseSnapshot,
        };

        const peer: SyncPeer = {
          address: req.socket.remoteAddress ?? "unknown",
          port:
            typeof payload.httpPort === "number" && payload.httpPort > 0
              ? payload.httpPort
              : 0,
          nonce: payload.nonce,
          hostname: payload.hostname,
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

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });

  return server;
}

async function startDiscoverySocket(options: {
  syncHash: string;
  nonce: string;
  httpPort: number;
  onPeer: (peer: SyncPeer) => void;
}): Promise<{ socket: dgram.Socket; stop: () => void }> {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const beacon = JSON.stringify({
    v: SYNC_PROTOCOL_VERSION,
    type: "wape-sync-beacon",
    syncHash: options.syncHash,
    nonce: options.nonce,
    port: options.httpPort,
    hostname: hostname(),
    platform: platform(),
  });
  const targets = getBroadcastAddresses();

  socket.on("message", (message, rinfo) => {
    try {
      const payload = JSON.parse(
        message.toString("utf-8"),
      ) as SyncBeaconPayload;
      if (
        payload.v !== SYNC_PROTOCOL_VERSION ||
        payload.type !== "wape-sync-beacon" ||
        payload.syncHash !== options.syncHash ||
        payload.nonce === options.nonce ||
        typeof payload.nonce !== "string" ||
        typeof payload.port !== "number" ||
        payload.port <= 0 ||
        payload.port > 65535
      ) {
        return;
      }
      options.onPeer({
        address: rinfo.address,
        port: payload.port,
        nonce: payload.nonce,
        hostname: payload.hostname,
        source: "beacon",
      });
    } catch {
      // Ignore malformed LAN traffic.
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(SYNC_DISCOVERY_PORT, "0.0.0.0", () => {
      socket.off("error", reject);
      socket.setBroadcast(true);
      resolve();
    });
  });

  const sendBeacon = () => {
    for (const address of targets) {
      socket.send(beacon, SYNC_DISCOVERY_PORT, address, () => {});
    }
  };
  sendBeacon();
  const timer = setInterval(sendBeacon, SYNC_DISCOVERY_INTERVAL_MS);
  timer.unref?.();

  return {
    socket,
    stop: () => {
      clearInterval(timer);
      try {
        socket.close();
      } catch {
        // Ignore close races during shutdown.
      }
    },
  };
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
  const syncHash = getSyncIdHash(syncId);
  const nonce = randomUUID();
  const status = options.onStatus ?? (() => {});

  const peers = new Map<string, SyncPeer>();
  const incomingRequest = createDeferred<{
    peer: SyncPeer;
    received: SyncReceivedCounts;
  }>();
  let roleStarted = false;
  let incomingRequestSettled = false;
  let server: Server | null = null;
  let discovery: { socket: dgram.Socket; stop: () => void } | null = null;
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

  const actAsInitiator = async (peer: SyncPeer) => {
    status(`Connecting to ${peer.hostname ?? peer.address}...`);
    const snapshot = createSyncSnapshot();
    const snapshotJson = JSON.stringify(snapshot);
    const proof = getSyncProofForJson(syncId, nonce, snapshotJson);
    const body = `{"v":${SYNC_PROTOCOL_VERSION},"type":"wape-sync-request","syncHash":"${syncHash}","nonce":"${nonce}","proof":"${proof}","hostname":${JSON.stringify(hostname())},"httpPort":${httpPort},"snapshot":${snapshotJson}}`;
    const deadline = startedAt + timeoutMs;
    let lastError: unknown = null;

    while (Date.now() < deadline) {
      try {
        const remaining = Math.max(deadline - Date.now(), 1);
        const response = await fetch(
          `http://${peer.address}:${peer.port}/sync`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            signal: AbortSignal.timeout(Math.min(remaining, 30_000)),
          },
        );
        if (!response.ok) {
          throw new Error(`Peer returned HTTP ${response.status}`);
        }
        const payload = (await response.json()) as SyncResponsePayload;
        if (
          payload.v !== SYNC_PROTOCOL_VERSION ||
          payload.type !== "wape-sync-response" ||
          payload.syncHash !== syncHash ||
          payload.nonce !== nonce ||
          typeof payload.proof !== "string" ||
          !payload.snapshot ||
          !payload.received ||
          !syncProofsEqual(
            payload.proof,
            getSyncProof(syncId, nonce, payload.snapshot),
          )
        ) {
          throw new Error("Peer returned an invalid sync response.");
        }
        const applied = applySyncSnapshot(payload.snapshot);
        finish(
          buildResult("initiator", peer, applied.received, payload.received),
        );
        return;
      } catch (error) {
        lastError = error;
        await sleep(500);
      }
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
      syncHash,
      syncSecret: syncId,
      onRequest: (peer, received) => {
        incomingRequestSettled = true;
        incomingRequest.resolve({ peer, received });
        tryStartRole();
      },
    });
    httpPort = (server.address() as AddressInfo).port;

    status("Searching for wape devices on this network...");
    discovery = await startDiscoverySocket({
      syncHash,
      nonce,
      httpPort,
      onPeer: (peer) => {
        peers.set(`${peer.address}:${peer.nonce}`, peer);
        tryStartRole();
      },
    });

    timeout = setTimeout(() => {
      fail(new Error("Timed out waiting for another wape device."));
    }, timeoutMs);
    timeout.unref?.();

    return await completion;
  } finally {
    if (timeout) clearTimeout(timeout);
    discovery?.stop();
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
  }
}
