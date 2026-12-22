import type { IgnoredGroup, RoomRankIgnore } from "./config";
import { getWapeDb } from "./db";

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
