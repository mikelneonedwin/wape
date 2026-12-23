import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { hostname, homedir, platform } from "node:os";
import { sep } from "node:path";
import { getAppConfig, getWapeConfigFile, getWapeDir } from "../store/config";
import { getWapeDb, getWapeListsDir } from "../store/db";
import {
  SYNC_PROTOCOL_VERSION,
  type SyncConfigSnapshot,
  type SyncSnapshot,
} from "./types";

export function normalizeSyncId(syncId: string): string {
  return syncId.trim().toLowerCase();
}

export function getSyncIdHash(syncId: string): string {
  return createHash("sha256")
    .update(`wape-sync:${normalizeSyncId(syncId)}`)
    .digest("hex");
}

export function getConfigSnapshot(): SyncConfigSnapshot {
  const config = getAppConfig();
  const file = getWapeConfigFile();
  let updatedAt = config.updatedAt ?? 0;
  if (!updatedAt && existsSync(file)) {
    try {
      updatedAt = Math.floor(statSync(file).mtimeMs);
    } catch {
      updatedAt = 0;
    }
  }
  return { config, updatedAt };
}

const PORTABLE_LISTS_PREFIX = "wape://lists/";

const PORTABLE_HOME_PREFIX = "wape://home/";

const PORTABLE_USERHOME_PREFIX = "wape://userhome/";

function encodePortablePath(path: string): string {
  return path.split(sep).join("/");
}

function decodePortablePath(path: string): string {
  return path.split("/").join(sep);
}

function toPortableComparisonKey(targetsKey: string): string {
  const listsPrefix = `${getWapeListsDir().toLowerCase()}${sep}`;
  const wapePrefix = `${getWapeDir().toLowerCase()}${sep}`;
  const userHomePrefix = `${homedir().toLowerCase()}${sep}`;

  return targetsKey
    .split(":::")
    .map((segment) => {
      if (segment.startsWith(listsPrefix)) {
        return `${PORTABLE_LISTS_PREFIX}${encodePortablePath(segment.slice(listsPrefix.length))}`;
      }
      if (segment.startsWith(wapePrefix)) {
        return `${PORTABLE_HOME_PREFIX}${encodePortablePath(segment.slice(wapePrefix.length))}`;
      }
      if (segment.startsWith(userHomePrefix)) {
        return `${PORTABLE_USERHOME_PREFIX}${encodePortablePath(segment.slice(userHomePrefix.length))}`;
      }
      return segment;
    })
    .sort()
    .join(":::");
}

export function fromPortableComparisonKey(targetsKey: string): string {
  const listsDir = getWapeListsDir().toLowerCase();
  const wapeDir = getWapeDir().toLowerCase();
  const userHomeDir = homedir().toLowerCase();

  return targetsKey
    .split(":::")
    .map((segment) => {
      if (segment.startsWith(PORTABLE_LISTS_PREFIX)) {
        return `${listsDir}${sep}${decodePortablePath(segment.slice(PORTABLE_LISTS_PREFIX.length))}`.toLowerCase();
      }
      if (segment.startsWith(PORTABLE_HOME_PREFIX)) {
        return `${wapeDir}${sep}${decodePortablePath(segment.slice(PORTABLE_HOME_PREFIX.length))}`.toLowerCase();
      }
      if (segment.startsWith(PORTABLE_USERHOME_PREFIX)) {
        return `${userHomeDir}${sep}${decodePortablePath(segment.slice(PORTABLE_USERHOME_PREFIX.length))}`.toLowerCase();
      }
      return segment;
    })
    .sort()
    .join(":::");
}

