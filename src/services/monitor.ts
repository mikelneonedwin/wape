import { normalizeNigerianPhoneNumber } from "./phone";
import { getRoomById, getWapeDb, isGroupInRoom, type Room } from "./wape-store";

/**
 * Monitored contacts ("pins") and the groups wape has already seen them in.
 *
 * A monitored contact is stored by normalized phone number. Every scan that
 * surfaces groups checks the monitored numbers against those groups and
 * reports a pair the first time it is seen. Known pairs come from two
 * places: earlier scan provenance (contact_group_sources), and the sightings
 * table below. Provenance covers normal scans, while sightings also cover
 * scans that deliberately skip provenance (--stdout) and keep the first
 * reported time of a pair, so the same join is never announced twice.
 */

export interface MonitoredContact {
  phone: string;
  createdAt: number;
  /** Rooms that limit this contact's alerts. Empty means every new group. */
  roomIds: string[];
  knownGroupCount: number;
  lastSeenAt: number | null;
}

export interface MonitorScannedGroup {
  jid: string;
  /** Backup row ID, used to match rooms that store groups by row ID. */
  rowId?: string | number;
  subject: string;
  phones: Iterable<string>;
}

export interface MonitorAlert {
  phone: string;
  groupJid: string;
  groupSubject: string;
}

export interface AddMonitoredContactsResult {
  added: string[];
  alreadyMonitored: string[];
  invalid: string[];
  /** Normalized phone -> groups already known when monitoring started. */
  baselineCounts: Map<string, number>;
  /** Normalized phone -> room filters after the add. */
  contactRooms: Map<string, string[]>;
}

export interface RemoveMonitoredContactsResult {
  removed: string[];
  notMonitored: string[];
  invalid: string[];
}

export interface MonitoredRoomLookup {
  /** Normalized phone -> room filters. */
  rooms: Map<string, string[]>;
  notMonitored: string[];
  invalid: string[];
}

export interface ChangeMonitoredContactRoomsResult {
  changed: string[];
  unchanged: string[];
  notMonitored: string[];
  invalid: string[];
  /** Normalized phone -> room filters after the change. */
  rooms: Map<string, string[]>;
}

function pairKey(phone: string, groupJid: string): string {
  return `${phone}\0${groupJid}`;
}

function normalizeGroupJid(jid: string | null | undefined): string {
  return (jid ?? "").trim().toLowerCase();
}

/**
 * A group can be stored in a room as a JID or as a backup row ID, so match
 * the scanned JID first and the row ID second.
 */
function groupMatchesRoom(input: {
  groupJid: string;
  rowId: string | number | undefined;
  room: Room;
}): boolean {
  if (isGroupInRoom({ jid: input.groupJid }, input.room)) return true;
  return (
    input.rowId !== undefined &&
    isGroupInRoom({ jid: String(input.rowId) }, input.room)
  );
}

function normalizeRoomIds(roomIds: Iterable<string>): string[] {
  const clean = new Set<string>();
  for (const roomId of roomIds) {
    const trimmed = roomId.trim().toLowerCase();
    if (trimmed) clean.add(trimmed);
  }
  return Array.from(clean).sort();
}

function sameRoomSets(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const roomId of a) {
    if (!b.has(roomId)) return false;
  }
  return true;
}

function nextRoomsUpdatedAt(current: number | null): number {
  return Math.max(Date.now(), (current ?? 0) + 1);
}

function normalizeInputNumbers(rawNumbers: string[]): {
  valid: string[];
  invalid: string[];
} {
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawNumbers) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const phone = normalizeNigerianPhoneNumber(trimmed);
    if (!phone) {
      invalid.push(trimmed);
      continue;
    }
    if (!seen.has(phone)) {
      seen.add(phone);
      valid.push(phone);
    }
  }
  return { valid, invalid };
}

