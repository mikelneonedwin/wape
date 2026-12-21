import type { AppDatabase } from "../../db";
import { normalizeNigerianPhoneNumber } from "../phone";
import { getExitedGroupJids } from "./exits";
import { timestampToMs } from "./internal";
import { detectWhatsAppOwnerPhone } from "./owner";

/**
 * Resolves the backup owner's own JID row ids using only strong self
 * signals (JID type 11, lid_me/status_me servers, or the detected owner
 * phone), expanded through jid_map so both phone and LID participant rows
 * match. Unlike getOwnerJidRowIds this never guesses an owner, because a
 * guessed join date would silently distort tenure aware ranking.
 */
export async function getSelfJidRowIds(db: AppDatabase): Promise<Set<number>> {
  const selfRowIds = new Set<number>();

  try {
    const rows = db.$client
      .query<{ _id: number }, []>(
        `SELECT _id FROM jid WHERE type = 11 OR server IN ('lid_me', 'status_me')`,
      )
      .all();
    for (const row of rows) {
      if (row._id) selfRowIds.add(row._id);
    }
  } catch {
    // Graceful fallback if type column doesn't exist
  }

  try {
    const ownerPhone = await detectWhatsAppOwnerPhone(db);
    if (ownerPhone) {
      const digits = ownerPhone.replace(/\D/g, "");
      const variants = new Set<string>([digits, `+${digits}`]);
      if (digits.startsWith("234") && digits.length === 13) {
        variants.add(digits.slice(3));
        variants.add(`0${digits.slice(3)}`);
      }
      if (digits.startsWith("0") && digits.length === 11) {
        variants.add(digits.slice(1));
      }
      for (const variant of variants) {
        const rows = db.$client
          .query<{ _id: number }, [string]>(
            `SELECT _id FROM jid WHERE server = 's.whatsapp.net' AND user = ?`,
          )
          .all(variant);
        for (const row of rows) {
          if (row._id) selfRowIds.add(row._id);
        }
      }
    }
  } catch {
    // Owner phone lookup is best effort for tenure detection
  }

  if (selfRowIds.size === 0) return selfRowIds;

  try {
    const ids = Array.from(selfRowIds);
    const placeholders = ids.map(() => "?").join(",");
    const rows = db.$client
      .query<{ lidRowId: number; jidRowId: number }, number[]>(
        `SELECT lid_row_id as lidRowId, jid_row_id as jidRowId
         FROM jid_map
         WHERE lid_row_id IN (${placeholders}) OR jid_row_id IN (${placeholders})`,
      )
      .all(...ids, ...ids);
    for (const row of rows) {
      if (row.lidRowId) selfRowIds.add(row.lidRowId);
      if (row.jidRowId) selfRowIds.add(row.jidRowId);
    }
  } catch {
    // JID map may not exist in older backups
  }

  return selfRowIds;
}

/**
 * Returns the exact time the owner joined each group, taken from the
 * owner's own group_participant_user.add_timestamp row, in milliseconds.
 * Groups without a usable owner row or timestamp are omitted.
 */
