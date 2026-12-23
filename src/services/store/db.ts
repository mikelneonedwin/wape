import { getRoomGroupIds } from "./room-group-keys";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { normalizeNigerianPhoneNumber } from "../phone";
import { getWapeDir } from "./config";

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
      group_type INTEGER,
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
      created_at INTEGER NOT NULL,
      rooms_updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS monitored_contact_rooms (
      phone TEXT NOT NULL REFERENCES monitored_contacts(phone) ON DELETE CASCADE,
      room_id TEXT NOT NULL,
      PRIMARY KEY (phone, room_id)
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
  if (!groupsColNames.has("group_type")) {
    db.run(`ALTER TABLE groups ADD COLUMN group_type INTEGER`);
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

  // Each monitor can be limited to several rooms. Older databases kept a
  // single room on the monitor row, so fold that value into the room table
  // once and clear the legacy columns. rooms_updated_at lets sync carry both
  // added and cleared rooms between devices.
  const monitoredContactCols = db
    .query(`PRAGMA table_info(monitored_contacts)`)
    .all() as { name: string }[];
  const monitoredContactColNames = new Set(
    monitoredContactCols.map((c) => c.name),
  );
  const hasLegacyRoomColumn = monitoredContactColNames.has("room_id");
  const hasLegacyRoomUpdatedColumn =
    monitoredContactColNames.has("room_updated_at");
  if (!monitoredContactColNames.has("rooms_updated_at")) {
    db.run(
      `ALTER TABLE monitored_contacts ADD COLUMN rooms_updated_at INTEGER`,
    );
  }
  if (hasLegacyRoomColumn) {
    db.transaction(() => {
      db.run(
        `INSERT OR IGNORE INTO monitored_contact_rooms (phone, room_id)
         SELECT phone, LOWER(TRIM(room_id)) FROM monitored_contacts
         WHERE room_id IS NOT NULL AND TRIM(room_id) <> ''`,
      );
      if (hasLegacyRoomUpdatedColumn) {
        db.run(
          `UPDATE monitored_contacts
           SET rooms_updated_at = MAX(COALESCE(rooms_updated_at, 0), COALESCE(room_updated_at, 0))
           WHERE room_updated_at IS NOT NULL`,
        );
      }
      db.run(`UPDATE monitored_contacts SET room_id = NULL`);
      if (hasLegacyRoomUpdatedColumn) {
        db.run(`UPDATE monitored_contacts SET room_updated_at = NULL`);
      }
    })();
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
          const ids: (string | number)[] = getRoomGroupIds(r);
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
