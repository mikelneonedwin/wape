import { saveAppConfig, type AppConfig } from "../store/config";
import { getWapeDb, normalizeListName } from "../store/db";
import { sanitizeParticipantCount } from "../store/provenance";
import { invalidateRoomsCache } from "../store/rooms";
import {
  SYNC_PROTOCOL_VERSION,
  type SyncConfigSnapshot,
  type SyncSnapshot,
  type SyncReceivedCounts,
  type SyncApplyResult,
} from "./types";
import { getConfigSnapshot, fromPortableComparisonKey } from "./snapshot";

function sourceKey(type: string, label: string): string {
  return JSON.stringify([type, label]);
}

function groupKey(sourceId: number, jid: string): string {
  return JSON.stringify([sourceId, jid]);
}

function emptyReceivedCounts(): SyncReceivedCounts {
  return {
    lists: 0,
    contacts: 0,
    listContacts: 0,
    sources: 0,
    groups: 0,
    contactGroupSources: 0,
    monitoredContacts: 0,
    monitorSightings: 0,
    rooms: 0,
    roomGroups: 0,
    savedLinks: 0,
    ignoredGroups: 0,
    roomRankIgnores: 0,
    notedComparisons: 0,
    notedComparisonContacts: 0,
    configFields: 0,
  };
}

function mergeNullableText(incoming: string | null, existing: string | null) {
  if (!incoming) return existing;
  if (!existing) return incoming;
  return incoming > existing ? incoming : existing;
}

function configFingerprint(config: AppConfig): string {
  return JSON.stringify([
    config.key ?? null,
    config.backupPath ?? null,
    config.defaultCompareRooms ?? null,
  ]);
}

function mergeAppConfigSnapshots(
  local: SyncConfigSnapshot,
  incoming: SyncConfigSnapshot,
): { config: AppConfig; updatedAt: number; changedFields: string[] } {
  const localPreferred =
    local.updatedAt > incoming.updatedAt ||
    (local.updatedAt === incoming.updatedAt &&
      configFingerprint(local.config) >= configFingerprint(incoming.config));
  const preferred = localPreferred ? local.config : incoming.config;
  const fallback = localPreferred ? incoming.config : local.config;
  const merged: AppConfig = { ...local.config };
  const changedFields = new Set<string>();

  const scalarFields = ["key", "backupPath"] as const;
  for (const field of scalarFields) {
    const localValue = local.config[field];
    const incomingValue = incoming.config[field];
    if (localValue === incomingValue) continue;
    if (localValue === undefined) {
      if (incomingValue !== undefined) {
        merged[field] = incomingValue;
        changedFields.add(field);
      }
      continue;
    }
    if (incomingValue !== undefined) {
      const winner = preferred[field] ?? fallback[field];
      if (winner !== undefined && winner !== localValue) {
        merged[field] = winner;
        changedFields.add(field);
      }
    }
  }

  const localRooms = local.config.defaultCompareRooms;
  const incomingRooms = incoming.config.defaultCompareRooms;
  const sameRooms =
    localRooms !== undefined &&
    incomingRooms !== undefined &&
    localRooms.length === incomingRooms.length &&
    localRooms.every((room, index) => room === incomingRooms[index]);
  if (!sameRooms) {
    if (!localRooms) {
      if (incomingRooms) {
        merged.defaultCompareRooms = incomingRooms;
        changedFields.add("defaultCompareRooms");
      }
    } else if (incomingRooms) {
      const winner =
        preferred.defaultCompareRooms ?? fallback.defaultCompareRooms;
      if (winner && winner !== localRooms) {
        merged.defaultCompareRooms = winner;
        changedFields.add("defaultCompareRooms");
      }
    }
  }

  return {
    config: merged,
    updatedAt: Math.max(local.updatedAt, incoming.updatedAt),
    changedFields: Array.from(changedFields),
  };
}

