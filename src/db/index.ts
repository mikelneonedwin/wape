import { Database } from "bun:sqlite";

// The WhatsApp backup is only ever read through raw SQL on the Bun SQLite
// client ($client), so getDatabase returns that client directly instead of
// wrapping it in an ORM layer every CLI invocation has to load.
export function getDatabase(dbPath: string) {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    sqlite.exec("PRAGMA cache_size = -65536;");
    sqlite.exec("PRAGMA mmap_size = 2147483648;");
    sqlite.exec("PRAGMA temp_store = MEMORY;");
  } catch {
    // Ignore pragma errors on restricted or in-memory SQLite handles
  }
  return { $client: sqlite };
}

export type AppDatabase = ReturnType<typeof getDatabase>;
export * from "./schema";
