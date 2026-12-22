import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { normalizeNigerianPhoneNumber } from "../phone";
import {
  getLockListPath,
  getMainListPath,
  getWapeDb,
  getWapeListsDir,
  normalizeListName,
} from "./db";
import {
  getContactIdsByPhone,
  insertMissingContacts,
  insertRowsBatched,
  loadListContactIdSet,
} from "./batched-writes";

/**
 * List Management API
 */
export function getOrCreateList(
  name: string,
  isGlobal = 0,
): { id: number; name: string } {
  const db = getWapeDb();
  const clean = normalizeListName(name);
  const now = Date.now();
  db.run(
    `INSERT OR IGNORE INTO lists (name, is_global, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    [clean, isGlobal, now, now],
  );
  const row = db
    .query(`SELECT id, name FROM lists WHERE name = ?`)
    .get(clean) as {
    id: number;
    name: string;
  };
  return row;
}

export function getAllKnownLists(): {
  name: string;
  path: string;
  isGlobal: boolean;
  count: number;
}[] {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT l.name, l.is_global, COUNT(lc.contact_id) as count
       FROM lists l
       LEFT JOIN list_contacts lc ON l.id = lc.list_id
       GROUP BY l.id
       ORDER BY l.is_global DESC, l.name ASC`,
    )
    .all() as { name: string; is_global: number; count: number }[];

  return rows.map((r) => ({
    name: r.is_global ? `${r.name} (Global)` : r.name,
    path: resolveListFilePath(r.name),
    isGlobal: Boolean(r.is_global),
    count: Number(r.count),
  }));
}

/**
 * Contact & List Data Operations
 */
export function getContactsFromList(listName: string): Set<string> {
  const db = getWapeDb();
  const clean = normalizeListName(listName);
  const rows = db
    .query(
      `SELECT c.phone
       FROM contacts c
       JOIN list_contacts lc ON c.id = lc.contact_id
       JOIN lists l ON l.id = lc.list_id
       WHERE l.name = ?`,
    )
    .all(clean) as { phone: string }[];

  return new Set(rows.map((r) => r.phone));
}

/**
 * Every phone number already saved as a contact, normalized, in one query.
 * Room ranking uses it to discount members the owner already knows, so a
 * large group made of old contacts cannot claim them as reach again.
 */
export function getSavedContactPhones(): Set<string> {
  const db = getWapeDb();
  const rows = db.query(`SELECT phone FROM contacts`).all() as {
    phone: string;
  }[];
  const phones = new Set<string>();
  for (const row of rows) {
    const normalized = normalizeNigerianPhoneNumber(row.phone);
    if (normalized) phones.add(normalized);
  }
  return phones;
}

export function saveContactsToList(
  listName: string,
  contacts: Set<string>,
): void {
  const db = getWapeDb();
  const list = getOrCreateList(listName);
  const now = Date.now();

  db.transaction(() => {
    const uniquePhones = new Set<string>();
    for (const phone of contacts) {
      const normalized = normalizeNigerianPhoneNumber(phone);
      if (normalized) {
        uniquePhones.add(normalized);
      }
    }
    insertMissingContacts(db, uniquePhones, now);
    const contactIdByPhone = getContactIdsByPhone(db, uniquePhones);

    db.run(`DELETE FROM list_contacts WHERE list_id = ?`, [list.id]);

    const sortedContactIds = Array.from(contactIdByPhone.values()).sort(
      (a, b) => a - b,
    );
    insertRowsBatched({
      db,
      table: "list_contacts",
      columns: "list_id, contact_id",
      rows: sortedContactIds.map((contactId) => [list.id, contactId]),
      ignoreConflicts: true,
    });

    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [now, list.id]);
  })();
}

