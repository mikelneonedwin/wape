import type { Database } from "bun:sqlite";

/**
 * Multi-row VALUES inserts (500 rows per statement). Table/column names
 * are internal constants only; all values stay parameterized.
 */
export function insertRowsBatched(
  db: Database,
  table: string,
  columns: string,
  rows: readonly (string | number)[][],
  ignoreConflicts = false,
): void {
  if (rows.length === 0) return;
  const columnCount = columns.split(",").length;
  const rowPlaceholders = `(${Array.from({ length: columnCount }, () => "?").join(",")})`;
  const verb = ignoreConflicts ? "INSERT OR IGNORE" : "INSERT";
  const chunkSize = 500;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const params: (string | number)[] = [];
    for (const row of chunk) {
      params.push(...row);
    }
    db.run(
      `${verb} INTO ${table} (${columns}) VALUES ${chunk.map(() => rowPlaceholders).join(",")}`,
      params,
    );
  }
}

/**
 * Resolves phone -> contacts.id with one prepared lookup per phone, so
 * batch writers can stage integer-id rows in JS.
 */
export function getContactIdsByPhone(
  db: Database,
  phones: Iterable<string>,
): Map<string, number> {
  const getId = db.prepare(`SELECT id FROM contacts WHERE phone = ?`);
  const byPhone = new Map<string, number>();
  for (const phone of phones) {
    const row = getId.get(phone) as { id: number } | null;
    if (row) {
      byPhone.set(phone, row.id);
    }
  }
  return byPhone;
}

/**
 * Inserts only phones not already in contacts, returning the set of newly
 * inserted phones so callers can credit contributing groups in the same
 * transaction without an extra contacts lookup.
 */
export function insertMissingContacts(
  db: Database,
  uniquePhones: Set<string>,
  now: number,
): Set<string> {
  const existingRows = db.query(`SELECT phone FROM contacts`).all() as {
    phone: string;
  }[];
  const existing = new Set(existingRows.map((r) => r.phone));
  const missing = Array.from(uniquePhones).filter((p) => !existing.has(p));
  insertRowsBatched(
    db,
    "contacts",
    "phone, created_at",
    missing.map((phone) => [phone, now]),
    true,
  );
  return new Set(missing);
}

export function loadListContactIdSet(
  db: Database,
  listId: number,
): Set<number> {
  const rows = db
    .query(`SELECT contact_id FROM list_contacts WHERE list_id = ?`)
    .all(listId) as { contact_id: number }[];
  return new Set(rows.map((r) => r.contact_id));
}

export function roomGroupIdKeys(rawId: string | number): string[] {
  const idString = String(rawId).toLowerCase();
  if (idString.includes("@")) {
    return [idString];
  }
  return [idString, `${idString}@g.us`, `${idString}@s.whatsapp.net`];
}
