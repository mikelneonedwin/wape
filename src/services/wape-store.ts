import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  normalizeNigerianPhoneNumber,
  normalizeOwnerPhoneNumber,
  normalizeWhatsAppOwnerLid,
} from "./phone";
import { parseDateRange, type ExportFilterOptions } from "./chat-exporter";

export interface Room {
  id: string;
  groupIds?: (string | number)[];
  groupJidRowIds?: (string | number)[];
  groupNames: string[];
  targetList?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AppConfig {
  key?: string;
  backupPath?: string;
  defaultCompareRooms?: [string, string];
  updatedAt?: number;
}

export interface WapeConfigFile {
  version: string;
  key?: string;
  backupPath?: string;
  defaultCompareRooms?: [string, string];
  updatedAt?: number;
}

export interface IgnoredGroup {
  jid: string;
  subject: string;
  communityName?: string | null;
  ignoredAt: number;
}

export interface RoomRankIgnore {
  roomId: string;
  jid: string;
  label: string;
  ignoredAt: number;
}

export interface ContactProvenanceSource {
  sourceType: string;
  sourceLabel: string;
  ownerPhone: string | null;
  scannedAt: number;
  groups: Array<{
    jid: string;
    subject: string;
    communityName: string | null;
  }>;
}

export interface ContactProvenanceGroup {
  jid: string;
  subject: string;
  communityName: string | null;
  rooms?: string[];
  sources: Array<{
    sourceType: string;
    sourceLabel: string;
    ownerPhone: string | null;
    scannedAt: number;
  }>;
}

export interface ContactProvenance {
  phone: string;
  groups: ContactProvenanceGroup[];
  sources: ContactProvenanceSource[];
  rooms: string[];
  lists: string[];
  totalGroupsCount: number;
}

export function getWapeDir(): string {
  const dir = process.env.WAPE_HOME
    ? resolve(process.env.WAPE_HOME)
    : join(homedir(), ".wape");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getWapeConfigFile(): string {
  return join(getWapeDir(), "config.json");
}

export function getRoomsConfigFile(): string {
  return join(getWapeDir(), "rooms.json");
}

export function getSavedLinksFile(): string {
  return join(getWapeDir(), "links.json");
}

export function getIgnoredGroupsConfigFile(): string {
  return join(getWapeDir(), "ignored-groups.json");
}

export function getComparisonsFile(): string {
  return join(getWapeDir(), "comparisons.json");
}

export function getLastAdhocScanFile(): string {
  return join(tmpdir(), "wape-last-adhoc-scan.txt");
}

export function getAppConfig(): AppConfig {
  const file = getWapeConfigFile();
  if (!existsSync(file)) {
    return {};
  }
  try {
    const raw = readFileSync(file, "utf-8");
    return JSON.parse(raw) as AppConfig;
  } catch {
    return {};
  }
}

export function saveAppConfig(
  config: AppConfig & { clearDefaultCompare?: boolean },
): void {
  const file = getWapeConfigFile();
  const current = getAppConfig();
  const { clearDefaultCompare: _clearDefaultCompare, ...configValues } = config;
  const updated: WapeConfigFile = {
    version: "1.0.0",
    ...current,
    ...configValues,
    updatedAt: config.updatedAt ?? Date.now(),
  };
  if (
    config.clearDefaultCompare ||
    (config.defaultCompareRooms === undefined &&
      "defaultCompareRooms" in config)
  ) {
    delete updated.defaultCompareRooms;
  }
  writeFileSync(file, JSON.stringify(updated, null, 2), "utf-8");
}

export function getWapeDbFile(): string {
  return join(getWapeDir(), "wape.db");
}

export function getWapeListsDir(): string {
  return join(getWapeDir(), "lists");
}

export function getMainListPath(): string {
  return join(getWapeListsDir(), "main.txt");
}

export function getLockListPath(): string {
  return join(getWapeListsDir(), "lock.txt");
}

let cachedDb: Database | null = null;
let currentDbPath: string | null = null;

export function getWapeDb(): Database {
  const dbPath = getWapeDbFile();
  if (cachedDb && currentDbPath === dbPath) {
    return cachedDb;
  }

  const isNewDb = !existsSync(dbPath);
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  // Batch provenance/list writes random-access this file's indexes; a
  // page cache that can hold the file keeps those probes off disk.
  db.exec("PRAGMA cache_size = -65536;");
  db.exec("PRAGMA mmap_size = 268435456;");

  initWapeDbSchema(db);

  if (isNewDb) {
    migrateLegacyDataToSqlite(db);
  }

  cachedDb = db;
  currentDbPath = dbPath;
  return db;
}

function initWapeDbSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      is_global INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS list_contacts (
      list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      PRIMARY KEY (list_id, contact_id)
    );

    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      owner_phone TEXT,
      owner_lid TEXT,
      scanned_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      jid TEXT NOT NULL,
      subject TEXT NOT NULL,
      community_name TEXT,
      participant_count INTEGER,
      participant_count_at INTEGER,
      UNIQUE(source_id, jid)
    );

