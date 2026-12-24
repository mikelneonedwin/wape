import type { AppDatabase } from "../../db";
import { getOwnerJidRowIds } from "./owner";

/**
 * Detects which group JID row IDs have been exited by the account owner.
 * Ensures active groups where the owner is an active participant in group_participant_user
 * or an active admin/member are never flagged as exited.
 */
export function getExitedGroupJids(
  db: AppDatabase,
  groupJidRowIds: number[],
): Set<number> {
  const exited = new Set<number>();
  if (groupJidRowIds.length === 0) return exited;
  const placeholders = groupJidRowIds.map(() => "?").join(",");

  const ownerJidRowIds = getOwnerJidRowIds(db);
  const activeJids = new Set<number>();

  // 1. Identify groups where owner is currently in group_participant_user
  if (ownerJidRowIds.size > 0) {
    const ownerIds = Array.from(ownerJidRowIds);
    const ownerPlaceholders = ownerIds.map(() => "?").join(",");
    try {
      const activeRows = db.$client
        .query<{ groupJidRowId: number }, number[]>(
          `SELECT DISTINCT group_jid_row_id as groupJidRowId 
           FROM group_participant_user 
           WHERE user_jid_row_id IN (${ownerPlaceholders}) 
             AND group_jid_row_id IN (${placeholders})`,
        )
        .all(...ownerIds, ...groupJidRowIds);
      for (const r of activeRows) {
        if (r.groupJidRowId) activeJids.add(r.groupJidRowId);
      }
    } catch {
      // Graceful fallback
    }
  }

  // 2. Identify groups where chat indicates community parent roots
  // (group_type = 1) - these are containers, not exited chats.
  // Do not match participation_status = 1 here: on non-root chats, WhatsApp
  // uses participation_status = 1 for groups the owner has left or been
  // removed from.
  try {
    const communityRoots = db.$client
      .query<{ jidRowId: number }, number[]>(
        `SELECT jid_row_id as jidRowId 
         FROM chat 
         WHERE group_type = 1 
           AND jid_row_id IN (${placeholders})`,
      )
      .all(...groupJidRowIds);
    for (const r of communityRoots) {
      if (r.jidRowId) activeJids.add(r.jidRowId);
    }
  } catch {
    // Graceful fallback
  }

  // 3. For any group that is NOT active (owner is not in group_participant_user):
  // Check if there is an exit indicator:
  // a) participation_status = 1 on a non-root chat (WhatsApp's non-member status),
  //    or legacy/mock status: participation_status = 3 (when owner is absent
  //    from group_participant_user)
  try {
    const exitedStatusRows = db.$client
      .query<{ jidRowId: number }, number[]>(
        `SELECT jid_row_id as jidRowId 
         FROM chat 
         WHERE (
           participation_status = 3
           OR (participation_status = 1 AND COALESCE(group_type, 0) != 1)
         )
           AND jid_row_id IN (${placeholders})`,
      )
      .all(...groupJidRowIds);
    for (const r of exitedStatusRows) {
      if (r.jidRowId && !activeJids.has(r.jidRowId)) {
        exited.add(r.jidRowId);
      }
    }
  } catch {
    // Graceful fallback
  }

  // b) message_system action_type = 5 (when owner is absent from group_participant_user)
  // Resolved in two steps: action_type=5 rows are rare, so collect their
  // chat ids first and look those chats up by primary key. The previous
  // single join planned from the group list instead and probed every
  // message of every group in the backup.
  try {
    const sysChatRows = db.$client
      .query<{ chatRowId: number }, []>(
        `SELECT DISTINCT m.chat_row_id as chatRowId
         FROM message_system ms
         JOIN message m ON ms.message_row_id = m._id
         WHERE ms.action_type = 5`,
      )
      .all();
    if (sysChatRows.length > 0) {
      const wantedJids = new Set(groupJidRowIds);
      const chatRowIds = sysChatRows.map((r) => r.chatRowId);
      for (let i = 0; i < chatRowIds.length; i += 500) {
        const chunk = chatRowIds.slice(i, i + 500);
        const chunkPlaceholders = chunk.map(() => "?").join(",");
        const jidRows = db.$client
          .query<{ jidRowId: number }, number[]>(
            `SELECT DISTINCT jid_row_id as jidRowId FROM chat WHERE _id IN (${chunkPlaceholders})`,
          )
          .all(...chunk);
        for (const r of jidRows) {
          if (
            r.jidRowId &&
            wantedJids.has(r.jidRowId) &&
            !activeJids.has(r.jidRowId)
          ) {
            exited.add(r.jidRowId);
          }
        }
      }
    }
  } catch {
    // Graceful fallback
  }

  // c) group_past_participant_user contains owner
  if (ownerJidRowIds.size > 0) {
    const ownerIds = Array.from(ownerJidRowIds);
    const ownerPlaceholders = ownerIds.map(() => "?").join(",");
    try {
      const pastRows = db.$client
        .query<{ groupJidRowId: number }, number[]>(
          `SELECT DISTINCT group_jid_row_id as groupJidRowId 
           FROM group_past_participant_user 
           WHERE user_jid_row_id IN (${ownerPlaceholders}) 
             AND group_jid_row_id IN (${placeholders})`,
        )
        .all(...ownerIds, ...groupJidRowIds);
      for (const r of pastRows) {
        if (r.groupJidRowId && !activeJids.has(r.groupJidRowId)) {
          exited.add(r.groupJidRowId);
        }
      }
    } catch {
      // Graceful fallback
    }
  }

  return exited;
}
