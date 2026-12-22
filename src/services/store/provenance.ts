import {
  normalizeNigerianPhoneNumber,
  normalizeOwnerPhoneNumber,
  normalizeWhatsAppOwnerLid,
} from "../phone";
import { getWapeDb } from "./db";
import {
  getContactIdsByPhone,
  insertMissingContacts,
  insertRowsBatched,
  loadListContactIdSet,
} from "./batched-writes";
import { getOrCreateList } from "./lists";

/**
 * Provenance & Source Tracking API
 */
export interface RecordProvenanceGroupItem {
  jid: string;
  subject: string;
  communityName: string | null;
  groupType?: number | null;
  phones: string[];
  participantCount?: number | null;
  /** Normalized phone -> earliest join timestamp (ms) in this group. */
  phoneFirstSeenMs?: Map<string, number> | Record<string, number>;
}

const GROUP_UPSERT_SQL = `INSERT INTO groups (source_id, jid, subject, community_name, group_type, participant_count, participant_count_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_id, jid) DO UPDATE SET subject = excluded.subject, community_name = excluded.community_name, group_type = COALESCE(excluded.group_type, groups.group_type), participant_count = COALESCE(excluded.participant_count, groups.participant_count), participant_count_at = CASE WHEN excluded.participant_count IS NOT NULL THEN excluded.participant_count_at ELSE groups.participant_count_at END`;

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

  insertRowsBatched({
    db,
    table: "group_contributions",
    columns: "group_jid, item_kind, item_key, produced_at",
    rows,
    ignoreConflicts: true,
  });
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
 * Writes staged contact-group links for one source: sorted by composite
 * key, skipping pairs already stored, in batched inserts.
 */