export function addContactsToList(
  listName: string,
  newContacts: Set<string>,
): { uniqueExtractsCount: number; addedCount: number; totalCount: number } {
  const db = getWapeDb();
  const list = getOrCreateList(listName);
  const now = Date.now();
  let addedCount = 0;

  db.transaction(() => {
    const uniquePhones = new Set<string>();
    for (const phone of newContacts) {
      const normalized = normalizeNigerianPhoneNumber(phone);
      if (normalized) {
        uniquePhones.add(normalized);
      }
    }
    insertMissingContacts(db, uniquePhones, now);
    const contactIdByPhone = getContactIdsByPhone(db, uniquePhones);

    const beforeRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(list.id) as { cnt: number };

    const sortedContactIds = Array.from(contactIdByPhone.values()).sort(
      (a, b) => a - b,
    );
    const existingListIds = loadListContactIdSet(db, list.id);
    const missingContactIds = sortedContactIds.filter(
      (id) => !existingListIds.has(id),
    );
    insertRowsBatched({
      db,
      table: "list_contacts",
      columns: "list_id, contact_id",
      rows: missingContactIds.map((contactId) => [list.id, contactId]),
      ignoreConflicts: true,
    });

    const afterRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(list.id) as { cnt: number };

    addedCount = Math.max(0, afterRow.cnt - beforeRow.cnt);
    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [now, list.id]);
  })();

  const totalRow = db
    .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
    .get(list.id) as { cnt: number };

  return {
    uniqueExtractsCount: newContacts.size,
    addedCount,
    totalCount: totalRow.cnt,
  };
}

export function moveContactsBetweenLists(
  sourceListName: string,
  targetListName: string,
): {
  success: boolean;
  error?: string;
  movedCount: number;
  targetTotalCount: number;
} {
  const db = getWapeDb();
  const sourceClean = normalizeListName(sourceListName);
  const targetClean = normalizeListName(targetListName);

  const sourceRow = db
    .query(`SELECT id FROM lists WHERE name = ?`)
    .get(sourceClean) as { id: number } | null;
  if (!sourceRow) {
    return {
      success: false,
      error: `Source list '${sourceClean}' not found.`,
      movedCount: 0,
      targetTotalCount: 0,
    };
  }
  if (sourceClean === targetClean) {
    return {
      success: false,
      error: `Source and target are the same list ('${sourceClean}').`,
      movedCount: 0,
      targetTotalCount: 0,
    };
  }

  const targetList = getOrCreateList(targetClean);
  const now = Date.now();
  let movedCount = 0;
  let targetTotalCount = 0;

  db.transaction(() => {
    const beforeRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(sourceRow.id) as { cnt: number };
    movedCount = beforeRow.cnt;

    db.run(
      `INSERT OR IGNORE INTO list_contacts (list_id, contact_id)
       SELECT ?, contact_id FROM list_contacts WHERE list_id = ?
       ORDER BY contact_id`,
      [targetList.id, sourceRow.id],
    );
    db.run(`DELETE FROM list_contacts WHERE list_id = ?`, [sourceRow.id]);
    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [now, sourceRow.id]);
    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [
      now,
      targetList.id,
    ]);

    const afterRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(targetList.id) as { cnt: number };
    targetTotalCount = afterRow.cnt;
  })();

  return { success: true, movedCount, targetTotalCount };
}

export function getContactsForGroupJids(groupJids: string[]): Set<string> {
  const result = new Set<string>();
  const cleanJids = groupJids.map((j) => j.trim()).filter(Boolean);
  if (cleanJids.length === 0) return result;

  const db = getWapeDb();
  const placeholders = cleanJids.map(() => "?").join(", ");
  const rows = db
    .query(
      `SELECT DISTINCT c.phone
       FROM contacts c
       JOIN contact_group_sources cgs ON cgs.contact_id = c.id
       JOIN groups g ON g.id = cgs.group_id
       WHERE g.jid IN (${placeholders})`,
    )
    .all(...cleanJids) as { phone: string }[];

  for (const row of rows) {
    result.add(row.phone);
  }
  return result;
}

