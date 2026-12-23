import { normalizeNigerianPhoneNumber } from "../phone";
import type {
  ContactProvenance,
  ContactProvenanceGroup,
  ContactProvenanceSource,
} from "./config";
import { getWapeDb } from "./db";
import { roomGroupIdKeys, getRoomGroupIds } from "./room-group-keys";
import { getRooms } from "./rooms";

/**
 * Provenance search: finding groups and contacts in what earlier scans
 * recorded, without writing new provenance.
 */
export interface OneoffSearchResultItem {
  jid: string;
  subject: string;
  communityName: string | null;
  labels: string[];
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

/**
 * Phrase matching for group names: the whole typed query must appear as one
 * contiguous run of words inside a single name text, after the same
 * case/whitespace normalization. Word order matters and no word may be
 * skipped, so "ibom contact" does not match "AKWA - IBOM STATE FREE
 * CONTACTS" the way token matching would. Each text is checked on its own, so
 * a phrase is never formed by joining a group's name to its community's.
 * Expects an already-normalized query.
 */
export function matchesGroupSearchPhrase(
  texts: (string | null | undefined)[],
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return texts
    .filter((t): t is string => Boolean(t))
    .some((t) => normalizeGroupSearchText(t).includes(normalizedQuery));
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
  scannedAt: number;
  participantCount?: number | null;
  participantCountAt?: number | null;
  recordedContactCount?: number;
}

export interface GroupHistoryItem {
  jid: string;
  subject: string;
  communityName: string | null;
  groupType: number | null;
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
    group_type: number | null;
    participant_count: number | null;
    participant_count_at: number | null;
    source_type: string;
    source_label: string;
    scanned_at: number;
  }

  const rows = db
    .query(
      `SELECT
         g.id AS group_id,
         g.jid,
         g.subject,
         g.community_name,
         g.group_type,
         g.participant_count,
         g.participant_count_at,
         s.type AS source_type,
         s.label AS source_label,
         s.scanned_at
       FROM groups g
       JOIN sources s ON s.id = g.source_id
       ORDER BY s.scanned_at ASC, g.subject ASC`,
    )
    .all() as RawHistoryRow[];

  // A group matches by its own name only. A phrase is never spread across a
  // group's name and its parent community, which would surface a group that
  // has only part of the typed words itself. Community records still match by
  // their community name, since that name is their identity.
  const communityJids = new Set<string>();
  for (const row of rows) {
    const isCommunityRow =
      row.group_type === 1 ||
      row.group_type === 3 ||
      (row.group_type === null &&
        row.community_name !== null &&
        normalizeGroupSearchText(row.subject) ===
          normalizeGroupSearchText(row.community_name));
    if (isCommunityRow) {
      communityJids.add(row.jid.toLowerCase());
    }
  }
  const matchingRows = rows.filter((row) =>
    matchesGroupSearchPhrase(
      communityJids.has(row.jid.toLowerCase())
        ? [row.subject, row.community_name]
        : [row.subject],
      cleanQuery,
    ),
  );

  if (matchingRows.length === 0) return [];

  // Rows are ordered oldest first, so the last non-null community wins. A
  // group's community is kept even when the scan that matched the query has
  // none (a later standalone scan, or a rename), because the group is still
  // the group that came from that community.
  const communityByJid = new Map<string, string>();
  const groupTypeByJid = new Map<string, number>();
  for (const row of rows) {
    const key = row.jid.toLowerCase();
    if (row.community_name) {
      communityByJid.set(key, row.community_name);
    }
    if (row.group_type !== null) {
      groupTypeByJid.set(key, row.group_type);
    }
  }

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
        communityName: communityByJid.get(key) ?? row.community_name,
        groupType: groupTypeByJid.get(key) ?? row.group_type,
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
        scannedAt: r.scanned_at,
      });
    }

    // Sources mapping (backward compatibility)
    let source = sourcesMap.get(r.source_id);
    if (!source) {
      source = {
        sourceType: r.source_type,
        sourceLabel: r.source_label,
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
    for (const rawId of getRoomGroupIds(room)) {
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
       ORDER BY l.name ASC`,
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
