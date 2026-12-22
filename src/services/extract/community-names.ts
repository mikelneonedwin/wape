import type { AppDatabase } from "../../db";

export interface CommunityGroupRow {
  jidRowId: number | null;
  subject: string | null;
  groupType: number | null;
}

export interface CommunityNameMaps {
  rootMap: Map<number, string>;
  directParentMap: Map<number, string>;
  g3ParentMap: Map<number, string>;
}

/**
 * Resolves the community names shared by a community's root chat and its
 * announcement group. The root subject is the community's actual name, and
 * `g3ParentMap` keys each announcement group's JID row to that name.
 */
export function resolveCommunityNameMaps(
  db: AppDatabase,
  groupRows: CommunityGroupRow[],
): CommunityNameMaps {
  const rootRows = db.$client
    .query<CommunityGroupRow, []>(
      `SELECT jid_row_id as jidRowId, subject, group_type as groupType
       FROM chat
       WHERE group_type = 1 AND subject IS NOT NULL AND subject != ''`,
    )
    .all();

  const rootMap = new Map<number, string>();
  for (const root of rootRows) {
    if (root.jidRowId !== null && root.subject) {
      rootMap.set(root.jidRowId, root.subject.trim());
    }
  }

  const directParentMap = new Map<number, string>();
  try {
    const nodeRows = db.$client
      .query<
        {
          subgroupJidRowId: number;
          parentJidRowId: number;
          parentSubject: string | null;
        },
        []
      >(
        `SELECT
           n2.group_jid_row_id as subgroupJidRowId,
           n1.group_jid_row_id as parentJidRowId,
           COALESCE(n1.group_subject, c1.subject) as parentSubject
         FROM message_system_with_group_nodes n2
         JOIN message_system_with_group_nodes n1
           ON n2.message_row_id = n1.message_row_id AND n1.group_node_type = 1
         LEFT JOIN chat c1 ON n1.group_jid_row_id = c1.jid_row_id
         WHERE n2.group_node_type IN (2, 4)`,
      )
      .all();

    for (const n of nodeRows) {
      const pName = n.parentSubject || rootMap.get(n.parentJidRowId);
      if (pName && n.subgroupJidRowId !== n.parentJidRowId) {
        directParentMap.set(n.subgroupJidRowId, pName.trim());
      }
    }
  } catch {
    // Graceful fallback if table is not present
  }

  try {
    const chatNodeRows = db.$client
      .query<
        {
          childJidRowId: number;
          parentJidRowId: number;
          parentSubject: string | null;
        },
        []
      >(
        `SELECT
           c_msg.jid_row_id as childJidRowId,
           gn.group_jid_row_id as parentJidRowId,
           COALESCE(c_parent.subject, gn.group_subject) as parentSubject
         FROM message_system_with_group_nodes gn
         JOIN message m ON gn.message_row_id = m._id
         JOIN chat c_msg ON m.chat_row_id = c_msg._id
         LEFT JOIN chat c_parent ON gn.group_jid_row_id = c_parent.jid_row_id
         WHERE c_msg.jid_row_id != gn.group_jid_row_id
           AND (c_parent.group_type = 1 OR gn.group_node_type = 1)`,
      )
      .all();

    for (const n of chatNodeRows) {
      const pName = n.parentSubject || rootMap.get(n.parentJidRowId);
      if (
        pName &&
        n.childJidRowId !== n.parentJidRowId &&
        !directParentMap.has(n.childJidRowId)
      ) {
        directParentMap.set(n.childJidRowId, pName.trim());
      }
    }
  } catch {
    // Graceful fallback if table is not present
  }

  const g3ParentMap = new Map<number, string>();
  const sortedRoots = Array.from(rootMap.values()).sort(
    (a, b) => b.length - a.length,
  );

  for (const g of groupRows) {
    if (g.groupType === 3 && g.subject && g.jidRowId !== null) {
      const direct = directParentMap.get(g.jidRowId);
      if (direct) {
        g3ParentMap.set(g.jidRowId, direct);
      } else {
        let matched: string | null = null;
        const s3 = g.subject.trim().toLowerCase();

        // 1. Exact match against root community name
        for (const [, rSubj] of rootMap.entries()) {
          if (s3 === rSubj.toLowerCase()) {
            matched = rSubj;
            break;
          }
        }

        // 2. Normalized prefix/suffix match (prioritizing longest candidate names)
        if (!matched) {
          const cleanS3 = s3
            .replace(
              /\s*(announcements?|updates?|broadcast|official)\s*/gi,
              " ",
            )
            .trim();
          if (cleanS3.length >= 4) {
            for (const rSubj of sortedRoots) {
              const sr = rSubj.toLowerCase();
              if (
                cleanS3 === sr ||
                s3.startsWith(sr) ||
                cleanS3.startsWith(sr) ||
                (sr.length >= 5 && sr.startsWith(cleanS3))
              ) {
                matched = rSubj;
                break;
              }
            }
          }
        }

        g3ParentMap.set(g.jidRowId, matched || g.subject.trim());
      }
    }
  }

  return { rootMap, directParentMap, g3ParentMap };
}

/**
 * The announcement-group row for each community: the group holding the
 * full membership, so its participant count is the community's real size.
 * When several announcement rows name the same community, the one with
 * the largest count wins.
 */
export interface AnnouncementGroupLike {
  communityName: string | null;
  participantCount?: number;
  isAnnouncement?: boolean;
  groupType?: number;
}

export function isAnnouncementGroupLike(item: AnnouncementGroupLike): boolean {
  return item.isAnnouncement ?? item.groupType === 3;
}

export function buildAnnouncementByCommunity<T extends AnnouncementGroupLike>(
  items: Iterable<T>,
): Map<string, T> {
  const byCommunity = new Map<string, T>();
  for (const item of items) {
    const isAnnouncement = isAnnouncementGroupLike(item);
    if (!isAnnouncement || !item.communityName) continue;
    const existing = byCommunity.get(item.communityName);
    if (
      !existing ||
      (item.participantCount ?? 0) > (existing.participantCount ?? 0)
    ) {
      byCommunity.set(item.communityName, item);
    }
  }
  return byCommunity;
}