export function getOwnerJoinedAtByGroup(
  db: AppDatabase,
  groupJidRowIds: number[],
  selfRowIds: Set<number>,
  nowMs: number,
): Map<number, number> {
  const joinedAtByGroup = new Map<number, number>();
  if (groupJidRowIds.length === 0) {
    return joinedAtByGroup;
  }

  if (selfRowIds.size > 0) {
    try {
      const selfIds = Array.from(selfRowIds);
      const selfPlaceholders = selfIds.map(() => "?").join(",");
      const groupPlaceholders = groupJidRowIds.map(() => "?").join(",");
      const rows = db.$client
        .query<
          {
            groupJidRowId: number;
            addTimestamp: number | null;
          },
          number[]
        >(
          `SELECT group_jid_row_id as groupJidRowId, add_timestamp as addTimestamp
           FROM group_participant_user
           WHERE user_jid_row_id IN (${selfPlaceholders})
             AND group_jid_row_id IN (${groupPlaceholders})`,
        )
        .all(...selfIds, ...groupJidRowIds);

      for (const row of rows) {
        if (row.addTimestamp === null || !Number.isFinite(row.addTimestamp)) {
          continue;
        }
        if (row.addTimestamp <= 0) continue;
        const joinedAtMs = timestampToMs(row.addTimestamp);
        if (!Number.isFinite(joinedAtMs) || joinedAtMs > nowMs) continue;
        const existing = joinedAtByGroup.get(row.groupJidRowId);
        if (existing === undefined || joinedAtMs < existing) {
          joinedAtByGroup.set(row.groupJidRowId, joinedAtMs);
        }
      }
    } catch {
      // Leave join times unknown so ranking falls back to the full window
    }
  }

  // Some linked community groups keep no owner row in group_participant_user,
  // but WhatsApp still records a "you joined" system message. Use the latest
  // such join as the membership start when the participant row is missing and
  // nothing says the group was left.
  const missingJoinGroupIds = groupJidRowIds.filter(
    (groupJidRowId) => !joinedAtByGroup.has(groupJidRowId),
  );
  const exitedGroupIds =
    selfRowIds.size > 0
      ? getExitedGroupJids(db, missingJoinGroupIds)
      : new Set<number>();
  const joinFallbackGroupIds = missingJoinGroupIds.filter(
    (groupJidRowId) => !exitedGroupIds.has(groupJidRowId),
  );
  if (joinFallbackGroupIds.length > 0) {
    try {
      const missingPlaceholders = joinFallbackGroupIds.map(() => "?").join(",");
      const joinRows = db.$client
        .query<{ groupJidRowId: number; joinedAt: number | null }, number[]>(
          `SELECT c.jid_row_id as groupJidRowId, max(m.timestamp) as joinedAt
           FROM message_system_group msg
           JOIN message m ON m._id = msg.message_row_id
           JOIN chat c ON c._id = m.chat_row_id
           WHERE msg.is_me_joined = 1
             AND c.jid_row_id IN (${missingPlaceholders})
           GROUP BY c.jid_row_id`,
        )
        .all(...joinFallbackGroupIds);
      for (const row of joinRows) {
        if (row.joinedAt === null || !Number.isFinite(row.joinedAt)) continue;
        const joinedAtMs = timestampToMs(row.joinedAt);
        if (
          !Number.isFinite(joinedAtMs) ||
          joinedAtMs <= 0 ||
          joinedAtMs > nowMs
        ) {
          continue;
        }
        joinedAtByGroup.set(row.groupJidRowId, joinedAtMs);
      }
    } catch {
      // Older backups may not record join system messages.
    }
  }

  return joinedAtByGroup;
}

export interface GroupRankStats {
  totalMembers: number;
  identifiableMembers: number;
  nigerianCount: number;
  newMembers: number;
  newIdentifiableMembers: number;
  newNigerianCount: number;
}

/**
 * The gap that ends a roster burst. When the owner joins a group, WhatsApp
 * writes every existing member row in one tight run, usually within a couple
 * of seconds. Two seconds keeps a slow write together without swallowing real
 * joins, which are typically minutes apart.
 */
const ROSTER_BURST_GAP_MS = 2_000;
/**
 * How soon after the owner's join the first member row must land for the run
 * to count as a roster burst. A first row much later is a real join.
 */
const ROSTER_BURST_START_MS = 60_000;

/**
 * Recounts joins for groups the owner joined recently, starting after the
 * roster burst instead of at the join itself. Members written in the burst
 * were already in the group: they stay in the member totals but are not new
 * joins, and their rows do not feed the inflow term. Returns the normalized
 * phones written in each detected burst so joiner novelty can drop them too.
 */