export function removeContactsFromList(
  listName: string,
  contactsToRemove: Set<string>,
): { uniqueExtractsCount: number; removedCount: number; totalCount: number } {
  const db = getWapeDb();
  const clean = normalizeListName(listName);
  const listRow = db
    .query(`SELECT id FROM lists WHERE name = ?`)
    .get(clean) as { id: number } | null;

  if (!listRow) {
    return {
      uniqueExtractsCount: contactsToRemove.size,
      removedCount: 0,
      totalCount: 0,
    };
  }

  let removedCount = 0;
  const now = Date.now();

  db.transaction(() => {
    db.run(
      "CREATE TEMP TABLE IF NOT EXISTS temp_rem_contacts (phone TEXT PRIMARY KEY)",
    );
    db.run("DELETE FROM temp_rem_contacts");

    const tempRows: (string | number)[][] = [];
    for (const phone of contactsToRemove) {
      const normalized = normalizeNigerianPhoneNumber(phone);
      if (normalized) {
        tempRows.push([normalized]);
      }
    }
    insertRowsBatched({
      db,
      table: "temp_rem_contacts",
      columns: "phone",
      rows: tempRows,
      ignoreConflicts: true,
    });

    const beforeRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(listRow.id) as { cnt: number };

    db.run(
      `DELETE FROM list_contacts
       WHERE list_id = ?
         AND contact_id IN (
           SELECT c.id FROM contacts c
           JOIN temp_rem_contacts trc ON c.phone = trc.phone
         )`,
      [listRow.id],
    );

    const afterRow = db
      .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
      .get(listRow.id) as { cnt: number };

    removedCount = Math.max(0, beforeRow.cnt - afterRow.cnt);
    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [now, listRow.id]);
  })();

  const totalRow = db
    .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
    .get(listRow.id) as { cnt: number };

  return {
    uniqueExtractsCount: contactsToRemove.size,
    removedCount,
    totalCount: totalRow.cnt,
  };
}

export function clearListContacts(listName: string): {
  success: boolean;
  clearedCount: number;
} {
  const db = getWapeDb();
  const clean = normalizeListName(listName);
  const listRow = db
    .query(`SELECT id FROM lists WHERE name = ?`)
    .get(clean) as { id: number } | null;

  if (!listRow) {
    return { success: false, clearedCount: 0 };
  }

  const countRow = db
    .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
    .get(listRow.id) as { cnt: number };
  const clearedCount = countRow ? countRow.cnt : 0;

  const now = Date.now();
  db.transaction(() => {
    db.run(`DELETE FROM list_contacts WHERE list_id = ?`, [listRow.id]);
    db.run(`UPDATE lists SET updated_at = ? WHERE id = ?`, [now, listRow.id]);
  })();

  return { success: true, clearedCount };
}

/**
 * File path resolver helper (for fallback or room display)
 */
export function resolveListFilePath(listNameOrPath: string): string {
  const trimmed = listNameOrPath.trim();
  const lower = trimmed.toLowerCase();

  if (lower === "main" || lower === "main.txt") {
    return getMainListPath();
  }

  if (lower === "lock" || lower === "lock.txt") {
    return getLockListPath();
  }

  // If explicit absolute path or homedir path
  if (isAbsolute(trimmed) || trimmed.startsWith("~")) {
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return join(homedir(), trimmed.slice(2));
    }
    return resolve(trimmed);
  }

  // If path contains directory separators (e.g. subdir/custom.txt or subdir\\custom.txt), but not just ./ or .\\
  if (
    (trimmed.includes("/") || trimmed.includes("\\")) &&
    !trimmed.startsWith("./") &&
    !trimmed.startsWith(".\\")
  ) {
    return resolve(trimmed);
  }

  const cleanName = trimmed.replace(/^(\.\/|\.\\)/, "");
  if (cleanName.toLowerCase().endsWith(".vcf")) {
    return resolve(cleanName);
  }
  if (existsSync(resolve(cleanName))) {
    return resolve(cleanName);
  }
  const filename = cleanName.endsWith(".txt") ? cleanName : `${cleanName}.txt`;
  return join(getWapeListsDir(), filename);
}

export function getListContactCount(listName: string): number {
  const db = getWapeDb();
  const clean = normalizeListName(listName);
  const listRow = db
    .query(`SELECT id FROM lists WHERE name = ?`)
    .get(clean) as { id: number } | null;
  if (!listRow) return 0;

  const totalRow = db
    .query(`SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?`)
    .get(listRow.id) as { cnt: number };
  return totalRow.cnt;
}