export function getMonitoredContacts(): MonitoredContact[] {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT mc.phone AS phone,
              mc.created_at AS created_at,
              (SELECT COUNT(*)
               FROM known_monitor_groups kmg
               WHERE kmg.phone = mc.phone) AS known_group_count,
              (SELECT MAX(ms.last_seen_at)
               FROM monitor_group_sightings ms
               WHERE ms.phone = mc.phone) AS last_seen_at
       FROM monitored_contacts mc
       ORDER BY mc.created_at ASC, mc.phone ASC`,
    )
    .all() as {
    phone: string;
    created_at: number;
    known_group_count: number;
    last_seen_at: number | null;
  }[];

  const roomRows = db
    .query(
      `SELECT phone, room_id FROM monitored_contact_rooms ORDER BY phone ASC, room_id ASC`,
    )
    .all() as { phone: string; room_id: string }[];
  const roomsByPhone = new Map<string, string[]>();
  for (const row of roomRows) {
    const list = roomsByPhone.get(row.phone) ?? [];
    list.push(row.room_id);
    roomsByPhone.set(row.phone, list);
  }

  return rows.map((row) => ({
    phone: row.phone,
    createdAt: row.created_at,
    roomIds: roomsByPhone.get(row.phone) ?? [],
    knownGroupCount: row.known_group_count,
    lastSeenAt: row.last_seen_at,
  }));
}

/** Normalized phone -> room filters, for the contact-level alert check. */
export function getMonitoredContactRooms(): Map<string, string[]> {
  const db = getWapeDb();
  const rows = db
    .query(
      `SELECT mc.phone AS phone, mcr.room_id AS room_id
       FROM monitored_contacts mc
       LEFT JOIN monitored_contact_rooms mcr ON mcr.phone = mc.phone
       ORDER BY mc.phone ASC, mcr.room_id ASC`,
    )
    .all() as { phone: string; room_id: string | null }[];
  const rooms = new Map<string, string[]>();
  for (const row of rows) {
    const list = rooms.get(row.phone) ?? [];
    if (row.room_id) list.push(row.room_id);
    rooms.set(row.phone, list);
  }
  return rooms;
}

export function lookupMonitoredContactRooms(
  rawNumbers: string[],
): MonitoredRoomLookup {
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const monitored = getMonitoredContactRooms();
  const rooms = new Map<string, string[]>();
  const notMonitored: string[] = [];

  for (const phone of valid) {
    if (!monitored.has(phone)) {
      notMonitored.push(phone);
      continue;
    }
    rooms.set(phone, monitored.get(phone) ?? []);
  }

  return { rooms, notMonitored, invalid };
}

/**
 * Starts monitoring each valid number. Existing provenance for that contact
 * is folded into the baseline, so monitoring an already-scanned contact does
 * not announce the groups wape already knows about on the next scan. Rooms
 * given here are added to these contacts only, and are also added to numbers
 * that were already monitored.
 */
export function addMonitoredContacts(
  rawNumbers: string[],
  options?: { roomIds?: string[] },
): AddMonitoredContactsResult {
  const db = getWapeDb();
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const added: string[] = [];
  const alreadyMonitored: string[] = [];
  const baselineCounts = new Map<string, number>();
  const contactRooms = new Map<string, string[]>();
  const roomOptionProvided = options?.roomIds !== undefined;
  const cleanRoomIds = normalizeRoomIds(options?.roomIds ?? []);
  const now = Date.now();

  const insertMonitor = db.prepare(
    `INSERT OR IGNORE INTO monitored_contacts
       (phone, created_at, rooms_updated_at)
     VALUES (?, ?, ?)`,
  );
  const selectMonitor = db.prepare(
    `SELECT rooms_updated_at FROM monitored_contacts WHERE phone = ?`,
  );
  const selectRooms = db.prepare(
    `SELECT room_id FROM monitored_contact_rooms WHERE phone = ? ORDER BY room_id ASC`,
  );
  const insertRoom = db.prepare(
    `INSERT OR IGNORE INTO monitored_contact_rooms (phone, room_id) VALUES (?, ?)`,
  );
  const touchRooms = db.prepare(
    `UPDATE monitored_contacts SET rooms_updated_at = ? WHERE phone = ?`,
  );
  const baselineFromProvenance = db.prepare(
    `INSERT OR IGNORE INTO monitor_group_sightings
       (phone, group_jid, group_subject, first_seen_at, last_seen_at)
     SELECT ?, LOWER(g.jid), MAX(g.subject), MAX(s.scanned_at), MAX(s.scanned_at)
     FROM contact_group_sources cgs
     JOIN contacts c ON c.id = cgs.contact_id
     JOIN groups g ON g.id = cgs.group_id
     JOIN sources s ON s.id = g.source_id
     WHERE c.phone = ?
     GROUP BY LOWER(g.jid)`,
  );
  const countKnownGroups = db.prepare(
    `SELECT COUNT(*) AS cnt FROM known_monitor_groups WHERE phone = ?`,
  );

  db.transaction(() => {
    for (const phone of valid) {
      const inserted = insertMonitor.run(
        phone,
        now,
        cleanRoomIds.length > 0 ? now : null,
      );
      if (inserted.changes > 0) {
        added.push(phone);
        for (const roomId of cleanRoomIds) {
          insertRoom.run(phone, roomId);
        }
        baselineFromProvenance.run(phone, phone);
      } else {
        alreadyMonitored.push(phone);
        if (roomOptionProvided && cleanRoomIds.length > 0) {
          const current = selectMonitor.get(phone) as {
            rooms_updated_at: number | null;
          } | null;
          let changed = false;
          for (const roomId of cleanRoomIds) {
            const result = insertRoom.run(phone, roomId);
            if (result.changes > 0) changed = true;
          }
          if (changed) {
            touchRooms.run(
              nextRoomsUpdatedAt(current?.rooms_updated_at ?? null),
              phone,
            );
          }
        }
      }
      const roomRows = selectRooms.all(phone) as { room_id: string }[];
      contactRooms.set(
        phone,
        roomRows.map((row) => row.room_id),
      );
      const row = countKnownGroups.get(phone) as { cnt: number };
      baselineCounts.set(phone, row.cnt);
    }
  })();

  return { added, alreadyMonitored, invalid, baselineCounts, contactRooms };
}

/**
 * Applies a room-set change to specific monitored contacts. Sightings are
 * left untouched: groups seen while other rooms were active stay known,
 * while groups suppressed by those rooms were never recorded and can alert
 * after the change.
 */
function changeMonitoredContactRooms(
  rawNumbers: string[],
  mutate: (rooms: Set<string>) => void,
): ChangeMonitoredContactRoomsResult {
  const db = getWapeDb();
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const changed: string[] = [];
  const unchanged: string[] = [];
  const notMonitored: string[] = [];
  const rooms = new Map<string, string[]>();
  const selectMonitor = db.prepare(
    `SELECT rooms_updated_at FROM monitored_contacts WHERE phone = ?`,
  );
  const selectRooms = db.prepare(
    `SELECT room_id FROM monitored_contact_rooms WHERE phone = ?`,
  );
  const deleteRooms = db.prepare(
    `DELETE FROM monitored_contact_rooms WHERE phone = ?`,
  );
  const insertRoom = db.prepare(
    `INSERT OR IGNORE INTO monitored_contact_rooms (phone, room_id) VALUES (?, ?)`,
  );
  const touchRooms = db.prepare(
    `UPDATE monitored_contacts SET rooms_updated_at = ? WHERE phone = ?`,
  );

  db.transaction(() => {
    for (const phone of valid) {
      const monitor = selectMonitor.get(phone) as {
        rooms_updated_at: number | null;
      } | null;
      if (!monitor) {
        notMonitored.push(phone);
        continue;
      }
      const current = new Set(
        (selectRooms.all(phone) as { room_id: string }[]).map(
          (row) => row.room_id,
        ),
      );
      const next = new Set(current);
      mutate(next);
      const nextRooms = Array.from(next).sort();
      rooms.set(phone, nextRooms);
      if (sameRoomSets(current, next)) {
        unchanged.push(phone);
        continue;
      }
      deleteRooms.run(phone);
      for (const roomId of nextRooms) {
        insertRoom.run(phone, roomId);
      }
      touchRooms.run(nextRoomsUpdatedAt(monitor.rooms_updated_at), phone);
      changed.push(phone);
    }
  })();

  return { changed, unchanged, notMonitored, invalid, rooms };
}

/** Adds one or more rooms to the filters of specific monitored contacts. */
export function addMonitoredContactRooms(
  rawNumbers: string[],
  roomIds: string[],
): ChangeMonitoredContactRoomsResult {
  const cleanRoomIds = normalizeRoomIds(roomIds);
  return changeMonitoredContactRooms(rawNumbers, (rooms) => {
    for (const roomId of cleanRoomIds) rooms.add(roomId);
  });
}

/**
 * Removes specific rooms from the filters of monitored contacts, or every
 * room when roomIds is null.
 */
export function removeMonitoredContactRooms(
  rawNumbers: string[],
  roomIds: string[] | null,
): ChangeMonitoredContactRoomsResult {
  const cleanRoomIds = roomIds ? normalizeRoomIds(roomIds) : null;
  return changeMonitoredContactRooms(rawNumbers, (rooms) => {
    if (cleanRoomIds === null) {
      rooms.clear();
      return;
    }
    for (const roomId of cleanRoomIds) rooms.delete(roomId);
  });
}

export function removeMonitoredContacts(
  rawNumbers: string[],
): RemoveMonitoredContactsResult {
  const db = getWapeDb();
  const { valid, invalid } = normalizeInputNumbers(rawNumbers);
  const removed: string[] = [];
  const notMonitored: string[] = [];
  const deleteMonitor = db.prepare(
    `DELETE FROM monitored_contacts WHERE phone = ?`,
  );
  const deleteSightings = db.prepare(
    `DELETE FROM monitor_group_sightings WHERE phone = ?`,
  );

  db.transaction(() => {
    for (const phone of valid) {
      const result = deleteMonitor.run(phone);
      if (result.changes > 0) {
        // Removing a monitor forgets its history, so re-adding it starts
        // from a fresh baseline instead of permanently suppressing alerts.
        deleteSightings.run(phone);
        removed.push(phone);
      } else {
        notMonitored.push(phone);
      }
    }
  })();

  return { removed, notMonitored, invalid };
}

/**
 * Checks the monitored numbers against the groups a scan just covered and
 * returns one alert per contact-group pair that was not known before. Every
 * matched pair is recorded as a sighting, so later scans stay quiet even
 * when the scan does not write provenance. Each contact's own room filters
 * are applied first, so a group outside all of them is skipped before it can
 * be recorded and changing or clearing the rooms later can still alert for it.
 */
export function checkMonitoredContacts(
  groups: MonitorScannedGroup[],
): MonitorAlert[] {
  const monitored = getMonitoredContactRooms();
  if (monitored.size === 0) return [];

  const roomCache = new Map<string, Room | null>();
  const getFilterRoom = (roomId: string): Room | null => {
    if (!roomCache.has(roomId)) {
      roomCache.set(roomId, getRoomById(roomId));
    }
    return roomCache.get(roomId) ?? null;
  };

  const candidates = new Map<string, MonitorAlert>();
  for (const group of groups) {
    const groupJid = normalizeGroupJid(group.jid);
    if (!groupJid) continue;
    const groupSubject = group.subject.trim() || groupJid;
    for (const rawPhone of group.phones) {
      const phone = normalizeNigerianPhoneNumber(rawPhone);
      if (!phone) continue;
      const roomIds = monitored.get(phone);
      if (roomIds === undefined) continue;
      if (roomIds.length > 0) {
        const inAnyRoom = roomIds.some((roomId) => {
          const room = getFilterRoom(roomId);
          return (
            room !== null &&
            groupMatchesRoom({ groupJid, rowId: group.rowId, room })
          );
        });
        if (!inAnyRoom) continue;
      }
      const key = pairKey(phone, groupJid);
      if (!candidates.has(key)) {
        candidates.set(key, { phone, groupJid, groupSubject });
      }
    }
  }
  if (candidates.size === 0) return [];

  const db = getWapeDb();
  const known = new Set<string>();

  const sightingRows = db
    .query(`SELECT phone, group_jid FROM monitor_group_sightings`)
    .all() as { phone: string; group_jid: string }[];
  for (const row of sightingRows) {
    known.add(pairKey(row.phone, normalizeGroupJid(row.group_jid)));
  }

  // Provenance normally counts as seen too, but a room change bumps
  // rooms_updated_at. Provenance from before that change cannot suppress the
  // alert, or a group skipped by the old rooms would never be reported after
  // the rooms change. Contacts that never had rooms keep the old behaviour.
  const provenanceRows = db
    .query(
      `SELECT c.phone AS phone,
              LOWER(g.jid) AS group_jid,
              s.scanned_at AS scanned_at,
              mc.rooms_updated_at AS rooms_updated_at
       FROM contact_group_sources cgs
       JOIN contacts c ON c.id = cgs.contact_id
       JOIN groups g ON g.id = cgs.group_id
       JOIN sources s ON s.id = g.source_id
       JOIN monitored_contacts mc ON mc.phone = c.phone`,
    )
    .all() as {
    phone: string;
    group_jid: string;
    scanned_at: number;
    rooms_updated_at: number | null;
  }[];
  for (const row of provenanceRows) {
    if (
      row.rooms_updated_at !== null &&
      row.scanned_at <= row.rooms_updated_at
    ) {
      continue;
    }
    known.add(pairKey(row.phone, normalizeGroupJid(row.group_jid)));
  }

  const alerts: MonitorAlert[] = [];
  const now = Date.now();
  const upsertSighting = db.prepare(
    `INSERT INTO monitor_group_sightings
       (phone, group_jid, group_subject, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(phone, group_jid) DO UPDATE SET
       group_subject = excluded.group_subject,
       last_seen_at = excluded.last_seen_at`,
  );

  db.transaction(() => {
    for (const [key, candidate] of candidates) {
      if (!known.has(key)) {
        alerts.push(candidate);
      }
      upsertSighting.run(
        candidate.phone,
        candidate.groupJid,
        candidate.groupSubject,
        now,
        now,
      );
    }
  })();

  return alerts;
}