    CREATE TABLE IF NOT EXISTS contact_group_sources (
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      PRIMARY KEY (contact_id, group_id)
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT,
      target_list TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      group_id TEXT NOT NULL,
      group_name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS saved_links (
      url TEXT PRIMARY KEY,
      saved_at INTEGER NOT NULL,
      group_jid TEXT,
      group_name TEXT
    );

    CREATE TABLE IF NOT EXISTS ignored_groups (
      jid TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      community_name TEXT,
      ignored_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_rank_group_ignores (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      jid TEXT NOT NULL,
      label TEXT NOT NULL,
      ignored_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, jid)
    );

    CREATE TABLE IF NOT EXISTS noted_comparisons (
      targets_key TEXT PRIMARY KEY,
      noted_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS noted_comparison_contacts (
      targets_key TEXT NOT NULL REFERENCES noted_comparisons(targets_key) ON DELETE CASCADE,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      PRIMARY KEY (targets_key, contact_id)
    );

    CREATE TABLE IF NOT EXISTS group_contributions (
      group_jid TEXT NOT NULL,
      item_kind TEXT NOT NULL,
      item_key TEXT NOT NULL,
      produced_at INTEGER NOT NULL,
      PRIMARY KEY (group_jid, item_kind, item_key)
    );

    CREATE TABLE IF NOT EXISTS group_contributions_backfill (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      completed_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitored_contacts (
      phone TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitor_group_sightings (
      phone TEXT NOT NULL,
      group_jid TEXT NOT NULL,
      group_subject TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (phone, group_jid)
    );

    CREATE VIEW IF NOT EXISTS known_monitor_groups AS
      SELECT ms.phone AS phone, ms.group_jid AS group_jid
      FROM monitor_group_sightings ms
      UNION
      SELECT c.phone AS phone, LOWER(g.jid) AS group_jid
      FROM contact_group_sources cgs
      JOIN contacts c ON c.id = cgs.contact_id
      JOIN groups g ON g.id = cgs.group_id;

    CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);
    CREATE INDEX IF NOT EXISTS idx_groups_jid ON groups(jid);
    CREATE INDEX IF NOT EXISTS idx_room_groups_room ON room_groups(room_id);
    CREATE INDEX IF NOT EXISTS idx_room_groups_group ON room_groups(group_id);
    CREATE INDEX IF NOT EXISTS idx_cgs_group ON contact_group_sources(group_id);
    CREATE INDEX IF NOT EXISTS idx_lc_contact ON list_contacts(contact_id);
    CREATE INDEX IF NOT EXISTS idx_gc_group_kind_time ON group_contributions(group_jid, item_kind, produced_at);
  `);

  const savedLinksCols = db.query(`PRAGMA table_info(saved_links)`).all() as {
    name: string;
  }[];
  const savedLinksColNames = new Set(savedLinksCols.map((c) => c.name));
  if (!savedLinksColNames.has("group_jid")) {
    db.run(`ALTER TABLE saved_links ADD COLUMN group_jid TEXT`);
  }
  if (!savedLinksColNames.has("group_name")) {
    db.run(`ALTER TABLE saved_links ADD COLUMN group_name TEXT`);
  }

  const groupsCols = db.query(`PRAGMA table_info(groups)`).all() as {
    name: string;
  }[];
  const groupsColNames = new Set(groupsCols.map((c) => c.name));
  if (!groupsColNames.has("participant_count")) {
    db.run(`ALTER TABLE groups ADD COLUMN participant_count INTEGER`);
  }
  if (!groupsColNames.has("participant_count_at")) {
    db.run(`ALTER TABLE groups ADD COLUMN participant_count_at INTEGER`);
  }

  // The owner's WhatsApp LID sits next to owner_phone on each source. The
  // pair is the fingerprint that ties later backups from the same account
  // to the label chosen for the first one, even when only one half of the
  // pair is detectable in a given backup. Sources recorded before this
  // column existed simply carry a null LID until their next scan.
  const sourcesCols = db.query(`PRAGMA table_info(sources)`).all() as {
    name: string;
  }[];
  const sourcesColNames = new Set(sourcesCols.map((c) => c.name));
  if (!sourcesColNames.has("owner_lid")) {
    db.run(`ALTER TABLE sources ADD COLUMN owner_lid TEXT`);
  }

  // Ensure default global lists exist
  const now = Date.now();
  db.run(
    `INSERT OR IGNORE INTO lists (name, is_global, created_at, updated_at) VALUES ('main', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT OR IGNORE INTO lists (name, is_global, created_at, updated_at) VALUES ('lock', 1, ?, ?)`,
    [now, now],
  );

  // Clean up any accidentally created path-based lists from previous runs
  const badLists = db
    .query(
      `SELECT id, name FROM lists WHERE name LIKE '%/%' OR name LIKE '%\\\\%'`,
    )
    .all() as { id: number; name: string }[];
  for (const bad of badLists) {
    const cleanName = normalizeListName(bad.name);
    if (cleanName && cleanName !== bad.name) {
      const targetList = db
        .query(`SELECT id FROM lists WHERE name = ?`)
        .get(cleanName) as { id: number } | null;
      if (targetList) {
        db.run(
          `INSERT OR IGNORE INTO list_contacts (list_id, contact_id) SELECT ?, contact_id FROM list_contacts WHERE list_id = ?`,
          [targetList.id, bad.id],
        );
      }
    }
    db.run(`DELETE FROM lists WHERE id = ?`, [bad.id]);
  }

  // Remove test artifact rooms if any leaked with 0 groups
  db.run(
    `DELETE FROM rooms WHERE id = 'renamed-room-1' AND NOT EXISTS (SELECT 1 FROM room_groups WHERE room_id = 'renamed-room-1')`,
  );

  // Clean up any .txt suffix in rooms.target_list
  db.run(
    `UPDATE rooms SET target_list = substr(target_list, 1, length(target_list) - 4) WHERE target_list LIKE '%.txt'`,
  );

  // Clean up legacy room-labeled and duplicate primary sources into a canonical 'Primary Backup' source
  const primarySources = db
    .query(
      `SELECT id, type, label FROM sources WHERE type = 'primary' OR label LIKE 'Room: %' ORDER BY id ASC`,
    )
    .all() as Array<{ id: number; type: string; label: string }>;

  if (primarySources.length > 0) {
    db.transaction(() => {
      let canonicalPrimary = db
        .query(
          `SELECT id FROM sources WHERE type = 'primary' AND label = 'Primary Backup' LIMIT 1`,
        )
        .get() as { id: number } | null;

      if (!canonicalPrimary) {
        const first = primarySources[0]!;
        db.run(
          `UPDATE sources SET type = 'primary', label = 'Primary Backup' WHERE id = ?`,
          [first.id],
        );
        canonicalPrimary = { id: first.id };
      }

      const canonicalId = canonicalPrimary.id;

      for (const src of primarySources) {
        if (src.id === canonicalId) continue;

        const srcGroups = db
          .query(
            `SELECT id, jid, subject, community_name FROM groups WHERE source_id = ?`,
          )
          .all(src.id) as Array<{
          id: number;
          jid: string;
          subject: string;
          community_name: string | null;
        }>;

        for (const g of srcGroups) {
          const existingTargetGroup = db
            .query(`SELECT id FROM groups WHERE source_id = ? AND jid = ?`)
            .get(canonicalId, g.jid) as { id: number } | null;

          if (existingTargetGroup) {
            db.run(
              `INSERT OR IGNORE INTO contact_group_sources (contact_id, group_id)
               SELECT contact_id, ? FROM contact_group_sources WHERE group_id = ?`,
              [existingTargetGroup.id, g.id],
            );
            db.run(`DELETE FROM contact_group_sources WHERE group_id = ?`, [
              g.id,
            ]);
            db.run(`DELETE FROM groups WHERE id = ?`, [g.id]);
          } else {
            db.run(`UPDATE groups SET source_id = ? WHERE id = ?`, [
              canonicalId,
              g.id,
            ]);
          }
        }

        db.run(`DELETE FROM sources WHERE id = ?`, [src.id]);
      }
    })();
  }
}

function migrateLegacyDataToSqlite(db: Database): void {
  const wapeDir = getWapeDir();
  const listsDir = join(wapeDir, "lists");
  const roomsFile = join(wapeDir, "rooms.json");
  const linksFile = join(wapeDir, "links.json");
  const ignoredFile = join(wapeDir, "ignored-groups.json");
  const comparisonsFile = join(wapeDir, "comparisons.json");

  db.transaction(() => {
    const now = Date.now();

    // 1. Migrate text lists
    if (existsSync(listsDir)) {
      const files = readdirSync(listsDir);
      for (const file of files) {
        if (!file.endsWith(".txt")) continue;
        const listName = file.replace(/\.txt$/, "");
        const isGlobal = listName === "main" || listName === "lock" ? 1 : 0;
        db.run(
          `INSERT OR IGNORE INTO lists (name, is_global, created_at, updated_at) VALUES (?, ?, ?, ?)`,
          [listName, isGlobal, now, now],
        );
        const listRow = db
          .query(`SELECT id FROM lists WHERE name = ?`)
          .get(listName) as { id: number } | null;
        if (!listRow) continue;

        try {
          const content = readFileSync(join(listsDir, file), "utf-8");
          const lines = content.split(/\r?\n/);
          for (const line of lines) {
            const normalized = normalizeNigerianPhoneNumber(line.trim());
            if (normalized) {
              db.run(
                `INSERT OR IGNORE INTO contacts (phone, created_at) VALUES (?, ?)`,
                [normalized, now],
              );
              const contactRow = db
                .query(`SELECT id FROM contacts WHERE phone = ?`)
                .get(normalized) as { id: number } | null;
              if (contactRow) {
                db.run(
                  `INSERT OR IGNORE INTO list_contacts (list_id, contact_id) VALUES (?, ?)`,
                  [listRow.id, contactRow.id],
                );
              }
            }
          }
        } catch {
          // Ignore read errors
        }
      }
    }

    // 2. Migrate rooms.json
    interface LegacyRoomJson {
      id?: string;
      targetList?: string;
      createdAt?: number;
      updatedAt?: number;
      groupIds?: (string | number)[];
      groupJidRowIds?: (string | number)[];
      groupNames?: string[];
    }
    if (existsSync(roomsFile)) {
      try {
        const raw = readFileSync(roomsFile, "utf-8");
        const parsed = JSON.parse(raw) as
          { rooms?: LegacyRoomJson[] } | LegacyRoomJson[];
        const list = Array.isArray(parsed) ? parsed : (parsed.rooms ?? []);
        for (const r of list) {
          const roomId = (r.id ?? "").trim().toLowerCase();
          if (!roomId) continue;
          db.run(
            `INSERT OR REPLACE INTO rooms (id, name, target_list, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
            [
              roomId,
              null,
              r.targetList ?? `${roomId}.txt`,
              r.createdAt ?? now,
              r.updatedAt ?? now,
            ],
          );
          db.run(`DELETE FROM room_groups WHERE room_id = ?`, [roomId]);
          const ids: (string | number)[] = r.groupIds ?? r.groupJidRowIds ?? [];
          const names: string[] = r.groupNames ?? [];
          for (let i = 0; i < ids.length; i++) {
            const rawId = ids[i];
            if (rawId === undefined) continue;
            const groupName = names[i] || String(rawId);
            db.run(
              `INSERT INTO room_groups (room_id, group_id, group_name, sort_order) VALUES (?, ?, ?, ?)`,
              [roomId, String(rawId), groupName, i],
            );
          }
        }
      } catch {
        // Ignore read errors
      }
    }

    // 3. Migrate links.json
    if (existsSync(linksFile)) {
      try {
        const raw = readFileSync(linksFile, "utf-8");
        const parsed = JSON.parse(raw) as { links?: string[] } | string[];
        const list = Array.isArray(parsed) ? parsed : (parsed.links ?? []);
        for (const link of list) {
          const trimmed = (link ?? "").trim();
          if (trimmed) {
            db.run(
              `INSERT OR IGNORE INTO saved_links (url, saved_at) VALUES (?, ?)`,
              [trimmed, now],
            );
          }
        }
      } catch {
        // Ignore read errors
      }
    }

    // 4. Migrate ignored-groups.json
    interface LegacyIgnoredGroupJson {
      jid?: string;
      subject?: string;
      communityName?: string | null;
      ignoredAt?: number;
    }
    if (existsSync(ignoredFile)) {
      try {
        const raw = readFileSync(ignoredFile, "utf-8");
        const parsed = JSON.parse(raw) as
          { groups?: LegacyIgnoredGroupJson[] } | LegacyIgnoredGroupJson[];
        const list = Array.isArray(parsed) ? parsed : (parsed.groups ?? []);
        for (const g of list) {
          const jid = (g.jid ?? "").trim();
          const subject = (g.subject ?? "").trim();
          if (jid && subject) {
            db.run(
              `INSERT OR REPLACE INTO ignored_groups (jid, subject, community_name, ignored_at) VALUES (?, ?, ?, ?)`,
              [jid, subject, g.communityName ?? null, g.ignoredAt ?? now],
            );
          }
        }
      } catch {
        // Ignore read errors
      }
    }

    // 5. Migrate comparisons.json
    if (existsSync(comparisonsFile)) {
      try {
        const raw = readFileSync(comparisonsFile, "utf-8");
        const parsed = JSON.parse(raw) as Record<string, string[]>;
        for (const [key, contactsList] of Object.entries(parsed)) {
          if (!Array.isArray(contactsList)) continue;
          db.run(
            `INSERT OR REPLACE INTO noted_comparisons (targets_key, noted_at) VALUES (?, ?)`,
            [key, now],
          );
          db.run(
            `DELETE FROM noted_comparison_contacts WHERE targets_key = ?`,
            [key],
          );
          for (const item of contactsList) {
            const normalized = normalizeNigerianPhoneNumber(item);
            if (normalized) {
              db.run(
                `INSERT OR IGNORE INTO contacts (phone, created_at) VALUES (?, ?)`,
                [normalized, now],
              );
              const contactRow = db
                .query(`SELECT id FROM contacts WHERE phone = ?`)
                .get(normalized) as { id: number } | null;
              if (contactRow) {
                db.run(
                  `INSERT OR IGNORE INTO noted_comparison_contacts (targets_key, contact_id) VALUES (?, ?)`,
                  [key, contactRow.id],
                );
              }
            }
          }
        }
      } catch {
        // Ignore read errors
      }
    }
  })();
}

/**
 * List Management API
 */
export function normalizeListName(target: string): string {
  if (!target) return "";
  const trimmed = target.trim();
  const listsDir = resolve(getWapeListsDir());

  let expanded = trimmed;
  if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = join(homedir(), expanded.slice(2));
  }

  const resolved = resolve(expanded);

  if (
    resolved === listsDir ||
    resolved.startsWith(listsDir + "/") ||
    resolved.startsWith(listsDir + "\\")
  ) {
    const rel = relative(listsDir, resolved);
    return rel.replace(/\.[^/.\\]+$/, "");
  }

  const base = basename(expanded);
  return base.replace(/\.[^/.\\]+$/, "");
}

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
    insertRowsBatched(
      db,
      "list_contacts",
      "list_id, contact_id",
      sortedContactIds.map((contactId) => [list.id, contactId]),
      true,
    );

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
    insertRowsBatched(
      db,
      "list_contacts",
      "list_id, contact_id",
      missingContactIds.map((contactId) => [list.id, contactId]),
      true,
    );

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
    insertRowsBatched(db, "temp_rem_contacts", "phone", tempRows, true);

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

/**
 * Provenance & Source Tracking API
 */
export interface RecordProvenanceGroupItem {
  jid: string;
  subject: string;
  communityName: string | null;
  phones: string[];
  participantCount?: number | null;
  /** Normalized phone -> earliest join timestamp (ms) in this group. */
  phoneFirstSeenMs?: Map<string, number> | Record<string, number>;
}

