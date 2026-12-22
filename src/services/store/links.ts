import { getRoomGroupIds } from "./room-group-keys";
import { parseDateRange, type ExportFilterOptions } from "../chat-exporter";
import { getWapeDb } from "./db";
import { getRooms } from "./rooms";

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
      const groupIds = getRoomGroupIds(room);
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
