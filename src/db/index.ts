import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "./schema";

export function getDatabase(dbPath: string) {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    sqlite.exec("PRAGMA cache_size = -65536;");
    sqlite.exec("PRAGMA mmap_size = 2147483648;");
    sqlite.exec("PRAGMA temp_store = MEMORY;");
  } catch {
    // Ignore pragma errors on restricted or in-memory SQLite handles
  }
  return drizzle({ client: sqlite, schema });
}

export type AppDatabase = ReturnType<typeof getDatabase>;
export * from "./schema";