function writeContactGroupSources(
  db: ReturnType<typeof getWapeDb>,
  sourceId: number,
  cgsRows: [number, number][],
): void {
  cgsRows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  insertRowsBatched({
    db,
    table: "contact_group_sources",
    columns: "contact_id, group_id",
    rows: filterMissingCgsRows(cgsRows, loadExistingCgsByGroup(db, sourceId)),
    ignoreConflicts: true,
  });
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

/**
 * Finds the source row for a scan type and label, creating it on first
 * sight and refreshing its scan time and owner identity either way.
 */
function upsertSource(
  db: ReturnType<typeof getWapeDb>,
  options: {
    type: "primary" | "oneoff";
    label: string;
    ownerPhone?: string | null;
    ownerLid?: string | null;
    now: number;
  },
): number {
  const ownerPhone = storedOwnerPhone(options.ownerPhone);
  const ownerLid = normalizeStoredOwnerLid(options.ownerLid);
  const existingSource = db
    .query(`SELECT id FROM sources WHERE type = ? AND label = ?`)
    .get(options.type, options.label) as { id: number } | null;

  if (existingSource) {
    db.run(
      `UPDATE sources SET scanned_at = ?, owner_phone = COALESCE(?, owner_phone), owner_lid = COALESCE(?, owner_lid) WHERE id = ?`,
      [options.now, ownerPhone, ownerLid, existingSource.id],
    );
    return existingSource.id;
  }

  db.run(
    `INSERT INTO sources (type, label, owner_phone, owner_lid, scanned_at) VALUES (?, ?, ?, ?, ?)`,
    [options.type, options.label, ownerPhone, ownerLid, options.now],
  );
  return (db.query(`SELECT last_insert_rowid() as id`).get() as { id: number })
    .id;
}

/**
 * Upserts every scanned group under one source and returns each group
 * JID mapped to its row id in the store.
 */
function upsertGroupsByJid(
  db: ReturnType<typeof getWapeDb>,
  sourceId: number,
  groups: {
    jid: string;
    subject: string;
    communityName: string | null;
    groupType?: number | null;
    participantCount?: number | null;
  }[],
  now: number,
): Map<string, number> {
  const insertGroupStmt = db.prepare(GROUP_UPSERT_SQL);
  const getGroupStmt = db.prepare(
    "SELECT id FROM groups WHERE source_id = ? AND jid = ?",
  );
  const groupIdByJid = new Map<string, number>();

  for (const group of groups) {
    const participantCount = sanitizeParticipantCount(group.participantCount);
    insertGroupStmt.run(
      sourceId,
      group.jid,
      group.subject,
      group.communityName ?? null,
      group.groupType ?? null,
      participantCount,
      participantCount !== null ? now : null,
    );
    const gRow = getGroupStmt.get(sourceId, group.jid) as { id: number };
    groupIdByJid.set(group.jid, gRow.id);
  }
  return groupIdByJid;
}

/**
 * Normalizes every scanned group's phones into staged rows keyed by the
 * caller's group key (its JID, or its WhatsApp row id), plus the
 * deduplicated phone set for contact insertion.
 */
function stagePhoneRows<G extends { phones: string[] }, K>(
  groups: G[],
  keyOf: (group: G) => K,
): { rows: { key: K; phone: string }[]; uniquePhones: Set<string> } {
  const rows: { key: K; phone: string }[] = [];
  const uniquePhones = new Set<string>();
  for (const group of groups) {
    for (const rawPhone of group.phones) {
      const normalized = normalizeNigerianPhoneNumber(rawPhone);
      if (normalized) {
        rows.push({ key: keyOf(group), phone: normalized });
        uniquePhones.add(normalized);
      }
    }
  }
  return { rows, uniquePhones };
}

/**
 * Stages contact-group link rows from phone and group lookups, skipping
 * pairs whose contact or group did not resolve.
 */
function stageContactGroupRows<K>(
  rows: { key: K; phone: string }[],
  contactIdByPhone: Map<string, number>,
  groupIdByKey: Map<K, number>,
): [number, number][] {
  const cgsRows: [number, number][] = [];
  for (const row of rows) {
    const contactId = contactIdByPhone.get(row.phone);
    const groupId = groupIdByKey.get(row.key);
    if (contactId !== undefined && groupId !== undefined) {
      cgsRows.push([contactId, groupId]);
    }
  }
  return cgsRows;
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
    sourceId = upsertSource(db, {
      type: options.type,
      label: options.label,
      ownerPhone: options.ownerPhone,
      ownerLid: options.ownerLid,
      now,
    });

    // Rows are staged in JS and written with batched inserts (see
    // syncRoomsBatchToStore for the same pattern).
    const groupIdByJid = upsertGroupsByJid(db, sourceId, options.groups, now);
    const { rows: provRows, uniquePhones } = stagePhoneRows(
      options.groups,
      (group) => group.jid,
    );

    const newlyInsertedPhones = insertMissingContacts(db, uniquePhones, now);
    const contactIdByPhone = getContactIdsByPhone(db, uniquePhones);
    recordPhoneContributions(db, options.groups, newlyInsertedPhones, now);

    const cgsRows = stageContactGroupRows(
      provRows,
      contactIdByPhone,
      groupIdByJid,
    );
    writeContactGroupSources(db, sourceId, cgsRows);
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
  groupType?: number | null;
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
    const { rows: contactRows, uniquePhones } = stagePhoneRows(
      options.provenanceGroups,
      (group) => group.jidRowId,
    );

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
    const sourceId = upsertSource(db, {
      type: options.scanType,
      label: options.sourceLabel,
      ownerPhone: options.ownerPhone,
      ownerLid: options.ownerLid,
      now,
    });

    // 4. Upsert groups and map WhatsApp JID row IDs to SQLite group IDs in JS
    const groupIdByJid = upsertGroupsByJid(
      db,
      sourceId,
      options.provenanceGroups,
      now,
    );
    const groupIdByJidRowId = new Map<number, number>();
    for (const g of options.provenanceGroups) {
      const groupId = groupIdByJid.get(g.jid);
      if (groupId !== undefined) {
        groupIdByJidRowId.set(g.jidRowId, groupId);
      }
    }

    // 5. Connect contacts to group provenance. Rows are sorted by the
    // (contact_id, group_id) primary key so inserts land sequentially
    // instead of at random B-tree positions.
    const cgsRows = stageContactGroupRows(
      contactRows,
      contactIdByPhone,
      groupIdByJidRowId,
    );
    writeContactGroupSources(db, sourceId, cgsRows);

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
        if (!roomJidSet.has(row.key)) continue;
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
      insertRowsBatched({
        db,
        table: "list_contacts",
        columns: "list_id, contact_id",
        rows: missingContactIds.map((contactId) => [list.id, contactId]),
        ignoreConflicts: true,
      });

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
