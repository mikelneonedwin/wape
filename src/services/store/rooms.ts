import { existsSync, renameSync } from "node:fs";
import type { Room } from "./config";
import { getWapeDb, getWapeDbFile, normalizeListName } from "./db";
import { roomGroupIdKeys, getRoomGroupIds } from "./room-group-keys";
import { resolveListFilePath } from "./lists";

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

/**
 * The list a room's contacts live in: its configured target list when it
 * has one, otherwise a list named after the room itself.
 */
export function getRoomTargetListName(room: Room): string {
  return room.targetList ? normalizeListName(room.targetList) : room.id;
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

// Per-room lookup keys are built once instead of re-derived for every group
// checked against the room. The cache validates against a fingerprint of
// the room's full id list, so any in-place edit to the ids rebuilds the set.
const roomKeySetCache = new WeakMap<
  Room,
  { fingerprint: string; keys: Set<string> }
>();

function roomKeySet(room: Room): Set<string> {
  const ids = getRoomGroupIds(room);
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
  const ids = getRoomGroupIds(room);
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
