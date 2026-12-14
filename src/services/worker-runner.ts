import { cpus } from "node:os";
import type { AppDatabase } from "../db";

// Chunked parallel execution over worker threads (extractor.worker.ts).
// Helpers return null when parallelism does not apply (in-memory DB, too
// little work, any worker failure) so callers keep sequential fallbacks.

export function workerDbPath(db: AppDatabase): string | null {
  const dbPath = (db.$client as { filename?: string }).filename;
  return dbPath && dbPath !== ":memory:" ? dbPath : null;
}

export function workerCpuCount(): number {
  return Math.min(8, Math.max(2, cpus().length - 1));
}

// Round-robin assignment balances load: contiguous groups/messages vary
// wildly in volume, so contiguous chunks finish very unevenly.
export function chunkRoundRobin<T>(items: T[], chunkCount: number): T[][] {
  const chunks: T[][] = Array.from({ length: chunkCount }, () => []);
  items.forEach((item, index) => {
    chunks[index % chunkCount]!.push(item);
  });
  return chunks.filter((chunk) => chunk.length > 0);
}

export async function runWorkerChunks(
  dbPath: string,
  requests: object[],
): Promise<unknown[] | null> {
  if (typeof Worker === "undefined" || requests.length === 0) return null;
  const workers: Worker[] = [];
  try {
    return await Promise.all(
      requests.map(
        (request) =>
          new Promise<unknown>((resolve, reject) => {
            const worker = new Worker(
              new URL("./extractor.worker.ts", import.meta.url),
            );
            workers.push(worker);
            worker.onmessage = (event: MessageEvent) => {
              worker.terminate();
              const data = event.data as { rows?: unknown; error?: string };
              if (data?.error) {
                reject(new Error(data.error));
              } else {
                resolve(data.rows);
              }
            };
            worker.onerror = (error) => {
              worker.terminate();
              reject(error instanceof Error ? error : new Error(String(error)));
            };
            worker.postMessage({ dbPath, ...request });
          }),
      ),
    );
  } catch {
    for (const worker of workers) {
      try {
        worker.terminate();
      } catch {
        // Already terminated
      }
    }
    return null;
  }
}