const GROUP_UPSERT_SQL = `INSERT INTO groups (source_id, jid, subject, community_name, participant_count, participant_count_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(source_id, jid) DO UPDATE SET subject = excluded.subject, community_name = excluded.community_name, participant_count = COALESCE(excluded.participant_count, groups.participant_count), participant_count_at = CASE WHEN excluded.participant_count IS NOT NULL THEN excluded.participant_count_at ELSE groups.participant_count_at END`;

/**
 * Multi-row VALUES inserts (500 rows per statement). Table/column names
 * are internal constants only; all values stay parameterized.
 */
function insertRowsBatched(
  db: ReturnType<typeof getWapeDb>,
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
function getContactIdsByPhone(
  db: ReturnType<typeof getWapeDb>,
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
function insertMissingContacts(
  db: ReturnType<typeof getWapeDb>,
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

function getPhoneFirstSeenMs(
  firstSeen: Map<string, number> | Record<string, number> | undefined,
  phone: string,
): number | undefined {
  if (!firstSeen) return undefined;
  if (firstSeen instanceof Map) return firstSeen.get(phone);
  return firstSeen[phone];
}

/**
 * Records net-new phone contributions for every group that surfaced a newly
 * discovered phone during this scan. All groups containing a newly discovered
 * phone receive credit, stamped at the member's join timestamp in that group
 * (or scan time if unavailable).
 */
function recordPhoneContributions(
  db: ReturnType<typeof getWapeDb>,
  groups: {
    jid: string;
    phones: string[];
    phoneFirstSeenMs?: Map<string, number> | Record<string, number>;
  }[],
  newlyInsertedPhones: Set<string>,
  now: number,
): void {
  if (newlyInsertedPhones.size === 0) return;

  const staged = new Map<
    string,
    { groupJid: string; phone: string; producedAt: number }
  >();
  for (const group of groups) {
    for (const rawPhone of group.phones) {
      const normalized = normalizeNigerianPhoneNumber(rawPhone);
      if (!normalized || !newlyInsertedPhones.has(normalized)) continue;
      const seenAt = getPhoneFirstSeenMs(group.phoneFirstSeenMs, normalized);
      const producedAt =
        seenAt !== undefined && Number.isFinite(seenAt) ? seenAt : now;
      const key = `${group.jid}\0${normalized}`;
      const prev = staged.get(key);
      if (!prev || producedAt < prev.producedAt) {
        staged.set(key, { groupJid: group.jid, phone: normalized, producedAt });
      }
    }
  }

  if (staged.size === 0) return;
  const rows = Array.from(staged.values())
    .sort(
      (a, b) =>
        a.groupJid.localeCompare(b.groupJid) || a.phone.localeCompare(b.phone),
    )
    .map((entry) => [entry.groupJid, "phone", entry.phone, entry.producedAt]);

  insertRowsBatched(
    db,
    "group_contributions",
    "group_jid, item_kind, item_key, produced_at",
    rows,
    true,
  );
}

/**
 * Loads existing provenance pairs for one source, grouped by group id, so
 * batch writers can insert only the pairs that are actually new.
 */
function loadExistingCgsByGroup(
  db: ReturnType<typeof getWapeDb>,
  sourceId: number,
): Map<number, Set<number>> {
  const rows = db
    .query(
      `SELECT cgs.contact_id AS contact_id, cgs.group_id AS group_id
       FROM contact_group_sources cgs
       JOIN groups g ON g.id = cgs.group_id
       WHERE g.source_id = ?`,
    )
    .all(sourceId) as { contact_id: number; group_id: number }[];
  const byGroup = new Map<number, Set<number>>();
  for (const row of rows) {
    let set = byGroup.get(row.group_id);
    if (!set) {
      set = new Set<number>();
      byGroup.set(row.group_id, set);
    }
    set.add(row.contact_id);
  }
  return byGroup;
}

function filterMissingCgsRows(
  rows: (string | number)[][],
  existingByGroup: Map<number, Set<number>>,
): (string | number)[][] {
  return rows.filter(
    ([contactId, groupId]) =>
      !existingByGroup.get(groupId as number)?.has(contactId as number),
  );
}

function loadListContactIdSet(
  db: ReturnType<typeof getWapeDb>,
  listId: number,
): Set<number> {
  const rows = db
    .query(`SELECT contact_id FROM list_contacts WHERE list_id = ?`)
    .all(listId) as { contact_id: number }[];
  return new Set(rows.map((r) => r.contact_id));
}

/**
 * Normalizes a participant count coming from a backup or a sync peer to a
 * non-negative integer, or null when the value is absent or not usable.
 */
export function sanitizeParticipantCount(
  value: number | null | undefined,
): number | null {
  return value !== undefined &&
    value !== null &&
    Number.isFinite(value) &&
    value >= 0
    ? Math.trunc(value)
    : null;
}

function storedOwnerPhone(value: string | null | undefined): string | null {
  // Stored verbatim, as sources always were: displays format the value at
  // print time. Matching tolerates the different recorded spellings of the
  // same number instead (see ownerPhoneMatchCandidates).
  const trimmed = value?.trim() ?? "";
  return trimmed ? trimmed : null;
}

function ownerPhoneMatchCandidates(value: string | null | undefined): string[] {
  const trimmed = storedOwnerPhone(value);
  if (!trimmed) return [];
  const normalized = normalizeOwnerPhoneNumber(trimmed) ?? trimmed;
  const digits = normalized.replace(/\D/g, "");
  const candidates = new Set<string>([trimmed, normalized, digits]);
  if (digits.length === 13 && digits.startsWith("234")) {
    candidates.add(`0${digits.slice(3)}`);
    candidates.add(digits.slice(3));
  } else if (digits.length === 11 && digits.startsWith("0")) {
    candidates.add(`234${digits.slice(1)}`);
    candidates.add(digits.slice(1));
  }
  return [...candidates];
}

function normalizeStoredOwnerLid(
  value: string | null | undefined,
): string | null {
  return normalizeWhatsAppOwnerLid(value);
}

/**
 * Finds the label previously chosen for one-off backups taken from the same
 * WhatsApp account, matched on the owner identity recorded inside those
 * backups (owner phone or LID), never on the decryption key, which changes
 * with every backup. Matching on either identifier means a backup still
 * resolves after the owner changes phone numbers, as long as the LID was
 * recorded, and a LID-only backup resolves against a source recorded with
 * only a phone number once that source has been rescanned. The LID is the
 * account-bound identifier, so it takes precedence over the phone when the
 * two point at different labels, and a phone match whose stored LID
 * contradicts the detected LID does not count, which keeps a recycled phone
 * number from resolving to its previous owner. The generic fallback label
 * is never returned, since reusing it would hide a real label recorded
 * earlier for the same owner.
 */
export function findKnownOneoffLabel(options: {
  ownerPhone?: string | null;
  ownerLid?: string | null;
}): string | null {
  const phoneCandidates = ownerPhoneMatchCandidates(options.ownerPhone);
  const ownerLid = normalizeStoredOwnerLid(options.ownerLid);
  if (phoneCandidates.length === 0 && !ownerLid) return null;

  const db = getWapeDb();
  const clauses: string[] = [];
  const params: string[] = [];
  if (phoneCandidates.length > 0) {
    clauses.push(
      `owner_phone IN (${phoneCandidates.map(() => "?").join(", ")})`,
    );
    params.push(...phoneCandidates);
  }
  if (ownerLid) {
    clauses.push("owner_lid = ?");
    params.push(ownerLid);
  }

  let lidGuard = "";
  const orderBy = ownerLid
    ? `CASE WHEN owner_lid = ? THEN 0 ELSE 1 END, scanned_at DESC`
    : `scanned_at DESC`;
  if (ownerLid) {
    lidGuard = `AND (owner_lid IS NULL OR owner_lid = ?)`;
    params.push(ownerLid);
  }
  const orderParams = ownerLid ? [ownerLid] : [];

  const row = db
    .query(
      `SELECT label FROM sources
       WHERE type = 'oneoff'
         AND label <> 'One-off Backup'
         AND (${clauses.join(" OR ")})
         ${lidGuard}
       ORDER BY ${orderBy}
       LIMIT 1`,
    )
    .get(...params, ...orderParams) as { label: string } | null;
  const label = row?.label?.trim();
  return label ? label : null;
}

export function recordScanProvenance(options: {
  type: "primary" | "oneoff";
  label: string;
  ownerPhone?: string | null;
  ownerLid?: string | null;
  groups: RecordProvenanceGroupItem[];
}): { sourceId: number } {
  const db = getWapeDb();
  const now = Date.now();

  let sourceId = 0;

  db.transaction(() => {
    const ownerPhone = storedOwnerPhone(options.ownerPhone);
    const ownerLid = normalizeStoredOwnerLid(options.ownerLid);
    const insertSourceStmt = db.prepare(
      `INSERT INTO sources (type, label, owner_phone, owner_lid, scanned_at) VALUES (?, ?, ?, ?, ?)`,
    );
    const updateSourceStmt = db.prepare(
      `UPDATE sources SET scanned_at = ?, owner_phone = COALESCE(?, owner_phone), owner_lid = COALESCE(?, owner_lid) WHERE id = ?`,
    );
    const insertGroupStmt = db.prepare(GROUP_UPSERT_SQL);

    const existingSource = db
      .query(`SELECT id FROM sources WHERE type = ? AND label = ?`)
      .get(options.type, options.label) as { id: number } | null;

    if (existingSource) {
      sourceId = existingSource.id;
      updateSourceStmt.run(now, ownerPhone, ownerLid, sourceId);
    } else {
      insertSourceStmt.run(
        options.type,
        options.label,
        ownerPhone,
        ownerLid,
        now,
      );
      const sourceRow = db.query(`SELECT last_insert_rowid() as id`).get() as {
        id: number;
      };
      sourceId = sourceRow.id;
    }

    // Rows are staged in JS and written with batched inserts (see
    // syncRoomsBatchToStore for the same pattern).
    const provRows: { jid: string; phone: string }[] = [];
    const uniquePhones = new Set<string>();
    const getGroupStmt = db.prepare(
      "SELECT id FROM groups WHERE source_id = ? AND jid = ?",
    );
    const groupIdByJid = new Map<string, number>();

    for (const group of options.groups) {
      const participantCount = sanitizeParticipantCount(group.participantCount);
      insertGroupStmt.run(
        sourceId,
        group.jid,
        group.subject,
        group.communityName ?? null,
        participantCount,
        participantCount !== null ? now : null,
      );
      const gRow = getGroupStmt.get(sourceId, group.jid) as { id: number };
      groupIdByJid.set(group.jid, gRow.id);

      for (const rawPhone of group.phones) {
        const normalized = normalizeNigerianPhoneNumber(rawPhone);
        if (normalized) {
          provRows.push({ jid: group.jid, phone: normalized });
          uniquePhones.add(normalized);
        }
      }
    }

    const newlyInsertedPhones = insertMissingContacts(db, uniquePhones, now);
    const contactIdByPhone = getContactIdsByPhone(db, uniquePhones);
    recordPhoneContributions(db, options.groups, newlyInsertedPhones, now);

    const cgsRows: (string | number)[][] = [];
    for (const row of provRows) {
      const contactId = contactIdByPhone.get(row.phone);
      const groupId = groupIdByJid.get(row.jid);
      if (contactId !== undefined && groupId !== undefined) {
        cgsRows.push([contactId, groupId]);
      }
    }
    cgsRows.sort(
      (a, b) =>
        (a[0] as number) - (b[0] as number) ||
        (a[1] as number) - (b[1] as number),
    );
    insertRowsBatched(
      db,
      "contact_group_sources",
      "contact_id, group_id",
      filterMissingCgsRows(cgsRows, loadExistingCgsByGroup(db, sourceId)),
      true,
    );
  })();

  return { sourceId };
}

export interface BatchRoomScanItem {
  roomId: string;
  targetListName: string;
  activeJidRowIds: number[];
}

export interface BatchRoomScanProvenanceItem {
  jidRowId: number;
  jid: string;
  subject: string;
  communityName: string | null;
  phones: string[];
  participantCount?: number | null;
  /** Normalized phone -> earliest join timestamp (ms) in this group. */
  phoneFirstSeenMs?: Map<string, number> | Record<string, number>;
}

export interface BatchRoomScanResult {
  addedCount: number;
  totalCount: number;
}

export function syncRoomsBatchToStore(options: {
  scanType: "primary" | "oneoff";
  sourceLabel: string;
  ownerPhone?: string | null;
  ownerLid?: string | null;
  rooms: BatchRoomScanItem[];
  provenanceGroups: BatchRoomScanProvenanceItem[];
}): Map<string, BatchRoomScanResult> {
  const db = getWapeDb();
  const now = Date.now();
  const results = new Map<string, BatchRoomScanResult>();

  db.transaction(() => {
    // 1. Collect (jidRowId, phone) rows and the deduplicated phone set in
    // JS; all joins below stage integer-id rows in JS and write them with
    // batched multi-row inserts, instead of materializing temp tables and
    // re-joining them on phone strings in SQL.
    const contactRows: { jidRowId: number; phone: string }[] = [];
    const uniquePhones = new Set<string>();
    for (const g of options.provenanceGroups) {
      for (const rawPhone of g.phones) {
        const normalized = normalizeNigerianPhoneNumber(rawPhone);
        if (normalized) {
          contactRows.push({ jidRowId: g.jidRowId, phone: normalized });
          uniquePhones.add(normalized);
        }
      }
    }

    // 2. Insert all newly discovered Nigerian contacts directly from the
    // deduplicated set, then resolve phone -> contact_id once in JS.
    const newlyInsertedPhones = insertMissingContacts(db, uniquePhones, now);
    const contactIdByPhone = getContactIdsByPhone(db, uniquePhones);
    recordPhoneContributions(
      db,
      options.provenanceGroups,
      newlyInsertedPhones,
      now,
    );

    // 3. Resolve or insert source
    const ownerPhone = storedOwnerPhone(options.ownerPhone);
    const ownerLid = normalizeStoredOwnerLid(options.ownerLid);
    let sourceId: number;
    const existingSource = db
      .query("SELECT id FROM sources WHERE type = ? AND label = ?")
      .get(options.scanType, options.sourceLabel) as { id: number } | null;

    if (existingSource) {
      sourceId = existingSource.id;
      db.run(
        "UPDATE sources SET scanned_at = ?, owner_phone = COALESCE(?, owner_phone), owner_lid = COALESCE(?, owner_lid) WHERE id = ?",
        [now, ownerPhone, ownerLid, sourceId],
      );
    } else {
      db.run(
        "INSERT INTO sources (type, label, owner_phone, owner_lid, scanned_at) VALUES (?, ?, ?, ?, ?)",
        [options.scanType, options.sourceLabel, ownerPhone, ownerLid, now],
      );
      sourceId = (
        db.query("SELECT last_insert_rowid() as id").get() as { id: number }
      ).id;
    }

    // 4. Upsert groups and map WhatsApp JID row IDs to SQLite group IDs in JS
    const insertGroupStmt = db.prepare(GROUP_UPSERT_SQL);
    const getGroupStmt = db.prepare(
      "SELECT id FROM groups WHERE source_id = ? AND jid = ?",
    );
    const groupIdByJidRowId = new Map<number, number>();

    for (const g of options.provenanceGroups) {
      const participantCount = sanitizeParticipantCount(g.participantCount);
      insertGroupStmt.run(
        sourceId,
        g.jid,
        g.subject,
        g.communityName ?? null,
        participantCount,
        participantCount !== null ? now : null,
      );
      const gRow = getGroupStmt.get(sourceId, g.jid) as { id: number };
      groupIdByJidRowId.set(g.jidRowId, gRow.id);
    }

    // 5. Connect contacts to group provenance. Rows are sorted by the
    // (contact_id, group_id) primary key so inserts land sequentially
    // instead of at random B-tree positions.
    const cgsRows: (string | number)[][] = [];
    for (const row of contactRows) {
      const contactId = contactIdByPhone.get(row.phone);
      const groupId = groupIdByJidRowId.get(row.jidRowId);
      if (contactId !== undefined && groupId !== undefined) {
        cgsRows.push([contactId, groupId]);
      }
    }
    cgsRows.sort(
      (a, b) =>
        (a[0] as number) - (b[0] as number) ||
        (a[1] as number) - (b[1] as number),
    );
    insertRowsBatched(
      db,
      "contact_group_sources",
      "contact_id, group_id",
      filterMissingCgsRows(cgsRows, loadExistingCgsByGroup(db, sourceId)),
      true,
    );

    // 6. Connect room active group contacts to lists (deduplicated per
    // room in JS from the same staged rows)
    for (const roomItem of options.rooms) {
      const list = getOrCreateList(roomItem.targetListName);
      const beforeRow = db
        .query("SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?")
        .get(list.id) as { cnt: number };

      const roomJidSet = new Set(roomItem.activeJidRowIds);
      const roomContactIds = new Set<number>();
      for (const row of contactRows) {
        if (!roomJidSet.has(row.jidRowId)) continue;
        const contactId = contactIdByPhone.get(row.phone);
        if (contactId !== undefined) {
          roomContactIds.add(contactId);
        }
      }
      const sortedContactIds = Array.from(roomContactIds).sort((a, b) => a - b);
      const existingListIds = loadListContactIdSet(db, list.id);
      const missingContactIds = sortedContactIds.filter(
        (id) => !existingListIds.has(id),
      );
      insertRowsBatched(
        db,
        "list_contacts",
        "list_id, contact_id",
        missingContactIds.map((contactId) => [list.id, contactId]),
        true,
      );

      db.run("UPDATE lists SET updated_at = ? WHERE id = ?", [now, list.id]);

      const afterRow = db
        .query("SELECT COUNT(*) as cnt FROM list_contacts WHERE list_id = ?")
        .get(list.id) as { cnt: number };

      results.set(roomItem.roomId, {
        addedCount: Math.max(0, afterRow.cnt - beforeRow.cnt),
        totalCount: afterRow.cnt,
      });
    }
  })();

  return results;
}

export interface OneoffSearchResultItem {
  jid: string;
  subject: string;
  communityName: string | null;
  labels: string[];
  ownerPhone: string | null;
  scannedAt: number;
  memberCount: number;
}

/**
 * Normalizes text for group name matching: Unicode-aware lowercase with
 * whitespace collapsed, so queries match regardless of the case the user
 * typed or extra spaces between words. SQLite LIKE with COLLATE NOCASE only
 * folds ASCII case, so name searches filter with this in JavaScript instead
 * of in SQL.
 */
export function normalizeGroupSearchText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Token matching for group names: every word in the typed query must appear
 * somewhere in the combined name texts, in any order and not necessarily
 * next to each other. A single word therefore behaves as a plain substring
 * search, while remembering the first and last words of a long name is
 * enough to surface it. Expects an already-normalized query.
 */
export function matchesGroupSearchTokens(
  texts: (string | null | undefined)[],
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const combined = texts
    .filter((t): t is string => Boolean(t))
    .map((t) => normalizeGroupSearchText(t))
    .join(" ");
  return normalizedQuery
    .split(" ")
    .filter(Boolean)
    .every((token) => combined.includes(token));
}

export function searchOneoffGroups(
  query?: string,
  options?: { limit?: number; rank?: boolean },
): OneoffSearchResultItem[] {
  const db = getWapeDb();
  const cleanQuery = normalizeGroupSearchText(query ?? "");

  // Light rows first (labels only). Member counts are then computed in one
  // grouped query restricted to the groups that survive the name filter,
  // instead of a correlated COUNT subquery over contact_group_sources for
  // every one-off group on every search.
  interface RawRow {
    jid: string;
    subject: string;
    communityName: string | null;
    rawLabels: string | null;
    ownerPhone: string | null;
    scannedAt: number;
  }

  const rows = db
    .query(
      `
    SELECT
      g.jid,
      g.subject,
      g.community_name as communityName,
      GROUP_CONCAT(DISTINCT s.label) as rawLabels,
      s.owner_phone as ownerPhone,
      MAX(s.scanned_at) as scannedAt
    FROM groups g
    JOIN sources s ON s.id = g.source_id
    WHERE s.type = 'oneoff'
    GROUP BY g.jid
  `,
    )
    .all() as RawRow[];

  const mapped: OneoffSearchResultItem[] = rows.map((r) => {
    const labels = r.rawLabels
      ? r.rawLabels
          .split(",")
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
      : [];
    return {
      jid: r.jid,
      subject: r.subject,
      communityName: r.communityName,
      labels,
      ownerPhone: r.ownerPhone,
      scannedAt: r.scannedAt,
      memberCount: 0,
    };
  });

  const filtered = cleanQuery
    ? mapped.filter((r) =>
        matchesGroupSearchTokens([r.subject, r.communityName], cleanQuery),
      )
    : mapped;

  if (filtered.length > 0) {
    const placeholders = filtered.map(() => "?").join(",");
    const countRows = db
      .query(
        `SELECT g.jid AS jid, COUNT(DISTINCT cgs.contact_id) AS cnt
         FROM groups g
         JOIN sources s ON s.id = g.source_id
         JOIN contact_group_sources cgs ON cgs.group_id = g.id
         WHERE s.type = 'oneoff' AND g.jid IN (${placeholders})
         GROUP BY g.jid`,
      )
      .all(...filtered.map((r) => r.jid)) as { jid: string; cnt: number }[];
    const countsByJid = new Map<string, number>();
    for (const row of countRows) {
      countsByJid.set(row.jid, Number(row.cnt));
    }
    for (const item of filtered) {
      item.memberCount = countsByJid.get(item.jid) ?? 0;
    }
  }

  // Binary (code-unit) subject order, matching the SQL ORDER BY this
  // replaces; localeCompare would order mixed-case subjects differently.
  const subjectAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  if (options?.rank) {
    filtered.sort(
      (a, b) =>
        b.memberCount - a.memberCount ||
        b.scannedAt - a.scannedAt ||
        subjectAsc(a.subject, b.subject),
    );
  } else {
    filtered.sort(
      (a, b) => b.scannedAt - a.scannedAt || subjectAsc(a.subject, b.subject),
    );
  }

  if (options?.limit && options.limit > 0) {
    return filtered.slice(0, options.limit);
  }
  return filtered;
}

export interface GroupHistorySource {
  type: string;
  label: string;
  ownerPhone: string | null;
  scannedAt: number;
  participantCount?: number | null;
  participantCountAt?: number | null;
  recordedContactCount?: number;
}

export interface GroupHistoryItem {
  jid: string;
  subject: string;
  communityName: string | null;
  lastScannedAt: number;
  ownLastScannedAt: number | null;
  otherLastScannedAt: number | null;
  participantCount: number | null;
  participantCountAt: number | null;
  recordedContactCount: number;
  sources: GroupHistorySource[];
  hasOwnHistory: boolean;
  hasOneoffHistory: boolean;
}

/**
 * Searches every recorded scan (primary and one-off) for groups whose subject
 * or parent community contains the query, aggregated by WhatsApp JID. Each
 * source keeps its own participant count and scan date, so one-off
 * collections are reported individually rather than only through the latest
 * count overall. The top-level participant count is the total member count
 * recorded at scan time, when a scan recorded one; older scans only have the
 * distinct Nigerian contacts extracted from the group, which is reported
 * separately.
 */
export function searchGroupHistory(query: string): GroupHistoryItem[] {
  const db = getWapeDb();
  const cleanQuery = normalizeGroupSearchText(query);
  if (!cleanQuery) return [];

  interface RawHistoryRow {
    group_id: number;
    jid: string;
    subject: string;
    community_name: string | null;
    participant_count: number | null;
    participant_count_at: number | null;
    source_type: string;
    source_label: string;
    owner_phone: string | null;
    scanned_at: number;
  }

  const rows = db
    .query(
      `SELECT
         g.id AS group_id,
         g.jid,
         g.subject,
         g.community_name,
         g.participant_count,
         g.participant_count_at,
         s.type AS source_type,
         s.label AS source_label,
         s.owner_phone,
         s.scanned_at
       FROM groups g
       JOIN sources s ON s.id = g.source_id
       ORDER BY s.scanned_at ASC, g.subject ASC`,
    )
    .all() as RawHistoryRow[];

  const matchingRows = rows.filter((row) =>
    matchesGroupSearchTokens([row.subject, row.community_name], cleanQuery),
  );

  if (matchingRows.length === 0) return [];

  const byJid = new Map<
    string,
    GroupHistoryItem & { sourceKeys: Set<string> }
  >();

  for (const row of matchingRows) {
    const key = row.jid.toLowerCase();
    let item = byJid.get(key);
    if (!item) {
      item = {
        jid: row.jid,
        subject: row.subject,
        communityName: row.community_name,
        lastScannedAt: row.scanned_at,
        ownLastScannedAt: null,
        otherLastScannedAt: null,
        participantCount: null,
        participantCountAt: null,
        recordedContactCount: 0,
        sources: [],
        hasOwnHistory: false,
        hasOneoffHistory: false,
        sourceKeys: new Set<string>(),
      };
      byJid.set(key, item);
    }

    item.jid = row.jid;
    item.subject = row.subject;
    if (row.community_name) item.communityName = row.community_name;
    item.lastScannedAt = Math.max(item.lastScannedAt, row.scanned_at);

    if (row.source_type === "oneoff") {
      item.hasOneoffHistory = true;
      item.otherLastScannedAt = Math.max(
        item.otherLastScannedAt ?? 0,
        row.scanned_at,
      );
    } else {
      item.hasOwnHistory = true;
      item.ownLastScannedAt = Math.max(
        item.ownLastScannedAt ?? 0,
        row.scanned_at,
      );
    }

    if (row.participant_count !== null && row.participant_count !== undefined) {
      const countedAt = row.participant_count_at ?? row.scanned_at;
      if (
        item.participantCountAt === null ||
        countedAt > item.participantCountAt
      ) {
        item.participantCount = Number(row.participant_count);
        item.participantCountAt = countedAt;
      }
    }

    const sourceKey = `${row.source_type}\0${row.source_label}`;
    const rowParticipantCount =
      row.participant_count !== null && row.participant_count !== undefined
        ? Number(row.participant_count)
        : null;
    const rowParticipantCountAt =
      rowParticipantCount !== null
        ? (row.participant_count_at ?? row.scanned_at)
        : null;
    if (!item.sourceKeys.has(sourceKey)) {
      item.sourceKeys.add(sourceKey);
      item.sources.push({
        type: row.source_type,
        label: row.source_label,
        ownerPhone: row.owner_phone,
        scannedAt: row.scanned_at,
        participantCount: rowParticipantCount,
        participantCountAt: rowParticipantCountAt,
        recordedContactCount: 0,
      });
    } else {
      const existing = item.sources.find(
        (s) => s.type === row.source_type && s.label === row.source_label,
      );
      if (existing) {
        existing.scannedAt = Math.max(existing.scannedAt, row.scanned_at);
        if (row.owner_phone) existing.ownerPhone = row.owner_phone;
        if (
          rowParticipantCount !== null &&
          (existing.participantCountAt === null ||
            existing.participantCountAt === undefined ||
            (rowParticipantCountAt ?? 0) >= existing.participantCountAt)
        ) {
          existing.participantCount = rowParticipantCount;
          existing.participantCountAt = rowParticipantCountAt;
        }
      }
    }
  }

  // Contact counts are aggregated by group_id using the
  // contact_group_sources(group_id) index. The previous queries filtered
  // contact_group_sources on LOWER(groups.jid), which cannot use an index
  // and forced a full scan of that (large) table per lookup. Group rows are
  // first expanded to every row sharing a matched JID (a group scanned
  // under a different subject in another source still counts), which is a
  // cheap scan of the small groups table.
  const jidKeys = Array.from(byJid.keys());
  const groupIdRows = db
    .query(
      `SELECT id FROM groups WHERE LOWER(jid) IN (${jidKeys.map(() => "?").join(",")})`,
    )
    .all(...jidKeys) as { id: number }[];
  const groupIds = groupIdRows.map((r) => r.id);
  const placeholders = groupIds.map(() => "?").join(",");
  const contactRows = db
    .query(
      `SELECT LOWER(g.jid) AS jid, COUNT(DISTINCT cgs.contact_id) AS cnt
       FROM contact_group_sources cgs
       JOIN groups g ON g.id = cgs.group_id
       WHERE cgs.group_id IN (${placeholders})
       GROUP BY LOWER(g.jid)`,
    )
    .all(...groupIds) as { jid: string; cnt: number }[];
  for (const row of contactRows) {
    const item = byJid.get(row.jid.toLowerCase());
    if (item) item.recordedContactCount = Number(row.cnt);
  }

  const sourceContactRows = db
    .query(
      `SELECT LOWER(g.jid) AS jid, s.type AS source_type, s.label AS source_label, COUNT(DISTINCT cgs.contact_id) AS cnt
       FROM contact_group_sources cgs
       JOIN groups g ON g.id = cgs.group_id
       JOIN sources s ON s.id = g.source_id
       WHERE cgs.group_id IN (${placeholders})
       GROUP BY LOWER(g.jid), s.type, s.label`,
    )
    .all(...groupIds) as {
    jid: string;
    source_type: string;
    source_label: string;
    cnt: number;
  }[];
  for (const row of sourceContactRows) {
    const item = byJid.get(row.jid.toLowerCase());
    const source = item?.sources.find(
      (s) => s.type === row.source_type && s.label === row.source_label,
    );
    if (source) source.recordedContactCount = Number(row.cnt);
  }

  return Array.from(byJid.values())
    .map(({ sourceKeys: _sourceKeys, ...item }) => item)
    .sort(
      (a, b) =>
        b.lastScannedAt - a.lastScannedAt ||
        a.subject.localeCompare(b.subject, undefined, {
          sensitivity: "base",
        }),
    );
}

export function getContactProvenance(phone: string): ContactProvenance | null {
  const normalized = normalizeNigerianPhoneNumber(phone);
  if (!normalized) return null;

  const db = getWapeDb();
  const contactRow = db
    .query(`SELECT id, phone FROM contacts WHERE phone = ?`)
    .get(normalized) as { id: number; phone: string } | null;

  if (!contactRow) {
    return {
      phone: normalized,
      groups: [],
      sources: [],
      rooms: [],
      lists: [],
      totalGroupsCount: 0,
    };
  }

  // 1. Fetch group & source associations
  interface GroupSourceRow {
    source_id: number;
    source_type: string;
    source_label: string;
    owner_phone: string | null;
    scanned_at: number;
    group_jid: string;
    group_subject: string;
    community_name: string | null;
  }

  const rows = db
    .query(
      `SELECT 
         s.id as source_id,
         s.type as source_type,
         s.label as source_label,
         s.owner_phone,
         s.scanned_at,
         g.jid as group_jid,
         g.subject as group_subject,
         g.community_name
       FROM contact_group_sources cgs
       JOIN groups g ON g.id = cgs.group_id
       JOIN sources s ON s.id = g.source_id
       WHERE cgs.contact_id = ?
       ORDER BY s.scanned_at DESC, g.subject ASC`,
    )
    .all(contactRow.id) as GroupSourceRow[];

  const groupsMap = new Map<string, ContactProvenanceGroup>();
  const sourcesMap = new Map<number, ContactProvenanceSource>();

  for (const r of rows) {
    // Unique group mapping by JID
    let g = groupsMap.get(r.group_jid);
    if (!g) {
      g = {
        jid: r.group_jid,
        subject: r.group_subject,
        communityName: r.community_name,
        sources: [],
      };
      groupsMap.set(r.group_jid, g);
    }
    if (
      !g.sources.some(
        (s) =>
          s.sourceType === r.source_type && s.sourceLabel === r.source_label,
      )
    ) {
      g.sources.push({
        sourceType: r.source_type,
        sourceLabel: r.source_label,
        ownerPhone: r.owner_phone,
        scannedAt: r.scanned_at,
      });
    }

    // Sources mapping (backward compatibility)
    let source = sourcesMap.get(r.source_id);
    if (!source) {
      source = {
        sourceType: r.source_type,
        sourceLabel: r.source_label,
        ownerPhone: r.owner_phone,
        scannedAt: r.scanned_at,
        groups: [],
      };
      sourcesMap.set(r.source_id, source);
    }
    if (!source.groups.some((grp) => grp.jid === r.group_jid)) {
      source.groups.push({
        jid: r.group_jid,
        subject: r.group_subject,
        communityName: r.community_name,
      });
    }
  }

  const uniqueGroups = Array.from(groupsMap.values());

  // Match rooms for each group using stable group IDs.
  const allRooms = getRooms();
  const roomIdsByGroupKey = new Map<string, Set<string>>();
  for (const room of allRooms) {
    for (const rawId of room.groupIds ?? room.groupJidRowIds ?? []) {
      for (const key of roomGroupIdKeys(rawId)) {
        let roomIds = roomIdsByGroupKey.get(key);
        if (!roomIds) {
          roomIds = new Set<string>();
          roomIdsByGroupKey.set(key, roomIds);
        }
        roomIds.add(room.id);
      }
    }
  }

  for (const group of uniqueGroups) {
    const matches = roomIdsByGroupKey.get(group.jid.toLowerCase());
    group.rooms = matches
      ? Array.from(matches).sort((a, b) => a.localeCompare(b))
      : [];
  }

  // 2. Fetch rooms (list membership and verified group-room links)
  interface RoomRow {
    id: string;
  }
  const roomRows = db
    .query(
      `SELECT DISTINCT r.id
       FROM rooms r
       WHERE r.target_list IN (
         SELECT l.name FROM list_contacts lc
         JOIN lists l ON l.id = lc.list_id
         WHERE lc.contact_id = ?
       )
       ORDER BY r.id ASC`,
    )
    .all(contactRow.id) as RoomRow[];

  const roomsSet = new Set<string>(roomRows.map((r) => r.id));
  for (const group of uniqueGroups) {
    for (const r of group.rooms ?? []) {
      roomsSet.add(r);
    }
  }

  const rooms = Array.from(roomsSet).sort((a, b) => a.localeCompare(b));

  // 3. Fetch list memberships
  const listRows = db
    .query(
      `SELECT l.name
       FROM list_contacts lc
       JOIN lists l ON l.id = lc.list_id
       WHERE lc.contact_id = ?
       ORDER BY l.is_global DESC, l.name ASC`,
    )
    .all(contactRow.id) as { name: string }[];

  return {
    phone: normalized,
    groups: uniqueGroups,
    sources: Array.from(sourcesMap.values()),
    rooms,
    lists: listRows.map((l) => l.name),
    totalGroupsCount: uniqueGroups.length,
  };
}

/**
 * Room Store API
 */
interface RoomTableRow {
  id: string;
  target_list: string | null;
  created_at: number;
  updated_at: number;
}

interface RoomGroupTableRow {
  room_id: string;
  group_id: string;
  group_name: string;
  sort_order: number;
}

// getRooms is called repeatedly within a single command (provenance lookups,
// link formatting, room resolution), so the raw room rows are cached for the
// process and rebuilt into Room objects per call. Every room mutation in
// this module invalidates the cache, so callers never see stale rooms.
let cachedRoomsRows: {
  roomRows: RoomTableRow[];
  groupRows: RoomGroupTableRow[];
} | null = null;
let cachedRoomsDbPath: string | null = null;

export function invalidateRoomsCache(): void {
  cachedRoomsRows = null;
  cachedRoomsDbPath = null;
}

export function getRooms(): Room[] {
  const dbPath = getWapeDbFile();
  if (!cachedRoomsRows || cachedRoomsDbPath !== dbPath) {
    const db = getWapeDb();
    const roomRows = db
      .query(
        `SELECT id, target_list, created_at, updated_at FROM rooms ORDER BY id ASC`,
      )
      .all() as RoomTableRow[];

    const groupRows = db
      .query(
        `SELECT room_id, group_id, group_name, sort_order FROM room_groups ORDER BY sort_order ASC`,
      )
      .all() as RoomGroupTableRow[];

    cachedRoomsRows = { roomRows, groupRows };
    cachedRoomsDbPath = dbPath;
  }
  const { roomRows, groupRows } = cachedRoomsRows;

  const groupsByRoom = new Map<
    string,
    { ids: (string | number)[]; names: string[] }
  >();
  for (const g of groupRows) {
    let list = groupsByRoom.get(g.room_id);
    if (!list) {
      list = { ids: [], names: [] };
      groupsByRoom.set(g.room_id, list);
    }
    const numId = Number(g.group_id);
    list.ids.push(
      isNaN(numId) ? g.group_id : g.group_id.includes("@") ? g.group_id : numId,
    );
    list.names.push(g.group_name);
  }

  return roomRows.map((r) => {
    const gData = groupsByRoom.get(r.id) ?? { ids: [], names: [] };
    return {
      id: r.id,
      groupIds: gData.ids,
      groupJidRowIds: gData.ids,
      groupNames: gData.names,
      targetList: r.target_list,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

export function getRoomById(id: string): Room | null {
  const rooms = getRooms();
  return (
    rooms.find((r) => r.id.toLowerCase() === id.toLowerCase().trim()) ?? null
  );
}

function roomGroupIdKeys(rawId: string | number): string[] {
  const idString = String(rawId).toLowerCase();
  if (idString.includes("@")) {
    return [idString];
  }
  return [idString, `${idString}@g.us`, `${idString}@s.whatsapp.net`];
}

// Per-room lookup keys are built once instead of re-derived for every group
// checked against the room. The cache validates against a fingerprint of
// the room's full id list, so any in-place edit to the ids rebuilds the set.
const roomKeySetCache = new WeakMap<
  Room,
  { fingerprint: string; keys: Set<string> }
>();

function roomKeySet(room: Room): Set<string> {
  const ids = room.groupIds ?? room.groupJidRowIds ?? [];
  const fingerprint = ids.join("\u0001");
  const cached = roomKeySetCache.get(room);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.keys;
  }
  const keys = new Set<string>();
  for (const rawId of ids) {
    for (const key of roomGroupIdKeys(rawId)) {
      keys.add(key);
    }
  }
  roomKeySetCache.set(room, { fingerprint, keys });
  return keys;
}

export function isGroupInRoom(group: { jid: string }, room: Room) {
  return roomKeySet(room).has(group.jid.toLowerCase());
}

export function saveRoom(room: Room): void {
  const db = getWapeDb();
  const roomId = room.id.trim().toLowerCase();
  const now = Date.now();
  const ids = room.groupIds ?? room.groupJidRowIds ?? [];
  const names = room.groupNames ?? [];

  db.transaction(() => {
    db.run(
      `INSERT INTO rooms (id, name, target_list, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = NULL, target_list = excluded.target_list, updated_at = excluded.updated_at`,
      [
        roomId,
        null,
        room.targetList ? normalizeListName(room.targetList) : roomId,
        room.createdAt ?? now,
        now,
      ],
    );

    db.run(`DELETE FROM room_groups WHERE room_id = ?`, [roomId]);
    for (let i = 0; i < ids.length; i++) {
      const gId = ids[i];
      if (gId === undefined) continue;
      const gName = names[i] || String(gId);
      db.run(
        `INSERT INTO room_groups (room_id, group_id, group_name, sort_order) VALUES (?, ?, ?, ?)`,
        [roomId, String(gId), gName, i],
      );
    }
  })();
  invalidateRoomsCache();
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

export function clearRoomGroups(roomId: string): {
  success: boolean;
  clearedGroupsCount: number;
} {
  const db = getWapeDb();
  const cleanId = roomId.trim().toLowerCase();
  const roomRow = db
    .query(`SELECT id FROM rooms WHERE id = ?`)
    .get(cleanId) as { id: string } | null;

  if (!roomRow) {
    return { success: false, clearedGroupsCount: 0 };
  }

  const countRow = db
    .query(`SELECT COUNT(*) as cnt FROM room_groups WHERE room_id = ?`)
    .get(cleanId) as { cnt: number };
  const clearedGroupsCount = countRow ? countRow.cnt : 0;

  const now = Date.now();
  db.transaction(() => {
    db.run(`DELETE FROM room_groups WHERE room_id = ?`, [cleanId]);
    db.run(`UPDATE rooms SET updated_at = ? WHERE id = ?`, [now, cleanId]);
  })();
  invalidateRoomsCache();

  return { success: true, clearedGroupsCount };
}

export function deleteRoom(id: string): boolean {
  const db = getWapeDb();
  const roomId = id.trim().toLowerCase();
  const res = db.run(`DELETE FROM rooms WHERE id = ?`, [roomId]);
  if (res.changes > 0) {
    invalidateRoomsCache();
  }
  return res.changes > 0;
}

export function renameRoomId(
  oldId: string,
  newId: string,
): { success: boolean; error?: string; listRenamed?: boolean } {
  const cleanOldId = oldId.trim().toLowerCase();
  const cleanNewId = newId.trim().toLowerCase();

  if (!cleanNewId) {
    return { success: false, error: "New room ID cannot be empty." };
  }
  if (cleanOldId === cleanNewId) {
    return {
      success: false,
      error: "New room ID must be different from current ID.",
    };
  }

  const db = getWapeDb();
  const existingNew = db
    .query(`SELECT id FROM rooms WHERE id = ?`)
    .get(cleanNewId);
  if (existingNew) {
    return {
      success: false,
      error: `A room with ID '${cleanNewId}' already exists.`,
    };
  }

  const room = getRoomById(cleanOldId);
  if (!room) {
    return { success: false, error: `Room '${cleanOldId}' not found.` };
  }

  // Rename physical list file if old list file exists on disk
  const oldListPath = resolveListFilePath(`${cleanOldId}.txt`);
  const newListPath = resolveListFilePath(`${cleanNewId}.txt`);
  let listRenamed = false;

  if (existsSync(oldListPath)) {
    try {
      renameSync(oldListPath, newListPath);
      listRenamed = true;
    } catch {
      // Ignore rename failure
    }
  }

  db.transaction(() => {
    // 1. Insert new room
    db.run(
      `INSERT INTO rooms (id, name, target_list, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      [cleanNewId, null, cleanNewId, room.createdAt, Date.now()],
    );

    // 2. Re-point room_groups
    db.run(`UPDATE room_groups SET room_id = ? WHERE room_id = ?`, [
      cleanNewId,
      cleanOldId,
    ]);

    // 3. Carry the room's rank ignores over to the new id before the old
    // room row is deleted and the cascade would drop them.
    db.run(`UPDATE room_rank_group_ignores SET room_id = ? WHERE room_id = ?`, [
      cleanNewId,
      cleanOldId,
    ]);

    // 4. Delete old room
    db.run(`DELETE FROM rooms WHERE id = ?`, [cleanOldId]);

    // 5. Check if a list with oldId name exists in DB
    const oldList = db
      .query(`SELECT id FROM lists WHERE name = ?`)
      .get(cleanOldId) as { id: number } | null;
    if (oldList) {
      db.run(`UPDATE lists SET name = ? WHERE id = ?`, [
        cleanNewId,
        oldList.id,
      ]);
      listRenamed = true;
    }
  })();

  invalidateRoomsCache();
  return { success: true, listRenamed };
}

/**
 * Links API
 */
export function getSavedLinks(
  filterOpts?: ExportFilterOptions & { room?: string; group?: string },
): string[] {
  const db = getWapeDb();
  let sql = `SELECT url, saved_at FROM saved_links`;
  const params: (number | string)[] = [];

  if (filterOpts) {
    const { startTime, endTime } = parseDateRange(filterOpts);
    const conditions: string[] = [];
    if (startTime !== undefined) {
      conditions.push(`saved_at >= ?`);
      params.push(startTime);
    }
    if (endTime !== undefined) {
      conditions.push(`saved_at <= ?`);
      params.push(endTime);
    }
    if (filterOpts.room) {
      const room = getRooms().find((r) => r.id === filterOpts.room);
      if (!room) {
        throw new Error(`Room '${filterOpts.room}' not found.`);
      }
      const groupIds = room.groupIds ?? [];
      if (groupIds.length === 0) {
        return [];
      }
      const placeholders = groupIds.map(() => "?").join(", ");
      conditions.push(`group_jid IN (${placeholders})`);
      for (const g of groupIds) {
        params.push(String(g));
      }
    }
    if (filterOpts.group) {
      conditions.push(`LOWER(group_name) LIKE LOWER(?)`);
      params.push(`%${filterOpts.group}%`);
    }
    if (conditions.length > 0) {
      sql += ` WHERE ` + conditions.join(" AND ");
    }
  }

  const lastLimit = filterOpts?.last
    ? typeof filterOpts.last === "string"
      ? parseInt(filterOpts.last, 10)
      : filterOpts.last
    : undefined;

  if (lastLimit !== undefined && lastLimit > 0) {
    sql += ` ORDER BY saved_at DESC, url ASC LIMIT ?`;
    params.push(lastLimit);
    const rows = db.query(sql).all(...params) as {
      url: string;
      saved_at: number;
    }[];
    return rows.map((r) => r.url).sort((a, b) => a.localeCompare(b));
  } else {
    sql += ` ORDER BY url ASC`;
    const rows = db.query(sql).all(...params) as {
      url: string;
      saved_at: number;
    }[];
    return rows.map((r) => r.url);
  }
}

export interface SaveLinkSourceInput {
  groupJid?: string | null;
  firstSeenAtMs?: number | null;
}

export function saveLinks(
  newLinks: (
    | string
    | {
        url: string;
        groupJid?: string | null;
        groupName?: string | null;
        firstSeenAtMs?: number | null;
        sources?: SaveLinkSourceInput[];
      }
  )[],
): {
  addedCount: number;
  totalCount: number;
} {
  const db = getWapeDb();
  const now = Date.now();
  let addedCount = 0;

  db.transaction(() => {
    const linkContribStmt = db.prepare(
      `INSERT OR IGNORE INTO group_contributions (group_jid, item_kind, item_key, produced_at) VALUES (?, 'link', ?, ?)`,
    );

    for (const entry of newLinks) {
      const rawUrl = typeof entry === "string" ? entry : entry.url;
      const trimmed = rawUrl.trim();
      if (!trimmed) continue;

      const groupJid = typeof entry === "string" ? undefined : entry.groupJid;
      const groupName = typeof entry === "string" ? undefined : entry.groupName;
      const entryFirstSeen =
        typeof entry === "string" ? undefined : entry.firstSeenAtMs;
      const sources =
        typeof entry === "string"
          ? []
          : entry.sources && entry.sources.length > 0
            ? entry.sources
            : groupJid
              ? [{ groupJid, firstSeenAtMs: entryFirstSeen }]
              : [];

      const existing = db
        .query(
          `SELECT url, group_jid, group_name FROM saved_links WHERE url = ?`,
        )
        .get(trimmed) as {
        url: string;
        group_jid: string | null;
        group_name: string | null;
      } | null;
      if (!existing) {
        db.run(
          `INSERT INTO saved_links (url, saved_at, group_jid, group_name) VALUES (?, ?, ?, ?)`,
          [trimmed, now, groupJid ?? null, groupName ?? null],
        );
        for (const src of sources) {
          if (!src.groupJid) continue;
          const producedAt =
            src.firstSeenAtMs !== undefined &&
            src.firstSeenAtMs !== null &&
            Number.isFinite(src.firstSeenAtMs)
              ? src.firstSeenAtMs
              : now;
          linkContribStmt.run(src.groupJid, trimmed, producedAt);
        }
        addedCount++;
      } else if (
        (existing.group_jid === null && groupJid) ||
        (existing.group_name === null && groupName)
      ) {
        db.run(
          `UPDATE saved_links SET group_jid = COALESCE(group_jid, ?), group_name = COALESCE(group_name, ?) WHERE url = ?`,
          [groupJid ?? null, groupName ?? null, trimmed],
        );
      }
    }
  })();

  const allLinks = getSavedLinks();
  return {
    addedCount,
    totalCount: allLinks.length,
  };
}

export interface GroupNoveltyCounts {
  novelPhones: number;
  novelLinks: number;
  /**
   * The phone keys behind novelPhones. Callers that must remove a roster
   * burst from the novelty credit need the keys, not just the count.
   */
  novelPhoneKeys?: Set<string>;
}

export function isGroupContributionsBackfilled(): boolean {
  const db = getWapeDb();
  const row = db
    .query(`SELECT 1 as ok FROM group_contributions_backfill WHERE id = 1`)
    .get() as { ok: number } | null;
  return row !== null;
}

export function getGroupNoveltyCounts(
  groupJids: string[],
  cutoffMs: number,
  nowMs: number,
): Map<string, GroupNoveltyCounts> {
  const result = new Map<string, GroupNoveltyCounts>();
  if (groupJids.length === 0) return result;
  for (const jid of groupJids) {
    result.set(jid, {
      novelPhones: 0,
      novelLinks: 0,
      novelPhoneKeys: new Set(),
    });
  }

  const db = getWapeDb();
  const chunkSize = 450;
  for (let i = 0; i < groupJids.length; i += chunkSize) {
    const chunk = groupJids.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db
      .query(
        `SELECT group_jid as groupJid, item_kind as itemKind, item_key as itemKey
         FROM group_contributions
         WHERE group_jid IN (${placeholders})
           AND produced_at >= ?
           AND produced_at <= ?`,
      )
      .all(...chunk, cutoffMs, nowMs) as {
      groupJid: string;
      itemKind: string;
      itemKey: string;
    }[];
    for (const row of rows) {
      const entry = result.get(row.groupJid);
      if (!entry) continue;
      if (row.itemKind === "phone") {
        entry.novelPhones++;
        entry.novelPhoneKeys?.add(row.itemKey);
      } else if (row.itemKind === "link") {
        entry.novelLinks++;
      }
    }
  }
  return result;
}

/**
 * One-time backfill of `group_contributions` from a WhatsApp backup SQLite
 * handle when the ledger is still empty. Uses earliest per-group join/post
 * timestamps bounded by when Wape first saved each item globally.
 */
export function backfillGroupContributionsFromBackup(
  backupSqlite: ReturnType<typeof getWapeDb>,
): { phoneRows: number; linkRows: number } {
  const db = getWapeDb();
  const toMs = (ts: number) => (ts > 1_000_000_000_000 ? ts : ts * 1000);

  const contactCreatedAt = new Map<string, number>();
  for (const row of db
    .query(`SELECT phone, created_at FROM contacts`)
    .iterate() as Iterable<{ phone: string; created_at: number }>) {
    contactCreatedAt.set(row.phone, row.created_at);
  }

  const savedLinkAt = new Map<string, number>();
  for (const row of db
    .query(`SELECT url, saved_at FROM saved_links`)
    .iterate() as Iterable<{ url: string; saved_at: number }>) {
    savedLinkAt.set(row.url, row.saved_at);
  }

  const phoneStaged: (string | number)[][] = [];
  if (contactCreatedAt.size > 0) {
    type PartRow = {
      groupJid: string | null;
      phone: string | null;
      minAddTs: number | null;
    };
    let partRows: Iterable<PartRow>;
    try {
      partRows = backupSqlite
        .query(
          `SELECT
             COALESCE(gj.raw_string, gj.user || '@' || gj.server) as groupJid,
             COALESCE(
               CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
               CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
             ) as phone,
             MIN(gpu.add_timestamp) as minAddTs
           FROM group_participant_user gpu
           JOIN jid gj ON gpu.group_jid_row_id = gj._id
           LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
           LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
           LEFT JOIN jid pj ON jm.jid_row_id = pj._id
           WHERE gpu.add_timestamp IS NOT NULL
             AND gj.server = 'g.us'
           GROUP BY groupJid, phone`,
        )
        .iterate() as Iterable<PartRow>;
    } catch {
      try {
        partRows = backupSqlite
          .query(
            `SELECT
               COALESCE(gj.raw_string, gj.user || '@' || gj.server) as groupJid,
               CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone,
               MIN(gpu.add_timestamp) as minAddTs
             FROM group_participant_user gpu
             JOIN jid gj ON gpu.group_jid_row_id = gj._id
             LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
             WHERE gpu.add_timestamp IS NOT NULL
               AND gj.server = 'g.us'
             GROUP BY groupJid, phone`,
          )
          .iterate() as Iterable<PartRow>;
      } catch {
        partRows = [];
      }
    }

    const byPhone = new Map<
      string,
      { globalMinMs: number; groups: Map<string, number> }
    >();
    for (const row of partRows) {
      if (!row.groupJid || !row.phone || row.minAddTs === null) continue;
      if (!Number.isFinite(row.minAddTs)) continue;
      const normalized = normalizeNigerianPhoneNumber(row.phone);
      if (!normalized || !contactCreatedAt.has(normalized)) continue;
      const joinedAtMs = toMs(row.minAddTs);
      if (!Number.isFinite(joinedAtMs)) continue;

      let bucket = byPhone.get(normalized);
      if (!bucket) {
        bucket = { globalMinMs: joinedAtMs, groups: new Map() };
        byPhone.set(normalized, bucket);
      } else if (joinedAtMs < bucket.globalMinMs) {
        bucket.globalMinMs = joinedAtMs;
      }
      const prev = bucket.groups.get(row.groupJid);
      if (prev === undefined || joinedAtMs < prev) {
        bucket.groups.set(row.groupJid, joinedAtMs);
      }
    }

    for (const [phone, bucket] of byPhone) {
      const createdAt = contactCreatedAt.get(phone);
      if (createdAt === undefined) continue;
      const upperBound = Math.max(createdAt, bucket.globalMinMs);
      for (const [groupJid, joinedAtMs] of bucket.groups) {
        if (joinedAtMs <= upperBound) {
          phoneStaged.push([groupJid, "phone", phone, joinedAtMs]);
        }
      }
    }
    phoneStaged.sort(
      (a, b) =>
        String(a[0]).localeCompare(String(b[0])) ||
        String(a[2]).localeCompare(String(b[2])),
    );
  }

  const linkStaged: (string | number)[][] = [];
  if (savedLinkAt.size > 0) {
    type MsgRow = {
      groupJid: string | null;
      textData: string | null;
      timestamp: number | null;
    };
    let msgRows: Iterable<MsgRow>;
    try {
      msgRows = backupSqlite
        .query(
          `SELECT
             COALESCE(gj.raw_string, gj.user || '@' || gj.server) as groupJid,
             m.text_data as textData,
             m.timestamp as timestamp
           FROM message m
           JOIN chat c ON m.chat_row_id = c._id
           JOIN jid gj ON c.jid_row_id = gj._id
           WHERE gj.server = 'g.us'
             AND m.text_data LIKE '%chat.whatsapp.com%'
             AND m.timestamp IS NOT NULL`,
        )
        .iterate() as Iterable<MsgRow>;
    } catch {
      msgRows = [];
    }

    const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;
    const byUrl = new Map<
      string,
      { globalMinMs: number; groups: Map<string, number> }
    >();
    for (const row of msgRows) {
      if (!row.groupJid || !row.textData || row.timestamp === null) continue;
      if (!Number.isFinite(row.timestamp)) continue;
      const postedAtMs = toMs(row.timestamp);
      if (!Number.isFinite(postedAtMs)) continue;

      linkRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = linkRegex.exec(row.textData)) !== null) {
        if (!match[1]) continue;
        const url = `https://chat.whatsapp.com/${match[1]}`;
        if (!savedLinkAt.has(url)) continue;

        let bucket = byUrl.get(url);
        if (!bucket) {
          bucket = { globalMinMs: postedAtMs, groups: new Map() };
          byUrl.set(url, bucket);
        } else if (postedAtMs < bucket.globalMinMs) {
          bucket.globalMinMs = postedAtMs;
        }
        const prev = bucket.groups.get(row.groupJid);
        if (prev === undefined || postedAtMs < prev) {
          bucket.groups.set(row.groupJid, postedAtMs);
        }
      }
    }

    for (const [url, bucket] of byUrl) {
      const savedAt = savedLinkAt.get(url);
      if (savedAt === undefined) continue;
      const upperBound = Math.max(savedAt, bucket.globalMinMs);
      for (const [groupJid, postedAtMs] of bucket.groups) {
        if (postedAtMs <= upperBound) {
          linkStaged.push([groupJid, "link", url, postedAtMs]);
        }
      }
    }
    linkStaged.sort(
      (a, b) =>
        String(a[0]).localeCompare(String(b[0])) ||
        String(a[2]).localeCompare(String(b[2])),
    );
  }

  db.transaction(() => {
    insertRowsBatched(
      db,
      "group_contributions",
      "group_jid, item_kind, item_key, produced_at",
      phoneStaged,
      true,
    );
    insertRowsBatched(
      db,
      "group_contributions",
      "group_jid, item_kind, item_key, produced_at",
      linkStaged,
      true,
    );
    db.query(
      `INSERT OR REPLACE INTO group_contributions_backfill (id, completed_at) VALUES (1, ?)`,
    ).run(Date.now());
  })();

  return { phoneRows: phoneStaged.length, linkRows: linkStaged.length };
}

/**
 * Ignored Groups API
 */
export function getIgnoredGroups(): IgnoredGroup[] {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT jid, subject, community_name, ignored_at FROM ignored_groups ORDER BY subject ASC`,
    )
    .all() as {
    jid: string;
    subject: string;
    community_name: string | null;
    ignored_at: number;
  }[];

  return rows.map((r) => ({
    jid: r.jid,
    subject: r.subject,
    communityName: r.community_name,
    ignoredAt: r.ignored_at,
  }));
}

export function getIgnoredJidSet(): Set<string> {
  const groups = getIgnoredGroups();
  return new Set(groups.map((g) => g.jid.toLowerCase()));
}

export function isGroupIgnored(jid: string): boolean {
  return getIgnoredJidSet().has(jid.toLowerCase().trim());
}

export function saveIgnoredGroups(groups: IgnoredGroup[]): void {
  const db = getWapeDb();
  const now = Date.now();
  db.transaction(() => {
    db.run(`DELETE FROM ignored_groups`);
    for (const g of groups) {
      db.run(
        `INSERT INTO ignored_groups (jid, subject, community_name, ignored_at) VALUES (?, ?, ?, ?)`,
        [g.jid, g.subject, g.communityName ?? null, g.ignoredAt || now],
      );
    }
  })();
}

export function addIgnoredGroups(
  newGroups: {
    jid: string;
    subject: string;
    communityName?: string | null;
  }[],
): { addedCount: number; totalCount: number } {
  const db = getWapeDb();
  const now = Date.now();
  let addedCount = 0;

  db.transaction(() => {
    for (const ng of newGroups) {
      const cleanJid = ng.jid.trim();
      if (cleanJid) {
        const existing = db
          .query(`SELECT jid FROM ignored_groups WHERE LOWER(jid) = ?`)
          .get(cleanJid.toLowerCase());
        if (!existing) {
          db.run(
            `INSERT INTO ignored_groups (jid, subject, community_name, ignored_at) VALUES (?, ?, ?, ?)`,
            [cleanJid, ng.subject.trim(), ng.communityName ?? null, now],
          );
          addedCount++;
        }
      }
    }
  })();

  const allGroups = getIgnoredGroups();
  return {
    addedCount,
    totalCount: allGroups.length,
  };
}

export function removeIgnoredGroups(jidsToRemove: string[]): {
  removedCount: number;
  totalCount: number;
} {
  const db = getWapeDb();
  let removedCount = 0;

  db.transaction(() => {
    for (const jid of jidsToRemove) {
      const res = db.run(`DELETE FROM ignored_groups WHERE LOWER(jid) = ?`, [
        jid.toLowerCase().trim(),
      ]);
      removedCount += res.changes;
    }
  })();

  const allGroups = getIgnoredGroups();
  return {
    removedCount,
    totalCount: allGroups.length,
  };
}

/**
 * Room Rank Ignores API
 *
 * Per-room ignores for the rank table and the phone locate picker, keyed by
 * WhatsApp JID so a group stays ignored even after it leaves and rejoins
 * the room.
 */
const normalizeRoomRankIgnoreJid = (jid: string): string =>
  jid.trim().toLowerCase();

export function getRoomRankIgnores(roomId: string): RoomRankIgnore[] {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT room_id, jid, label, ignored_at FROM room_rank_group_ignores WHERE room_id = ? ORDER BY label ASC`,
    )
    .all(normalizeRoomRankIgnoreJid(roomId)) as {
    room_id: string;
    jid: string;
    label: string;
    ignored_at: number;
  }[];

  return rows.map((row) => ({
    roomId: row.room_id,
    jid: row.jid,
    label: row.label,
    ignoredAt: row.ignored_at,
  }));
}

export interface RoomRankIgnoreUpdate {
  addedCount: number;
  removedCount: number;
  totalCount: number;
}

export function setRoomRankIgnores(options: {
  roomId: string;
  entries: { jid: string; label: string }[];
}): RoomRankIgnoreUpdate {
  const db = getWapeDb();
  const roomId = normalizeRoomRankIgnoreJid(options.roomId);
  const existing = new Map(
    getRoomRankIgnores(roomId).map((entry) => [entry.jid, entry]),
  );
  const next = new Map<string, { jid: string; label: string }>();
  for (const entry of options.entries) {
    const jid = normalizeRoomRankIgnoreJid(entry.jid);
    if (!jid) continue;
    next.set(jid, {
      jid,
      label: entry.label.trim() || entry.jid.trim() || jid,
    });
  }

  let addedCount = 0;
  let removedCount = 0;
  const now = Date.now();
  db.transaction(() => {
    for (const jid of existing.keys()) {
      if (next.has(jid)) continue;
      db.run(
        `DELETE FROM room_rank_group_ignores WHERE room_id = ? AND jid = ?`,
        [roomId, jid],
      );
      removedCount++;
    }
    for (const entry of next.values()) {
      const previous = existing.get(entry.jid);
      if (!previous) {
        db.run(
          `INSERT INTO room_rank_group_ignores (room_id, jid, label, ignored_at) VALUES (?, ?, ?, ?)`,
          [roomId, entry.jid, entry.label, now],
        );
        addedCount++;
      } else if (previous.label !== entry.label) {
        db.run(
          `UPDATE room_rank_group_ignores SET label = ? WHERE room_id = ? AND jid = ?`,
          [entry.label, roomId, entry.jid],
        );
      }
    }
  })();

  return { addedCount, removedCount, totalCount: next.size };
}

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