export function applyBurstAdjustedJoins(options: {
  db: AppDatabase;
  stats: Map<number, GroupRankStats>;
  groupJidRowIds: number[];
  joinedAtByGroup: Map<number, number>;
  nowMs: number;
  selfJidRowIds: Set<number>;
}): Map<number, Set<string>> {
  const { db, stats, groupJidRowIds, joinedAtByGroup, nowMs, selfJidRowIds } =
    options;
  const placeholders = groupJidRowIds.map(() => "?").join(",");
  type ParticipantRow = {
    groupJidRowId: number;
    userJidRowId: number;
    addTimestamp: number | null;
    phone: string | null;
  };
  const mainQuery = `
    SELECT
      gpu.group_jid_row_id as groupJidRowId,
      gpu.user_jid_row_id as userJidRowId,
      gpu.add_timestamp as addTimestamp,
      COALESCE(
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
        CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
      ) as phone
    FROM group_participant_user gpu
    LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
    LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
    LEFT JOIN jid pj ON jm.jid_row_id = pj._id
    WHERE gpu.group_jid_row_id IN (${placeholders})
    ORDER BY gpu.group_jid_row_id, gpu.add_timestamp
  `;
  const fallbackQuery = `
    SELECT
      gpu.group_jid_row_id as groupJidRowId,
      gpu.user_jid_row_id as userJidRowId,
      gpu.add_timestamp as addTimestamp,
      CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
    FROM group_participant_user gpu
    LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
    WHERE gpu.group_jid_row_id IN (${placeholders})
    ORDER BY gpu.group_jid_row_id, gpu.add_timestamp
  `;

  const membersByGroup = new Map<
    number,
    { joinedAtMs: number; phone: string | null }[]
  >();
  try {
    let rows: Iterable<ParticipantRow>;
    try {
      rows = db.$client
        .query(mainQuery)
        .iterate(...groupJidRowIds) as Iterable<ParticipantRow>;
    } catch {
      rows = db.$client
        .query(fallbackQuery)
        .iterate(...groupJidRowIds) as Iterable<ParticipantRow>;
    }
    for (const row of rows) {
      if (selfJidRowIds.has(row.userJidRowId)) continue;
      if (row.addTimestamp === null || !Number.isFinite(row.addTimestamp)) {
        continue;
      }
      const ownerJoinedAtMs = joinedAtByGroup.get(row.groupJidRowId);
      if (ownerJoinedAtMs === undefined) continue;
      const memberJoinedAtMs = timestampToMs(row.addTimestamp);
      if (memberJoinedAtMs < ownerJoinedAtMs || memberJoinedAtMs > nowMs) {
        continue;
      }
      const members = membersByGroup.get(row.groupJidRowId);
      if (members) {
        members.push({ joinedAtMs: memberJoinedAtMs, phone: row.phone });
      } else {
        membersByGroup.set(row.groupJidRowId, [
          { joinedAtMs: memberJoinedAtMs, phone: row.phone },
        ]);
      }
    }
  } catch {
    // Keep the counts from the main scan if the participant rows are unreadable.
    return new Map();
  }

  const burstPhoneKeysByGroup = new Map<number, Set<string>>();
  for (const [groupJidRowId, members] of membersByGroup) {
    const groupStats = stats.get(groupJidRowId);
    const ownerJoinedAtMs = joinedAtByGroup.get(groupJidRowId);
    if (!groupStats || ownerJoinedAtMs === undefined) continue;
    members.sort((a, b) => a.joinedAtMs - b.joinedAtMs);
    const batchTimes: number[] = [];
    for (const member of members) {
      if (
        batchTimes.length === 0 ||
        batchTimes[batchTimes.length - 1] !== member.joinedAtMs
      ) {
        batchTimes.push(member.joinedAtMs);
      }
    }
    let burstEndMs = ownerJoinedAtMs;
    if (
      batchTimes.length > 0 &&
      batchTimes[0]! - ownerJoinedAtMs <= ROSTER_BURST_START_MS
    ) {
      burstEndMs = batchTimes[0]!;
      for (let i = 1; i < batchTimes.length; i++) {
        if (batchTimes[i]! - batchTimes[i - 1]! > ROSTER_BURST_GAP_MS) break;
        burstEndMs = batchTimes[i]!;
      }
    }
    let newMembers = 0;
    let newIdentifiableMembers = 0;
    let newNigerianCount = 0;
    for (const member of members) {
      if (member.joinedAtMs <= burstEndMs) continue;
      newMembers++;
      if (member.phone !== null && member.phone.trim().length > 0) {
        newIdentifiableMembers++;
        if (normalizeNigerianPhoneNumber(member.phone) !== null) {
          newNigerianCount++;
        }
      }
    }
    groupStats.newMembers = newMembers;
    groupStats.newIdentifiableMembers = newIdentifiableMembers;
    groupStats.newNigerianCount = newNigerianCount;
    if (burstEndMs > ownerJoinedAtMs) {
      const burstPhones = new Set<string>();
      for (const member of members) {
        if (member.joinedAtMs > burstEndMs) break;
        if (member.phone === null) continue;
        const normalized = normalizeNigerianPhoneNumber(member.phone);
        if (normalized) burstPhones.add(normalized);
      }
      burstPhoneKeysByGroup.set(groupJidRowId, burstPhones);
    }
  }
  return burstPhoneKeysByGroup;
}
