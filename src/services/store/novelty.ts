import { normalizeNigerianPhoneNumber } from "../phone";
import { getWapeDb } from "./db";
import { insertRowsBatched } from "./batched-writes";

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
    insertRowsBatched({
      db,
      table: "group_contributions",
      columns: "group_jid, item_kind, item_key, produced_at",
      rows: phoneStaged,
      ignoreConflicts: true,
    });
    insertRowsBatched({
      db,
      table: "group_contributions",
      columns: "group_jid, item_kind, item_key, produced_at",
      rows: linkStaged,
      ignoreConflicts: true,
    });
    db.query(
      `INSERT OR REPLACE INTO group_contributions_backfill (id, completed_at) VALUES (1, ?)`,
    ).run(Date.now());
  })();

  return { phoneRows: phoneStaged.length, linkRows: linkStaged.length };
}
