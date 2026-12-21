import { normalizeNigerianPhoneNumber } from "../phone";
import { getWapeDb } from "./db";
import { resolveListFilePath } from "./lists";

/**
 * Comparisons API
 */
export function getCanonicalComparisonKey(targets: string[]): string {
  const canonical = targets
    .map((t) => resolveListFilePath(t).toLowerCase())
    .sort();
  return canonical.join(":::");
}

export function getNotedComparison(targets: string[]): {
  exists: boolean;
  contacts: Set<string>;
} {
  const db = getWapeDb();
  const key = getCanonicalComparisonKey(targets);
  const compRow = db
    .query(`SELECT targets_key FROM noted_comparisons WHERE targets_key = ?`)
    .get(key);

  if (!compRow) {
    return { exists: false, contacts: new Set<string>() };
  }

  const rows = db
    .query(
      `SELECT c.phone
       FROM noted_comparison_contacts ncc
       JOIN contacts c ON c.id = ncc.contact_id
       WHERE ncc.targets_key = ?`,
    )
    .all(key) as { phone: string }[];

  return {
    exists: true,
    contacts: new Set(rows.map((r) => r.phone)),
  };
}

export function saveNotedComparison(
  targets: string[],
  contacts: Set<string> | string[],
): void {
  const db = getWapeDb();
  const key = getCanonicalComparisonKey(targets);
  const now = Date.now();

  db.transaction(() => {
    const insertContactStmt = db.prepare(
      `INSERT OR IGNORE INTO contacts (phone, created_at) VALUES (?, ?)`,
    );
    const insertNotedContactStmt = db.prepare(
      `INSERT OR IGNORE INTO noted_comparison_contacts (targets_key, contact_id) SELECT ?, id FROM contacts WHERE phone = ?`,
    );

    db.run(
      `INSERT OR REPLACE INTO noted_comparisons (targets_key, noted_at) VALUES (?, ?)`,
      [key, now],
    );
    db.run(`DELETE FROM noted_comparison_contacts WHERE targets_key = ?`, [
      key,
    ]);

    for (const phone of contacts) {
      const normalized = normalizeNigerianPhoneNumber(phone);
      if (normalized) {
        insertContactStmt.run(normalized, now);
        insertNotedContactStmt.run(key, normalized);
      }
    }
  })();
}