export function createSyncSnapshot(): SyncSnapshot {
  const db = getWapeDb();

  const lists = db
    .query(
      `SELECT name, is_global, created_at, updated_at FROM lists ORDER BY name ASC`,
    )
    .all() as {
    name: string;
    is_global: number;
    created_at: number;
    updated_at: number;
  }[];

  const contacts = db
    .query(`SELECT phone, created_at FROM contacts ORDER BY phone ASC`)
    .all() as { phone: string; created_at: number }[];

  const listContacts = db
    .query(
      `SELECT l.name AS list_name, c.phone AS phone
       FROM list_contacts lc
       JOIN lists l ON l.id = lc.list_id
       JOIN contacts c ON c.id = lc.contact_id
       ORDER BY l.name ASC, c.phone ASC`,
    )
    .all() as { list_name: string; phone: string }[];

  const sources = db
    .query(
      `SELECT type, label, owner_phone, owner_lid, scanned_at FROM sources ORDER BY type ASC, label ASC`,
    )
    .all() as {
    type: string;
    label: string;
    owner_phone: string | null;
    owner_lid: string | null;
    scanned_at: number;
  }[];

  const groups = db
    .query(
      `SELECT s.type AS source_type, s.label AS source_label, g.jid, g.subject, g.community_name, g.group_type, g.participant_count, g.participant_count_at
       FROM groups g
       JOIN sources s ON s.id = g.source_id
       ORDER BY s.type ASC, s.label ASC, g.jid ASC`,
    )
    .all() as {
    source_type: string;
    source_label: string;
    jid: string;
    subject: string;
    community_name: string | null;
    group_type: number | null;
    participant_count: number | null;
    participant_count_at: number | null;
  }[];

  const contactGroupSources = db
    .query(
      `SELECT c.phone AS phone, s.type AS source_type, s.label AS source_label, g.jid AS jid
       FROM contact_group_sources cgs
       JOIN contacts c ON c.id = cgs.contact_id
       JOIN groups g ON g.id = cgs.group_id
       JOIN sources s ON s.id = g.source_id
       ORDER BY c.phone ASC, s.type ASC, s.label ASC, g.jid ASC`,
    )
    .all() as {
    phone: string;
    source_type: string;
    source_label: string;
    jid: string;
  }[];

  const monitoredContacts = db
    .query(
      `SELECT phone, created_at, rooms_updated_at
       FROM monitored_contacts
       ORDER BY phone ASC`,
    )
    .all() as {
    phone: string;
    created_at: number;
    rooms_updated_at: number | null;
  }[];

  const monitorRoomRows = db
    .query(
      `SELECT phone, room_id FROM monitored_contact_rooms
       ORDER BY phone ASC, room_id ASC`,
    )
    .all() as { phone: string; room_id: string }[];
  const monitorRoomsByPhone = new Map<string, string[]>();
  for (const row of monitorRoomRows) {
    const list = monitorRoomsByPhone.get(row.phone) ?? [];
    list.push(row.room_id);
    monitorRoomsByPhone.set(row.phone, list);
  }

  const monitorSightings = db
    .query(
      `SELECT phone, group_jid, group_subject, first_seen_at, last_seen_at
       FROM monitor_group_sightings
       ORDER BY phone ASC, group_jid ASC`,
    )
    .all() as {
    phone: string;
    group_jid: string;
    group_subject: string;
    first_seen_at: number;
    last_seen_at: number;
  }[];

  const rooms = db
    .query(
      `SELECT id, target_list, created_at, updated_at FROM rooms ORDER BY id ASC`,
    )
    .all() as {
    id: string;
    target_list: string | null;
    created_at: number;
    updated_at: number;
  }[];

  const roomGroups = db
    .query(
      `SELECT room_id, group_id, group_name, sort_order FROM room_groups ORDER BY room_id ASC, sort_order ASC`,
    )
    .all() as {
    room_id: string;
    group_id: string;
    group_name: string;
    sort_order: number;
  }[];

  const savedLinks = db
    .query(`SELECT url, saved_at FROM saved_links ORDER BY url ASC`)
    .all() as { url: string; saved_at: number }[];

  const ignoredGroups = db
    .query(
      `SELECT jid, subject, community_name, ignored_at FROM ignored_groups ORDER BY jid ASC`,
    )
    .all() as {
    jid: string;
    subject: string;
    community_name: string | null;
    ignored_at: number;
  }[];

  const roomRankIgnores = db
    .query(
      `SELECT room_id, jid, label, ignored_at FROM room_rank_group_ignores ORDER BY room_id ASC, jid ASC`,
    )
    .all() as {
    room_id: string;
    jid: string;
    label: string;
    ignored_at: number;
  }[];

  const notedComparisons = db
    .query(
      `SELECT targets_key, noted_at FROM noted_comparisons ORDER BY targets_key ASC`,
    )
    .all() as { targets_key: string; noted_at: number }[];

  const notedComparisonContacts = db
    .query(
      `SELECT ncc.targets_key AS targets_key, c.phone AS phone
       FROM noted_comparison_contacts ncc
       JOIN contacts c ON c.id = ncc.contact_id
       ORDER BY ncc.targets_key ASC, c.phone ASC`,
    )
    .all() as { targets_key: string; phone: string }[];

  return {
    version: SYNC_PROTOCOL_VERSION,
    generatedAt: Date.now(),
    device: {
      hostname: hostname(),
      platform: platform(),
      nonce: randomUUID(),
    },
    config: getConfigSnapshot(),
    database: {
      lists: lists.map((row) => ({
        name: row.name,
        isGlobal: Boolean(row.is_global),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      contacts: contacts.map((row) => ({
        phone: row.phone,
        createdAt: row.created_at,
      })),
      listContacts: listContacts.map((row) => ({
        listName: row.list_name,
        phone: row.phone,
      })),
      sources: sources.map((row) => ({
        type: row.type,
        label: row.label,
        ownerPhone: row.owner_phone,
        ownerLid: row.owner_lid,
        scannedAt: row.scanned_at,
      })),
      groups: groups.map((row) => ({
        sourceType: row.source_type,
        sourceLabel: row.source_label,
        jid: row.jid,
        subject: row.subject,
        communityName: row.community_name,
        groupType: row.group_type,
        participantCount: row.participant_count,
        participantCountAt: row.participant_count_at,
      })),
      contactGroupSources: contactGroupSources.map((row) => ({
        phone: row.phone,
        sourceType: row.source_type,
        sourceLabel: row.source_label,
        jid: row.jid,
      })),
      monitoredContacts: monitoredContacts.map((row) => ({
        phone: row.phone,
        createdAt: row.created_at,
        roomIds: monitorRoomsByPhone.get(row.phone) ?? [],
        roomsUpdatedAt: row.rooms_updated_at ?? undefined,
      })),
      monitorSightings: monitorSightings.map((row) => ({
        phone: row.phone,
        groupJid: row.group_jid,
        groupSubject: row.group_subject,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
      })),
      rooms: rooms.map((row) => ({
        id: row.id,
        targetList: row.target_list,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      roomGroups: roomGroups.map((row) => ({
        roomId: row.room_id,
        groupId: row.group_id,
        groupName: row.group_name,
        sortOrder: row.sort_order,
      })),
      savedLinks: savedLinks.map((row) => ({
        url: row.url,
        savedAt: row.saved_at,
      })),
      ignoredGroups: ignoredGroups.map((row) => ({
        jid: row.jid,
        subject: row.subject,
        communityName: row.community_name,
        ignoredAt: row.ignored_at,
      })),
      roomRankIgnores: roomRankIgnores.map((row) => ({
        roomId: row.room_id,
        jid: row.jid,
        label: row.label,
        ignoredAt: row.ignored_at,
      })),
      notedComparisons: notedComparisons.map((row) => ({
        targetsKey: toPortableComparisonKey(row.targets_key),
        notedAt: row.noted_at,
      })),
      notedComparisonContacts: notedComparisonContacts.map((row) => ({
        targetsKey: toPortableComparisonKey(row.targets_key),
        phone: row.phone,
      })),
    },
  };
}