export function applySyncSnapshot(snapshot: SyncSnapshot): SyncApplyResult {
  if (!snapshot || snapshot.version !== SYNC_PROTOCOL_VERSION) {
    throw new Error("Unsupported sync snapshot version.");
  }
  if (!snapshot.database) {
    throw new Error("Sync snapshot is missing database data.");
  }
  if (
    !snapshot.config ||
    typeof snapshot.config.config !== "object" ||
    snapshot.config.config === null ||
    typeof snapshot.config.updatedAt !== "number" ||
    !Number.isFinite(snapshot.config.updatedAt)
  ) {
    throw new Error("Sync snapshot is missing config data.");
  }

  const db = getWapeDb();
  const received = emptyReceivedCounts();
  const incomingDb = snapshot.database;

  db.transaction(() => {
    const now = Date.now();

    const listRows = db
      .query(`SELECT id, name, is_global, created_at, updated_at FROM lists`)
      .all() as {
      id: number;
      name: string;
      is_global: number;
      created_at: number;
      updated_at: number;
    }[];
    const listState = new Map<
      string,
      { id: number; isGlobal: number; createdAt: number; updatedAt: number }
    >();
    for (const row of listRows) {
      listState.set(row.name, {
        id: row.id,
        isGlobal: row.is_global,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }

    for (const item of incomingDb.lists ?? []) {
      const name = normalizeListName(String(item.name ?? ""));
      if (!name) continue;
      const isGlobal = item.isGlobal ? 1 : 0;
      const createdAt = Number(item.createdAt) || now;
      const updatedAt = Number(item.updatedAt) || now;
      const existing = listState.get(name);

      if (!existing) {
        db.run(
          `INSERT INTO lists (name, is_global, created_at, updated_at) VALUES (?, ?, ?, ?)`,
          [name, isGlobal, createdAt, updatedAt],
        );
        const row = db.query(`SELECT last_insert_rowid() AS id`).get() as {
          id: number;
        };
        listState.set(name, {
          id: row.id,
          isGlobal,
          createdAt,
          updatedAt,
        });
        received.lists++;
        continue;
      }

      const nextIsGlobal = Math.max(existing.isGlobal, isGlobal);
      const nextCreatedAt = Math.min(existing.createdAt, createdAt);
      const nextUpdatedAt = Math.max(existing.updatedAt, updatedAt);
      const semanticChanged = nextIsGlobal !== existing.isGlobal;
      if (
        semanticChanged ||
        nextCreatedAt !== existing.createdAt ||
        nextUpdatedAt !== existing.updatedAt
      ) {
        db.run(
          `UPDATE lists SET is_global = ?, created_at = ?, updated_at = ? WHERE id = ?`,
          [nextIsGlobal, nextCreatedAt, nextUpdatedAt, existing.id],
        );
        existing.isGlobal = nextIsGlobal;
        existing.createdAt = nextCreatedAt;
        existing.updatedAt = nextUpdatedAt;
        if (semanticChanged) received.lists++;
      }
    }

    const contactRows = db
      .query(`SELECT id, phone, created_at FROM contacts`)
      .all() as { id: number; phone: string; created_at: number }[];
    const contactState = new Map<string, { id: number; createdAt: number }>();
    for (const row of contactRows) {
      contactState.set(row.phone, { id: row.id, createdAt: row.created_at });
    }

    const insertContact = db.prepare(
      `INSERT INTO contacts (phone, created_at) VALUES (?, ?)`,
    );
    for (const item of incomingDb.contacts ?? []) {
      const phone = String(item.phone ?? "").trim();
      if (!phone) continue;
      const createdAt = Number(item.createdAt) || now;
      const existing = contactState.get(phone);
      if (existing) {
        if (createdAt < existing.createdAt) {
          db.run(`UPDATE contacts SET created_at = ? WHERE id = ?`, [
            createdAt,
            existing.id,
          ]);
          existing.createdAt = createdAt;
        }
        continue;
      }
      insertContact.run(phone, createdAt);
      const row = db.query(`SELECT last_insert_rowid() AS id`).get() as {
        id: number;
      };
      contactState.set(phone, { id: row.id, createdAt });
      received.contacts++;
    }

    const sourceRows = db
      .query(
        `SELECT id, type, label, owner_phone, owner_lid, scanned_at FROM sources`,
      )
      .all() as {
      id: number;
      type: string;
      label: string;
      owner_phone: string | null;
      owner_lid: string | null;
      scanned_at: number;
    }[];
    const sourceState = new Map<
      string,
      {
        id: number;
        ownerPhone: string | null;
        ownerLid: string | null;
        scannedAt: number;
      }
    >();
    for (const row of sourceRows) {
      sourceState.set(sourceKey(row.type, row.label), {
        id: row.id,
        ownerPhone: row.owner_phone,
        ownerLid: row.owner_lid,
        scannedAt: row.scanned_at,
      });
    }

    for (const item of incomingDb.sources ?? []) {
      const type = String(item.type ?? "").trim();
      const label = String(item.label ?? "").trim();
      if (!type || !label) continue;
      const key = sourceKey(type, label);
      const ownerPhone = item.ownerPhone ?? null;
      const ownerLid = item.ownerLid ?? null;
      const scannedAt = Number(item.scannedAt) || now;
      const existing = sourceState.get(key);

      if (!existing) {
        db.run(
          `INSERT INTO sources (type, label, owner_phone, owner_lid, scanned_at) VALUES (?, ?, ?, ?, ?)`,
          [type, label, ownerPhone, ownerLid, scannedAt],
        );
        const row = db.query(`SELECT last_insert_rowid() AS id`).get() as {
          id: number;
        };
        sourceState.set(key, {
          id: row.id,
          ownerPhone,
          ownerLid,
          scannedAt,
        });
        received.sources++;
        continue;
      }

      let nextOwnerPhone = existing.ownerPhone;
      if (ownerPhone) {
        if (
          !nextOwnerPhone ||
          scannedAt > existing.scannedAt ||
          (scannedAt === existing.scannedAt && ownerPhone > nextOwnerPhone)
        ) {
          nextOwnerPhone = ownerPhone;
        }
      }
      let nextOwnerLid = existing.ownerLid;
      if (ownerLid) {
        if (
          !nextOwnerLid ||
          scannedAt > existing.scannedAt ||
          (scannedAt === existing.scannedAt && ownerLid > nextOwnerLid)
        ) {
          nextOwnerLid = ownerLid;
        }
      }
      const nextScannedAt = Math.max(existing.scannedAt, scannedAt);
      if (
        nextOwnerPhone !== existing.ownerPhone ||
        nextOwnerLid !== existing.ownerLid ||
        nextScannedAt !== existing.scannedAt
      ) {
        db.run(
          `UPDATE sources SET owner_phone = ?, owner_lid = ?, scanned_at = ? WHERE id = ?`,
          [nextOwnerPhone, nextOwnerLid, nextScannedAt, existing.id],
        );
        existing.ownerPhone = nextOwnerPhone;
        existing.ownerLid = nextOwnerLid;
        existing.scannedAt = nextScannedAt;
        received.sources++;
      }
    }

    const groupRows = db
      .query(
        `SELECT g.id, g.source_id, g.jid, g.subject, g.community_name, g.group_type, g.participant_count, g.participant_count_at, s.type, s.label
         FROM groups g
         JOIN sources s ON s.id = g.source_id`,
      )
      .all() as {
      id: number;
      source_id: number;
      jid: string;
      subject: string;
      community_name: string | null;
      group_type: number | null;
      participant_count: number | null;
      participant_count_at: number | null;
      type: string;
      label: string;
    }[];
    const groupState = new Map<
      string,
      {
        id: number;
        subject: string;
        communityName: string | null;
        groupType: number | null;
        participantCount: number | null;
        participantCountAt: number | null;
      }
    >();
    for (const row of groupRows) {
      groupState.set(groupKey(row.source_id, row.jid), {
        id: row.id,
        subject: row.subject,
        communityName: row.community_name,
        groupType: row.group_type,
        participantCount: row.participant_count,
        participantCountAt: row.participant_count_at,
      });
    }

    for (const item of incomingDb.groups ?? []) {
      const jid = String(item.jid ?? "").trim();
      const subject = String(item.subject ?? "").trim();
      if (!jid || !subject) continue;
      const source = sourceState.get(
        sourceKey(
          String(item.sourceType ?? ""),
          String(item.sourceLabel ?? ""),
        ),
      );
      if (!source) continue;

      const key = groupKey(source.id, jid);
      const communityName = mergeNullableText(
        item.communityName ?? null,
        groupState.get(key)?.communityName ?? null,
      );
      const incomingGroupType =
        item.groupType !== undefined &&
        item.groupType !== null &&
        Number.isFinite(item.groupType)
          ? Math.trunc(item.groupType)
          : null;
      const groupType =
        incomingGroupType ?? groupState.get(key)?.groupType ?? null;
      const existing = groupState.get(key);

      const incomingParticipantCount = sanitizeParticipantCount(
        item.participantCount,
      );
      const incomingParticipantCountAt =
        item.participantCountAt !== undefined &&
        item.participantCountAt !== null &&
        Number.isFinite(item.participantCountAt) &&
        item.participantCountAt > 0
          ? Math.trunc(item.participantCountAt)
          : null;

      if (!existing) {
        db.run(
          `INSERT INTO groups (source_id, jid, subject, community_name, group_type, participant_count, participant_count_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            source.id,
            jid,
            subject,
            communityName,
            groupType,
            incomingParticipantCount,
            incomingParticipantCountAt,
          ],
        );
        const row = db.query(`SELECT last_insert_rowid() AS id`).get() as {
          id: number;
        };
        groupState.set(key, {
          id: row.id,
          subject,
          communityName,
          groupType,
          participantCount: incomingParticipantCount,
          participantCountAt: incomingParticipantCountAt,
        });
        received.groups++;
        continue;
      }

      const nextSubject =
        mergeNullableText(subject, existing.subject) ?? subject;

      let nextParticipantCount = existing.participantCount;
      let nextParticipantCountAt = existing.participantCountAt;
      if (incomingParticipantCount !== null) {
        const incomingAt = incomingParticipantCountAt ?? 0;
        const existingAt = existing.participantCountAt ?? 0;
        if (
          existing.participantCount === null ||
          incomingAt > existingAt ||
          (incomingAt === existingAt &&
            incomingParticipantCount > existing.participantCount)
        ) {
          nextParticipantCount = incomingParticipantCount;
          nextParticipantCountAt = incomingParticipantCountAt;
        }
      }

      if (
        nextSubject !== existing.subject ||
        communityName !== existing.communityName ||
        groupType !== existing.groupType ||
        nextParticipantCount !== existing.participantCount ||
        nextParticipantCountAt !== existing.participantCountAt
      ) {
        db.run(
          `UPDATE groups SET subject = ?, community_name = ?, group_type = ?, participant_count = ?, participant_count_at = ? WHERE id = ?`,
          [
            nextSubject,
            communityName,
            groupType,
            nextParticipantCount,
            nextParticipantCountAt,
            existing.id,
          ],
        );
        existing.subject = nextSubject;
        existing.communityName = communityName;
        existing.groupType = groupType;
        existing.participantCount = nextParticipantCount;
        existing.participantCountAt = nextParticipantCountAt;
        received.groups++;
      }
    }

    const insertListContact = db.prepare(
      `INSERT OR IGNORE INTO list_contacts (list_id, contact_id) VALUES (?, ?)`,
    );
    for (const item of incomingDb.listContacts ?? []) {
      const listName = normalizeListName(String(item.listName ?? ""));
      const phone = String(item.phone ?? "").trim();
      if (!listName || !phone) continue;
      const list = listState.get(listName);
      const contact = contactState.get(phone);
      if (!list || !contact) continue;
      const result = insertListContact.run(list.id, contact.id);
      if (result.changes > 0) received.listContacts++;
    }

    const insertContactGroupSource = db.prepare(
      `INSERT OR IGNORE INTO contact_group_sources (contact_id, group_id) VALUES (?, ?)`,
    );
    for (const item of incomingDb.contactGroupSources ?? []) {
      const phone = String(item.phone ?? "").trim();
      const jid = String(item.jid ?? "").trim();
      if (!phone || !jid) continue;
      const contact = contactState.get(phone);
      const source = sourceState.get(
        sourceKey(
          String(item.sourceType ?? ""),
          String(item.sourceLabel ?? ""),
        ),
      );
      if (!contact || !source) continue;
      const group = groupState.get(groupKey(source.id, jid));
      if (!group) continue;
      const result = insertContactGroupSource.run(contact.id, group.id);
      if (result.changes > 0) received.contactGroupSources++;
    }

    const insertMonitoredContact = db.prepare(
      `INSERT OR IGNORE INTO monitored_contacts
         (phone, created_at, rooms_updated_at)
       VALUES (?, ?, ?)`,
    );
    const selectMonitoredContact = db.prepare(
      `SELECT rooms_updated_at FROM monitored_contacts WHERE phone = ?`,
    );
    const selectMonitorRooms = db.prepare(
      `SELECT room_id FROM monitored_contact_rooms WHERE phone = ? ORDER BY room_id ASC`,
    );
    const deleteMonitorRooms = db.prepare(
      `DELETE FROM monitored_contact_rooms WHERE phone = ?`,
    );
    const insertMonitorRoom = db.prepare(
      `INSERT OR IGNORE INTO monitored_contact_rooms (phone, room_id) VALUES (?, ?)`,
    );
    const touchMonitorRooms = db.prepare(
      `UPDATE monitored_contacts SET rooms_updated_at = ? WHERE phone = ?`,
    );
    for (const item of incomingDb.monitoredContacts ?? []) {
      const phone = String(item.phone ?? "").trim();
      if (!phone) continue;
      const createdAt = Number(item.createdAt) || now;
      const roomIds = Array.from(
        new Set(
          (item.roomIds ?? [])
            .map((roomId) => String(roomId).trim().toLowerCase())
            .filter(Boolean),
        ),
      ).sort();
      const roomsUpdatedAt = Number(item.roomsUpdatedAt) || 0;
      const result = insertMonitoredContact.run(
        phone,
        createdAt,
        roomsUpdatedAt || null,
      );
      const inserted = result.changes > 0;
      if (inserted) received.monitoredContacts++;

      const existing = selectMonitoredContact.get(phone) as {
        rooms_updated_at: number | null;
      } | null;
      if (!existing) continue;
      const existingRooms = (
        selectMonitorRooms.all(phone) as { room_id: string }[]
      ).map((row) => row.room_id);
      // Compare the version numerically, then the full room set, so two
      // devices that changed it in the same millisecond still converge.
      const existingVersion = existing.rooms_updated_at ?? 0;
      const incomingRoomKey = roomIds.join("\0");
      const existingRoomKey = existingRooms.join("\0");
      if (
        roomsUpdatedAt > existingVersion ||
        (roomsUpdatedAt === existingVersion &&
          incomingRoomKey > existingRoomKey)
      ) {
        deleteMonitorRooms.run(phone);
        for (const roomId of roomIds) {
          insertMonitorRoom.run(phone, roomId);
        }
        touchMonitorRooms.run(roomsUpdatedAt || null, phone);
        if (!inserted) received.monitoredContacts++;
      }
    }

    const selectMonitorSighting = db.prepare(
      `SELECT group_subject, first_seen_at, last_seen_at
       FROM monitor_group_sightings
       WHERE phone = ? AND group_jid = ?`,
    );
    const insertMonitorSighting = db.prepare(
      `INSERT INTO monitor_group_sightings
         (phone, group_jid, group_subject, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const updateMonitorSighting = db.prepare(
      `UPDATE monitor_group_sightings
       SET group_subject = ?, first_seen_at = ?, last_seen_at = ?
       WHERE phone = ? AND group_jid = ?`,
    );
    for (const item of incomingDb.monitorSightings ?? []) {
      const phone = String(item.phone ?? "").trim();
      const groupJid = String(item.groupJid ?? "")
        .trim()
        .toLowerCase();
      if (!phone || !groupJid) continue;
      const groupSubject = String(item.groupSubject ?? "").trim() || groupJid;
      const firstSeenAt = Number(item.firstSeenAt) || now;
      const lastSeenAt = Number(item.lastSeenAt) || firstSeenAt;
      const existing = selectMonitorSighting.get(phone, groupJid) as {
        group_subject: string;
        first_seen_at: number;
        last_seen_at: number;
      } | null;

      if (!existing) {
        insertMonitorSighting.run(
          phone,
          groupJid,
          groupSubject,
          firstSeenAt,
          lastSeenAt,
        );
        received.monitorSightings++;
        continue;
      }

      const nextFirstSeenAt = Math.min(existing.first_seen_at, firstSeenAt);
      const nextLastSeenAt = Math.max(existing.last_seen_at, lastSeenAt);
      const nextGroupSubject =
        lastSeenAt >= existing.last_seen_at
          ? groupSubject
          : existing.group_subject;
      if (
        nextFirstSeenAt !== existing.first_seen_at ||
        nextLastSeenAt !== existing.last_seen_at ||
        nextGroupSubject !== existing.group_subject
      ) {
        updateMonitorSighting.run(
          nextGroupSubject,
          nextFirstSeenAt,
          nextLastSeenAt,
          phone,
          groupJid,
        );
        received.monitorSightings++;
      }
    }

    const roomRows = db
      .query(`SELECT id, target_list, created_at, updated_at FROM rooms`)
      .all() as {
      id: string;
      target_list: string | null;
      created_at: number;
      updated_at: number;
    }[];
    const roomState = new Map<
      string,
      {
        id: string;
        targetList: string | null;
        createdAt: number;
        updatedAt: number;
      }
    >();
    for (const row of roomRows) {
      roomState.set(row.id, {
        id: row.id,
        targetList: row.target_list,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }

    for (const item of incomingDb.rooms ?? []) {
      const id = String(item.id ?? "")
        .trim()
        .toLowerCase();
      if (!id) continue;
      const createdAt = Number(item.createdAt) || now;
      const updatedAt = Number(item.updatedAt) || now;
      const existing = roomState.get(id);

      if (!existing) {
        db.run(
          `INSERT INTO rooms (id, name, target_list, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          [id, null, item.targetList ?? id, createdAt, updatedAt],
        );
        roomState.set(id, {
          id,
          targetList: item.targetList ?? id,
          createdAt,
          updatedAt,
        });
        received.rooms++;
        continue;
      }

      const nextCreatedAt = Math.min(existing.createdAt, createdAt);
      const nextUpdatedAt = Math.max(existing.updatedAt, updatedAt);
      let nextTargetList = existing.targetList;

      if (updatedAt > existing.updatedAt) {
        nextTargetList = item.targetList ?? id;
      } else if (updatedAt === existing.updatedAt) {
        nextTargetList = mergeNullableText(
          item.targetList ?? null,
          existing.targetList,
        );
      }

      const semanticChanged = nextTargetList !== existing.targetList;
      if (
        semanticChanged ||
        nextCreatedAt !== existing.createdAt ||
        nextUpdatedAt !== existing.updatedAt
      ) {
        db.run(
          `UPDATE rooms SET name = NULL, target_list = ?, created_at = ?, updated_at = ? WHERE id = ?`,
          [nextTargetList, nextCreatedAt, nextUpdatedAt, id],
        );
        existing.targetList = nextTargetList;
        existing.createdAt = nextCreatedAt;
        existing.updatedAt = nextUpdatedAt;
        if (semanticChanged) received.rooms++;
      }
    }

    const selectRoomGroup = db.prepare(
      `SELECT id, group_name, sort_order FROM room_groups WHERE room_id = ? AND group_id = ? ORDER BY sort_order ASC LIMIT 1`,
    );
    const insertRoomGroup = db.prepare(
      `INSERT INTO room_groups (room_id, group_id, group_name, sort_order) VALUES (?, ?, ?, ?)`,
    );
    const updateRoomGroup = db.prepare(
      `UPDATE room_groups SET group_name = ?, sort_order = ? WHERE id = ?`,
    );

    for (const item of incomingDb.roomGroups ?? []) {
      const roomId = String(item.roomId ?? "")
        .trim()
        .toLowerCase();
      const groupId = String(item.groupId ?? "").trim();
      if (!roomId || !groupId || !roomState.has(roomId)) continue;
      const groupName = String(item.groupName ?? groupId).trim() || groupId;
      const sortOrder = Number(item.sortOrder) || 0;
      const existing = selectRoomGroup.get(roomId, groupId) as {
        id: number;
        group_name: string;
        sort_order: number;
      } | null;

      if (!existing) {
        insertRoomGroup.run(roomId, groupId, groupName, sortOrder);
        received.roomGroups++;
        continue;
      }

      const incomingTuple = [sortOrder, groupName] as const;
      const existingTuple = [existing.sort_order, existing.group_name] as const;
      if (
        incomingTuple[0] === existingTuple[0] &&
        incomingTuple[1] === existingTuple[1]
      ) {
        continue;
      }
      const incomingWins =
        incomingTuple[0] < existingTuple[0] ||
        (incomingTuple[0] === existingTuple[0] &&
          incomingTuple[1] < existingTuple[1]);
      if (incomingWins) {
        updateRoomGroup.run(groupName, sortOrder, existing.id);
        received.roomGroups++;
      }
    }

    const insertRoomRankIgnore = db.prepare(
      `INSERT OR IGNORE INTO room_rank_group_ignores (room_id, jid, label, ignored_at) VALUES (?, ?, ?, ?)`,
    );
    for (const item of incomingDb.roomRankIgnores ?? []) {
      const roomId = String(item.roomId ?? "")
        .trim()
        .toLowerCase();
      const jid = String(item.jid ?? "")
        .trim()
        .toLowerCase();
      if (!roomId || !jid || !roomState.has(roomId)) continue;
      const label = String(item.label ?? jid).trim() || jid;
      const ignoredAt = Number(item.ignoredAt) || now;
      const result = insertRoomRankIgnore.run(roomId, jid, label, ignoredAt);
      if (result.changes > 0) received.roomRankIgnores++;
    }

    const insertSavedLink = db.prepare(
      `INSERT OR IGNORE INTO saved_links (url, saved_at) VALUES (?, ?)`,
    );
    for (const item of incomingDb.savedLinks ?? []) {
      const url = String(item.url ?? "").trim();
      if (!url) continue;
      const savedAt = Number(item.savedAt) || now;
      const result = insertSavedLink.run(url, savedAt);
      if (result.changes > 0) {
        received.savedLinks++;
      } else {
        db.run(
          `UPDATE saved_links SET saved_at = ? WHERE url = ? AND saved_at > ?`,
          [savedAt, url, savedAt],
        );
      }
    }

    const ignoredRows = db
      .query(
        `SELECT jid, subject, community_name, ignored_at FROM ignored_groups`,
      )
      .all() as {
      jid: string;
      subject: string;
      community_name: string | null;
      ignored_at: number;
    }[];
    const ignoredState = new Map<
      string,
      {
        subject: string;
        communityName: string | null;
        ignoredAt: number;
      }
    >();
    for (const row of ignoredRows) {
      ignoredState.set(row.jid.toLowerCase(), {
        subject: row.subject,
        communityName: row.community_name,
        ignoredAt: row.ignored_at,
      });
    }
    for (const item of incomingDb.ignoredGroups ?? []) {
      const jid = String(item.jid ?? "").trim();
      const subject = String(item.subject ?? "").trim();
      if (!jid || !subject) continue;
      const ignoredAt = Number(item.ignoredAt) || now;
      const key = jid.toLowerCase();
      const existing = ignoredState.get(key);
      if (!existing) {
        db.run(
          `INSERT INTO ignored_groups (jid, subject, community_name, ignored_at) VALUES (?, ?, ?, ?)`,
          [jid, subject, item.communityName ?? null, ignoredAt],
        );
        ignoredState.set(key, {
          subject,
          communityName: item.communityName ?? null,
          ignoredAt,
        });
        received.ignoredGroups++;
        continue;
      }
      const nextSubject =
        mergeNullableText(subject, existing.subject) ?? subject;
      const nextCommunityName = mergeNullableText(
        item.communityName ?? null,
        existing.communityName,
      );
      const nextIgnoredAt = Math.min(existing.ignoredAt, ignoredAt);
      const semanticChanged =
        nextSubject !== existing.subject ||
        nextCommunityName !== existing.communityName;
      if (semanticChanged || nextIgnoredAt !== existing.ignoredAt) {
        db.run(
          `UPDATE ignored_groups SET subject = ?, community_name = ?, ignored_at = ? WHERE LOWER(jid) = ?`,
          [nextSubject, nextCommunityName, nextIgnoredAt, key],
        );
        existing.subject = nextSubject;
        existing.communityName = nextCommunityName;
        existing.ignoredAt = nextIgnoredAt;
        if (semanticChanged) received.ignoredGroups++;
      }
    }

    const notedRows = db
      .query(`SELECT targets_key, noted_at FROM noted_comparisons`)
      .all() as { targets_key: string; noted_at: number }[];
    const notedState = new Map<string, number>();
    for (const row of notedRows) {
      notedState.set(row.targets_key, row.noted_at);
    }
    for (const item of incomingDb.notedComparisons ?? []) {
      const targetsKey = fromPortableComparisonKey(
        String(item.targetsKey ?? "").trim(),
      );
      if (!targetsKey) continue;
      const notedAt = Number(item.notedAt) || now;
      const existing = notedState.get(targetsKey);
      if (existing === undefined) {
        db.run(
          `INSERT INTO noted_comparisons (targets_key, noted_at) VALUES (?, ?)`,
          [targetsKey, notedAt],
        );
        notedState.set(targetsKey, notedAt);
        received.notedComparisons++;
      } else if (notedAt > existing) {
        db.run(
          `UPDATE noted_comparisons SET noted_at = ? WHERE targets_key = ?`,
          [notedAt, targetsKey],
        );
        notedState.set(targetsKey, notedAt);
        received.notedComparisons++;
      }
    }

    const insertNotedContact = db.prepare(
      `INSERT OR IGNORE INTO noted_comparison_contacts (targets_key, contact_id)
       SELECT ?, id FROM contacts WHERE phone = ?`,
    );
    for (const item of incomingDb.notedComparisonContacts ?? []) {
      const targetsKey = fromPortableComparisonKey(
        String(item.targetsKey ?? "").trim(),
      );
      const phone = String(item.phone ?? "").trim();
      if (!targetsKey || !phone || !notedState.has(targetsKey)) continue;
      const result = insertNotedContact.run(targetsKey, phone);
      if (result.changes > 0) received.notedComparisonContacts++;
    }
  })();
  // Rooms were merged with raw SQL above; drop the cached room rows so any
  // later getRooms() in this process sees the merged state.
  invalidateRoomsCache();

  const localConfig = getConfigSnapshot();
  const mergedConfig = mergeAppConfigSnapshots(localConfig, snapshot.config);
  let configUpdated = false;
  if (mergedConfig.changedFields.length > 0) {
    saveAppConfig({
      ...mergedConfig.config,
      updatedAt: mergedConfig.updatedAt,
    });
    configUpdated = true;
    received.configFields = mergedConfig.changedFields.length;
  }

  const totalReceived = Object.values(received).reduce(
    (sum, count) => sum + count,
    0,
  );

  return {
    received,
    totalReceived,
    configUpdated,
  };
}
