import type { AppDatabase } from "../../db";
import { normalizeNigerianPhoneNumber } from "../phone";
import { timestampToMs } from "./internal";

export interface GroupProvenanceExtraction {
  uniqueNigerianNumbers: Set<string>;
  groupPhonesMap: Map<number, Set<string>>;
  /** Like groupPhonesMap, but only current participants, without past leavers. */
  groupCurrentPhonesMap: Map<number, Set<string>>;
  /** jidRowId -> normalized phone -> earliest member join timestamp (ms). */
  groupPhoneFirstSeenMs: Map<number, Map<string, number>>;
}

function recordGroupPhoneFirstSeen(
  groupPhoneFirstSeenMs: Map<number, Map<string, number>>,
  groupJidRowId: number,
  phone: string,
  addTimestamp: number | null,
): void {
  if (addTimestamp === null || !Number.isFinite(addTimestamp)) return;
  const joinedAtMs = timestampToMs(addTimestamp);
  if (!Number.isFinite(joinedAtMs)) return;
  const firstSeen = groupPhoneFirstSeenMs.get(groupJidRowId);
  if (!firstSeen) return;
  const existing = firstSeen.get(phone);
  if (existing === undefined || joinedAtMs < existing) {
    firstSeen.set(phone, joinedAtMs);
  }
}

export async function extractNigerianNumbersWithGroupMapping(
  db: AppDatabase,
  groupJidRowIds: number[],
): Promise<GroupProvenanceExtraction> {
  if (groupJidRowIds.length === 0) {
    return {
      uniqueNigerianNumbers: new Set<string>(),
      groupPhonesMap: new Map<number, Set<string>>(),
      groupCurrentPhonesMap: new Map<number, Set<string>>(),
      groupPhoneFirstSeenMs: new Map<number, Map<string, number>>(),
    };
  }

  const uniqueNigerianNumbers = new Set<string>();
  const groupPhonesMap = new Map<number, Set<string>>();
  const groupCurrentPhonesMap = new Map<number, Set<string>>();
  const groupPhoneFirstSeenMs = new Map<number, Map<string, number>>();

  for (const id of groupJidRowIds) {
    groupPhonesMap.set(id, new Set<string>());
    groupCurrentPhonesMap.set(id, new Set<string>());
    groupPhoneFirstSeenMs.set(id, new Map<string, number>());
  }

  const sqliteDb = db.$client;

  if (groupJidRowIds.length > 0) {
    const placeholders = groupJidRowIds.map(() => "?").join(",");
    const query = `
      SELECT 
        gpu.group_jid_row_id as groupJidRowId,
        COALESCE(
          CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
          CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
        ) as phone,
        gpu.add_timestamp as addTimestamp,
        0 as isPast
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
      LEFT JOIN jid pj ON jm.jid_row_id = pj._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
        AND (j.server = 's.whatsapp.net' OR pj.server = 's.whatsapp.net')

      UNION ALL

      SELECT 
        gpu.group_jid_row_id as groupJidRowId,
        COALESCE(
          CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
          CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
        ) as phone,
        NULL as addTimestamp,
        1 as isPast
      FROM group_past_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
      LEFT JOIN jid pj ON jm.jid_row_id = pj._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
        AND (j.server = 's.whatsapp.net' OR pj.server = 's.whatsapp.net')
    `;

    try {
      const rows = sqliteDb
        .query(query)
        .all(...groupJidRowIds, ...groupJidRowIds) as {
        groupJidRowId: number;
        phone: string | null;
        addTimestamp: number | null;
        isPast: number;
      }[];

      for (const row of rows) {
        if (!row.phone) continue;
        const normalized = normalizeNigerianPhoneNumber(row.phone);
        if (normalized) {
          uniqueNigerianNumbers.add(normalized);
          const gSet = groupPhonesMap.get(row.groupJidRowId);
          if (gSet) {
            gSet.add(normalized);
          }
          if (row.isPast === 0) {
            groupCurrentPhonesMap.get(row.groupJidRowId)?.add(normalized);
          }
          recordGroupPhoneFirstSeen(
            groupPhoneFirstSeenMs,
            row.groupJidRowId,
            normalized,
            row.addTimestamp,
          );
        }
      }
    } catch {
      // Graceful fallback if group_past_participant_user or other tables are not fully present in older databases
      // We will run the query without the UNION ALL
      const fallbackQuery = `
        SELECT 
          gpu.group_jid_row_id as groupJidRowId,
          j.user as user,
          j.server as server,
          pj.user as phoneUser,
          pj.server as phoneServer,
          gpu.add_timestamp as addTimestamp
        FROM group_participant_user gpu
        LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
        LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
        LEFT JOIN jid pj ON jm.jid_row_id = pj._id
        WHERE gpu.group_jid_row_id IN (${placeholders})
      `;
      try {
        const rows = sqliteDb.query(fallbackQuery).all(...groupJidRowIds) as {
          groupJidRowId: number;
          user: string | null;
          server: string | null;
          phoneUser: string | null;
          phoneServer: string | null;
          addTimestamp: number | null;
        }[];
        for (const row of rows) {
          let candidateNumber: string | null = null;
          if (row.server === "s.whatsapp.net" && row.user) {
            candidateNumber = row.user;
          } else if (row.phoneServer === "s.whatsapp.net" && row.phoneUser) {
            candidateNumber = row.phoneUser;
          }

          if (candidateNumber) {
            const normalized = normalizeNigerianPhoneNumber(candidateNumber);
            if (normalized) {
              uniqueNigerianNumbers.add(normalized);
              let gSet = groupPhonesMap.get(row.groupJidRowId);
              if (!gSet) {
                gSet = new Set<string>();
                groupPhonesMap.set(row.groupJidRowId, gSet);
              }
              gSet.add(normalized);
              groupCurrentPhonesMap.get(row.groupJidRowId)?.add(normalized);
              recordGroupPhoneFirstSeen(
                groupPhoneFirstSeenMs,
                row.groupJidRowId,
                normalized,
                row.addTimestamp,
              );
            }
          }
        }
      } catch (err) {
        console.error("Extraction fallback query failed:", err);
      }
    }
  }

  return {
    uniqueNigerianNumbers,
    groupPhonesMap,
    groupCurrentPhonesMap,
    groupPhoneFirstSeenMs,
  };
}

export async function extractNigerianNumbersFromGroups(
  db: AppDatabase,
  groupJidRowIds: number[],
): Promise<Set<string>> {
  const result = await extractNigerianNumbersWithGroupMapping(
    db,
    groupJidRowIds,
  );
  return result.uniqueNigerianNumbers;
}
