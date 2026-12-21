import {
  normalizeNigerianPhoneNumber,
  normalizeOwnerPhoneNumber,
  normalizeWhatsAppOwnerLid,
} from "../phone";
import type {
  ContactProvenance,
  ContactProvenanceGroup,
  ContactProvenanceSource,
} from "./config";
import { getWapeDb } from "./db";
import {
  getContactIdsByPhone,
  insertMissingContacts,
  insertRowsBatched,
  loadListContactIdSet,
  roomGroupIdKeys,
} from "./internal";
import { getOrCreateList } from "./lists";
import { getRooms } from "./rooms";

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
