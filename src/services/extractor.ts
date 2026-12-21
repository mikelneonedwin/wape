import type { AppDatabase } from "../db";
import {
  normalizeNigerianPhoneNumber,
  normalizeOwnerPhoneNumber,
  normalizeWhatsAppOwnerLid,
} from "./phone";
import { saveRoom, type Room } from "./wape-store";
import {
  countBurst,
  hashMessageText,
  normalizeMessageTemplate,
  type SenderBurst,
} from "./spam";
import { parseDateRange, type ExportFilterOptions } from "./chat-exporter";
import {
  chunkRoundRobin,
  runWorkerChunks,
  workerCpuCount,
  workerDbPath,
} from "./worker-runner";

export interface GroupSummary {
  jidRowId: number;
  jidString: string;
  subject: string;
  groupType: number;
  communityName: string | null;
  participantCount: number;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  isSubgroup?: boolean;
  isStandalone?: boolean;
}

export interface CommunityGroupLike {
  subject: string;
  communityName: string | null;
  participantCount?: number;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  groupType?: number;
}

export function isCommunityRootGroup(group: CommunityGroupLike): boolean {
  return group.isCommunityRoot ?? group.groupType === 1;
}

export function isCommunityAnnouncementGroup(
  group: CommunityGroupLike,
): boolean {
  return group.isAnnouncement ?? group.groupType === 3;
}

/**
 * A community is stored twice: its root chat, which only lists the members you
 * can see, and its announcement group, which lists the whole community. For
 * display, keep one entry per community: the root supplies the community's
 * name and the announcement supplies its member count, and the duplicate
 * announcement row is dropped when the root is present.
 */
export function collapseCommunityGroups<T extends CommunityGroupLike>(
  items: T[],
): T[] {
  const announcementByCommunity = new Map<string, T>();
  const rootCommunityNames = new Set<string>();
  for (const item of items) {
    if (isCommunityRootGroup(item)) {
      rootCommunityNames.add(item.communityName ?? item.subject);
    }
    if (!isCommunityAnnouncementGroup(item) || !item.communityName) continue;
    const existing = announcementByCommunity.get(item.communityName);
    if (
      !existing ||
      (item.participantCount ?? 0) > (existing.participantCount ?? 0)
    ) {
      announcementByCommunity.set(item.communityName, item);
    }
  }

  const result: T[] = [];
  for (const item of items) {
    if (isCommunityRootGroup(item)) {
      const announcement = announcementByCommunity.get(
        item.communityName ?? item.subject,
      );
      if (!announcement) {
        result.push(item);
        continue;
      }
      const withFullCount = { ...item };
      withFullCount.participantCount = announcement.participantCount;
      result.push(withFullCount);
      continue;
    }
    if (
      isCommunityAnnouncementGroup(item) &&
      item.communityName &&
      rootCommunityNames.has(item.communityName)
    ) {
      continue;
    }
    result.push(item);
  }
  return result;
}

export interface CommunitySummary {
  jidRowId: number;
  jidString: string;
  subject: string;
  memberCount: number;
}

/**
 * Lists communities by their full-membership announcement group. The
 * announcement supplies the identity and member count, while the community's
 * root chat supplies the displayed name.
 */
export async function fetchCommunities(
  db: AppDatabase,
): Promise<CommunitySummary[]> {
  const groupRows = db.$client
    .query<CommunityGroupRow, []>(
      `SELECT jid_row_id as jidRowId, subject, group_type as groupType
       FROM chat
       WHERE subject IS NOT NULL AND subject != ''`,
    )
    .all();
  const { rootMap, g3ParentMap } = resolveCommunityNameMaps(db, groupRows);

  const rootJidBySubject = new Map<string, number>();
  for (const [jidRowId, subject] of rootMap) {
    const key = subject.trim().toLowerCase();
    if (!rootJidBySubject.has(key)) rootJidBySubject.set(key, jidRowId);
  }

  const rows = db.$client
    .query<
      {
        jidRowId: number;
        jidUser: string | null;
        jidServer: string | null;
        jidRawString: string | null;
        subject: string | null;
        memberCount: number;
      },
      []
    >(
      `SELECT
         c.jid_row_id as jidRowId,
         j.user as jidUser,
         j.server as jidServer,
         j.raw_string as jidRawString,
         c.subject,
         count(gpu._id) as memberCount
       FROM chat c
       LEFT JOIN jid j ON c.jid_row_id = j._id
       LEFT JOIN group_participant_user gpu ON c.jid_row_id = gpu.group_jid_row_id
       WHERE c.group_type = 3
         AND c.subject IS NOT NULL AND c.subject != ''
       GROUP BY c.jid_row_id, j.user, j.server, j.raw_string, c.subject
       ORDER BY memberCount DESC, c.subject COLLATE NOCASE ASC`,
    )
    .all();

  const communities: CommunitySummary[] = [];
  for (const row of rows) {
    if (row.jidRowId === null || !row.subject) continue;
    const parentName = (g3ParentMap.get(row.jidRowId) ?? row.subject).trim();
    const rootJidRowId = rootJidBySubject.get(parentName.toLowerCase());

    communities.push({
      jidRowId: row.jidRowId,
      jidString:
        row.jidRawString ??
        (row.jidUser && row.jidServer
          ? `${row.jidUser}@${row.jidServer}`
          : `${row.jidRowId}`),
      subject:
        rootJidRowId !== undefined
          ? rootMap.get(rootJidRowId)!.trim()
          : row.subject.trim(),
      memberCount: row.memberCount,
    });
  }
  return communities;
}

interface CommunityGroupRow {
  jidRowId: number | null;
  subject: string | null;
  groupType: number | null;
}

interface CommunityNameMaps {
  rootMap: Map<number, string>;
  directParentMap: Map<number, string>;
  g3ParentMap: Map<number, string>;
}

/**
 * Resolves the community names shared by a community's root chat and its
 * announcement group. The root subject is the community's actual name, and
 * `g3ParentMap` keys each announcement group's JID row to that name.
 */
function resolveCommunityNameMaps(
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

export async function fetchAllGroups(
  db: AppDatabase,
  options?: { includeZeroParticipants?: boolean },
): Promise<GroupSummary[]> {
  // 1. Query group chats and JIDs directly without scanning/joining all participant rows
  const groupRows = db.$client
    .query<
      {
        jidRowId: number;
        jidUser: string | null;
        jidServer: string | null;
        jidRawString: string | null;
        subject: string | null;
        groupType: number | null;
      },
      []
    >(
      `SELECT
         c.jid_row_id as jidRowId,
         j.user as jidUser,
         j.server as jidServer,
         j.raw_string as jidRawString,
         c.subject,
         c.group_type as groupType
       FROM chat c
       LEFT JOIN jid j ON c.jid_row_id = j._id
       WHERE c.subject IS NOT NULL AND c.subject != ''`,
    )
    .all();

  const { rootMap, directParentMap, g3ParentMap } = resolveCommunityNameMaps(
    db,
    groupRows,
  );

  // 5. Batch query participant memberships with raw SQL to determine counts & community containment
  const allParticipantRows = db.$client
    .query<{ groupJidRowId: number; userJidRowId: number }, []>(
      `SELECT group_jid_row_id as groupJidRowId, user_jid_row_id as userJidRowId
       FROM group_participant_user`,
    )
    .all();

  const groupParticipantsMap = new Map<number, number[]>();
  const communityParticipantsMap = new Map<string, Set<number>>();

  for (const p of allParticipantRows) {
    let gList = groupParticipantsMap.get(p.groupJidRowId);
    if (!gList) {
      gList = [];
      groupParticipantsMap.set(p.groupJidRowId, gList);
    }
    gList.push(p.userJidRowId);

    // Register participants to community if group is a community root or announcement group
    let commName: string | null = null;
    if (rootMap.has(p.groupJidRowId)) {
      commName = rootMap.get(p.groupJidRowId)!;
    } else if (g3ParentMap.has(p.groupJidRowId)) {
      commName = g3ParentMap.get(p.groupJidRowId)!;
    }

    if (commName) {
      let cSet = communityParticipantsMap.get(commName);
      if (!cSet) {
        cSet = new Set<number>();
        communityParticipantsMap.set(commName, cSet);
      }
      cSet.add(p.userJidRowId);
    }
  }

  // Reverse index (user -> communities) so containment scoring counts
  // overlaps in one pass per group; ties keep earliest-inserted community.
  const communityOrder = new Map<string, number>();
  const userCommunitiesMap = new Map<number, Set<string>>();
  for (const [commName, members] of communityParticipantsMap.entries()) {
    communityOrder.set(commName, communityOrder.size);
    for (const userJidRowId of members) {
      let comms = userCommunitiesMap.get(userJidRowId);
      if (!comms) {
        comms = new Set<string>();
        userCommunitiesMap.set(userJidRowId, comms);
      }
      comms.add(commName);
    }
  }

  const addGroupToCommunity = (
    communityName: string,
    participants: number[],
  ) => {
    let cSet = communityParticipantsMap.get(communityName);
    if (!cSet) {
      cSet = new Set<number>();
      communityParticipantsMap.set(communityName, cSet);
      communityOrder.set(communityName, communityOrder.size);
    }
    for (const userJidRowId of participants) {
      if (!cSet.has(userJidRowId)) {
        cSet.add(userJidRowId);
        let comms = userCommunitiesMap.get(userJidRowId);
        if (!comms) {
          comms = new Set<string>();
          userCommunitiesMap.set(userJidRowId, comms);
        }
        comms.add(communityName);
      }
    }
  };

  const validGroups: GroupSummary[] = [];

  for (const g of groupRows) {
    const participantCount = groupParticipantsMap.get(g.jidRowId)?.length ?? 0;
    if (
      g.jidRowId === null ||
      !g.subject ||
      (participantCount <= 0 && !options?.includeZeroParticipants)
    ) {
      continue;
    }

    const groupType = g.groupType ?? 0;
    const cleanSubject = g.subject.trim();
    let communityName: string | null = null;
    const isCommunityRoot = groupType === 1;
    const isAnnouncement = groupType === 3;
    let isSubgroup = groupType === 2 || groupType === 6;

    if (isCommunityRoot) {
      communityName = cleanSubject;
    } else if (isAnnouncement) {
      communityName = g3ParentMap.get(g.jidRowId) || cleanSubject;
    } else if (directParentMap.has(g.jidRowId)) {
      communityName = directParentMap.get(g.jidRowId)!;
      isSubgroup = true;
    } else if (groupType > 0) {
      const participants = groupParticipantsMap.get(g.jidRowId) || [];
      let bestComm: string | null = null;
      let bestScore = 0;
      let bestOrder = Infinity;

      if (participants.length > 0) {
        const overlapCounts = new Map<string, number>();
        for (const userJidRowId of participants) {
          const comms = userCommunitiesMap.get(userJidRowId);
          if (!comms) continue;
          for (const commNameKey of comms) {
            overlapCounts.set(
              commNameKey,
              (overlapCounts.get(commNameKey) ?? 0) + 1,
            );
          }
        }
        for (const [commNameKey, matches] of overlapCounts.entries()) {
          const ratio = matches / participants.length;
          if (ratio < 0.4) continue;
          const order = communityOrder.get(commNameKey) ?? Infinity;
          if (
            matches > bestScore ||
            (matches === bestScore && order < bestOrder)
          ) {
            bestScore = matches;
            bestOrder = order;
            bestComm = commNameKey;
          }
        }
      }

      communityName = bestComm;
      if (communityName) {
        isSubgroup = true;
      }
    }

    // Add subgroup participants to the community membership set
    if (communityName) {
      addGroupToCommunity(
        communityName,
        groupParticipantsMap.get(g.jidRowId) || [],
      );
    }

    const isStandalone = !communityName && (groupType === 0 || !groupType);

    const jidString =
      g.jidRawString ||
      (g.jidUser && g.jidServer
        ? `${g.jidUser}@${g.jidServer}`
        : `${g.jidRowId}`);

    validGroups.push({
      jidRowId: g.jidRowId,
      jidString,
      subject: cleanSubject,
      groupType,
      communityName,
      participantCount,
      isCommunityRoot,
      isAnnouncement,
      isSubgroup,
      isStandalone,
    });
  }

  // The root chat only lists the members you can see, while its announcement
  // group holds the whole community, so the root reports the full count too.
  const announcementCountByCommunity = new Map<string, number>();
  for (const group of validGroups) {
    if (!group.isAnnouncement || !group.communityName) continue;
    announcementCountByCommunity.set(
      group.communityName,
      Math.max(
        announcementCountByCommunity.get(group.communityName) ?? 0,
        group.participantCount,
      ),
    );
  }
  for (const group of validGroups) {
    if (!group.isCommunityRoot) continue;
    const count = announcementCountByCommunity.get(
      group.communityName ?? group.subject,
    );
    if (count !== undefined) group.participantCount = count;
  }

  // Sort groups:
  // 1. Communities first (alphabetical by communityName), Standalone at the bottom
  // 2. Within each community:
  //    - Community Root FIRST
  //    - Announcement Group SECOND
  //    - Subgroups THIRD (alphabetical by subject)
  // 3. Within Standalone Groups: alphabetical by subject
  validGroups.sort((a, b) => {
    const isCommA = Boolean(a.communityName);
    const isCommB = Boolean(b.communityName);
    if (isCommA !== isCommB) {
      return isCommA ? -1 : 1;
    }
    if (
      a.communityName &&
      b.communityName &&
      a.communityName !== b.communityName
    ) {
      return a.communityName.localeCompare(b.communityName, undefined, {
        sensitivity: "base",
      });
    }

    const typeRank = (g: GroupSummary) => {
      if (g.isCommunityRoot) return 1;
      if (g.isAnnouncement) return 2;
      if (g.isSubgroup) return 3;
      return 4;
    };

    const rankA = typeRank(a);
    const rankB = typeRank(b);
    if (rankA !== rankB) {
      return rankA - rankB;
    }

    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });

  return validGroups;
}

export interface ResolvedRoomGroupItem {
  id: string | number;
  resolvedJidString: string | null;
  resolvedJidRowId: number | null;
  subject: string;
  communityName: string | null;
  participantCount?: number;
  isMissing: boolean;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  isSubgroup?: boolean;
  isStandalone?: boolean;
  groupType?: number;
}

export interface ResolvedRoomResult {
  activeJidRowIds: number[];
  activeJidStrings: string[];
  resolvedItems: ResolvedRoomGroupItem[];
  missingCount: number;
  activeCount: number;
  hasMigrated: boolean;
}

/**
 * Resolves groups within a room against current database groups.
 * Migrates legacy numeric rowIds to globally unique WhatsApp JID strings ('...@g.us')
 * when an exact row+subject match or unique subject match is found.
 * Silently persists upgraded rooms back to ~/.wape/rooms.json.
 */
export function resolveRoomGroups(
  room: Room,
  groups?: GroupSummary[],
): ResolvedRoomResult {
  const ids: (string | number)[] = room.groupIds ?? room.groupJidRowIds ?? [];
  const names = room.groupNames ?? [];

  if (!groups || groups.length === 0) {
    const fallbackItems: ResolvedRoomGroupItem[] = ids.map((id, idx) => ({
      id,
      resolvedJidString: typeof id === "string" ? id : null,
      resolvedJidRowId: typeof id === "number" ? id : null,
      subject: names[idx] || (typeof id === "string" ? id : `JID ${id}`),
      communityName: null,
      isMissing: false,
    }));
    const activeJidRowIds = fallbackItems
      .map((i) => i.resolvedJidRowId)
      .filter((id): id is number => id !== null);
    const activeJidStrings = fallbackItems
      .map((i) => i.resolvedJidString)
      .filter((s): s is string => s !== null);

    return {
      activeJidRowIds: Array.from(new Set(activeJidRowIds)),
      activeJidStrings: Array.from(new Set(activeJidStrings)),
      resolvedItems: fallbackItems,
      missingCount: 0,
      activeCount: ids.length,
      hasMigrated: false,
    };
  }

  const groupsByJidString = new Map<string, GroupSummary>();
  const groupsByRowId = new Map<number, GroupSummary>();
  const groupsBySubject = new Map<string, GroupSummary[]>();

  for (const g of groups) {
    if (g.jidString) {
      groupsByJidString.set(g.jidString.toLowerCase(), g);
    }
    groupsByRowId.set(g.jidRowId, g);
    const cleanSub = g.subject.trim().toLowerCase();
    const list = groupsBySubject.get(cleanSub) ?? [];
    list.push(g);
    groupsBySubject.set(cleanSub, list);
  }

  let hasMigrated = false;
  const newGroupIds: (string | number)[] = [...ids];
  const newGroupNames: string[] = [...names];

  const resolvedItems: ResolvedRoomGroupItem[] = [];
  const activeJidRowIds: number[] = [];
  const activeJidStrings: string[] = [];

  for (let idx = 0; idx < ids.length; idx++) {
    const rawId = ids[idx];
    const storedName = names[idx];

    if (typeof rawId === "string") {
      const match = groupsByJidString.get(rawId.toLowerCase());
      if (match) {
        resolvedItems.push({
          id: rawId,
          resolvedJidString: match.jidString,
          resolvedJidRowId: match.jidRowId,
          subject: match.subject,
          communityName: match.communityName,
          participantCount: match.participantCount,
          isMissing: false,
          isCommunityRoot: match.isCommunityRoot,
          isAnnouncement: match.isAnnouncement,
          isSubgroup: match.isSubgroup,
          isStandalone: match.isStandalone,
          groupType: match.groupType,
        });
        activeJidRowIds.push(match.jidRowId);
        activeJidStrings.push(match.jidString);
        if (storedName !== match.subject) {
          newGroupNames[idx] = match.subject;
          hasMigrated = true;
        }
      } else {
        resolvedItems.push({
          id: rawId,
          resolvedJidString: rawId,
          resolvedJidRowId: null,
          subject: storedName || rawId,
          communityName: null,
          isMissing: true,
        });
      }
    } else if (typeof rawId === "number") {
      const rowMatch = groupsByRowId.get(rawId);
      const isRowAndSubjectMatch =
        rowMatch &&
        (!storedName ||
          rowMatch.subject.trim().toLowerCase() ===
            storedName.trim().toLowerCase());

      if (isRowAndSubjectMatch && rowMatch) {
        // Reliably resolved via exact row ID and subject match
        resolvedItems.push({
          id: rowMatch.jidString,
          resolvedJidString: rowMatch.jidString,
          resolvedJidRowId: rowMatch.jidRowId,
          subject: rowMatch.subject,
          communityName: rowMatch.communityName,
          participantCount: rowMatch.participantCount,
          isMissing: false,
          isCommunityRoot: rowMatch.isCommunityRoot,
          isAnnouncement: rowMatch.isAnnouncement,
          isSubgroup: rowMatch.isSubgroup,
          isStandalone: rowMatch.isStandalone,
          groupType: rowMatch.groupType,
        });
        activeJidRowIds.push(rowMatch.jidRowId);
        activeJidStrings.push(rowMatch.jidString);

        newGroupIds[idx] = rowMatch.jidString;
        newGroupNames[idx] = rowMatch.subject;
        hasMigrated = true;
      } else {
        // Check unique subject match
        const subjectMatches = storedName
          ? groupsBySubject.get(storedName.trim().toLowerCase())
          : undefined;

        if (
          subjectMatches &&
          subjectMatches.length === 1 &&
          subjectMatches[0]
        ) {
          // Reliably resolved via unique subject match
          const subMatch = subjectMatches[0];
          resolvedItems.push({
            id: subMatch.jidString,
            resolvedJidString: subMatch.jidString,
            resolvedJidRowId: subMatch.jidRowId,
            subject: subMatch.subject,
            communityName: subMatch.communityName,
            participantCount: subMatch.participantCount,
            isMissing: false,
            isCommunityRoot: subMatch.isCommunityRoot,
            isAnnouncement: subMatch.isAnnouncement,
            isSubgroup: subMatch.isSubgroup,
            isStandalone: subMatch.isStandalone,
            groupType: subMatch.groupType,
          });
          activeJidRowIds.push(subMatch.jidRowId);
          activeJidStrings.push(subMatch.jidString);

          newGroupIds[idx] = subMatch.jidString;
          newGroupNames[idx] = subMatch.subject;
          hasMigrated = true;
        } else if (rowMatch) {
          // Ambiguous / unreliably resolved: keep rowId as number, do not migrate ID
          resolvedItems.push({
            id: rawId,
            resolvedJidString: null,
            resolvedJidRowId: rowMatch.jidRowId,
            subject: storedName || rowMatch.subject,
            communityName: rowMatch.communityName,
            participantCount: rowMatch.participantCount,
            isMissing: false,
            isCommunityRoot: rowMatch.isCommunityRoot,
            isAnnouncement: rowMatch.isAnnouncement,
            isSubgroup: rowMatch.isSubgroup,
            isStandalone: rowMatch.isStandalone,
            groupType: rowMatch.groupType,
          });
          activeJidRowIds.push(rowMatch.jidRowId);
        } else {
          // Missing
          resolvedItems.push({
            id: rawId,
            resolvedJidString: null,
            resolvedJidRowId: null,
            subject: storedName || `JID ${rawId}`,
            communityName: null,
            isMissing: true,
          });
        }
      }
    }
  }

  if (hasMigrated) {
    room.groupIds = newGroupIds;
    room.groupJidRowIds = newGroupIds;
    room.groupNames = newGroupNames;
    saveRoom(room);
  }

  const missingCount = resolvedItems.filter((i) => i.isMissing).length;
  const activeCount = resolvedItems.length - missingCount;

  return {
    activeJidRowIds: Array.from(new Set(activeJidRowIds)),
    activeJidStrings: Array.from(new Set(activeJidStrings)),
    resolvedItems,
    missingCount,
    activeCount,
    hasMigrated,
  };
}

/**
 * The backup owner's own WhatsApp identity as recorded inside the decrypted
 * backup itself. Both values are stable across backups taken from the same
 * WhatsApp account months apart, unlike the decryption key, which rotates
 * with every backup. Either value may be missing on its own: newer backups
 * may expose only the account's LID, and a phone number change leaves the
 * LID untouched, so callers match on whichever identifier is present.
 */
export interface WhatsAppOwnerIdentity {
  phone: string | null;
  lid: string | null;
}

function ownerLidFromUserPart(userPart: string): string | null {
  return normalizeWhatsAppOwnerLid(userPart.split(":")[0] ?? userPart);
}

function parseOwnerJidValue(value: string): {
  userPart: string;
  server: string | null;
} {
  const val = String(value).trim();
  const atIndex = val.indexOf("@");
  if (atIndex === -1) {
    return { userPart: val, server: null };
  }
  return {
    userPart: val.slice(0, atIndex),
    server: val
      .slice(atIndex + 1)
      .trim()
      .toLowerCase(),
  };
}

export async function detectWhatsAppOwnerIdentity(
  db: AppDatabase,
): Promise<WhatsAppOwnerIdentity> {
  let phone: string | null = null;
  let lid: string | null = null;
  let phoneSelfRowId: number | null = null;

  const phoneFromLidRowId = (lidRowId: number): string | null => {
    try {
      const row = db.$client
        .query<{ user: string | null }, [number]>(
          `SELECT pj.user AS user
           FROM jid_map jm
           JOIN jid pj ON pj._id = jm.jid_row_id
           WHERE jm.lid_row_id = ? AND pj.server = 's.whatsapp.net'
           LIMIT 1`,
        )
        .get(lidRowId);
      return row?.user
        ? normalizeOwnerPhoneNumber(row.user.split(":")[0] ?? row.user)
        : null;
    } catch {
      // jid_map may not exist on legacy schemas
      return null;
    }
  };

  const lidRowIdFromLidUser = (lidUser: string): number | null => {
    try {
      const row = db.$client
        .query<{ _id: number }, [string]>(
          `SELECT _id FROM jid
           WHERE user = ? AND server IN ('lid', 'lid_me')
           LIMIT 1`,
        )
        .get(lidUser);
      return row?._id ?? null;
    } catch {
      return null;
    }
  };

  const applyJidValue = (value: string) => {
    const { userPart, server } = parseOwnerJidValue(value);
    if (server !== null && server.startsWith("lid")) {
      if (!lid) lid = ownerLidFromUserPart(userPart);
      if (!phone && lid) {
        const lidRowId = lidRowIdFromLidUser(lid);
        if (lidRowId !== null) phone = phoneFromLidRowId(lidRowId);
      }
      return;
    }
    if (!phone) {
      phone = normalizeOwnerPhoneNumber(userPart.split(":")[0] ?? userPart);
    }
  };

  // 1. WhatsApp JID type 11 (JID_TYPE_USER_SELF) on the phone namespace
  try {
    const selfJidRow = db.$client
      .query<{ _id: number; user: string | null }, []>(
        `SELECT _id, user FROM jid WHERE type = 11 AND server = 's.whatsapp.net' LIMIT 1`,
      )
      .get();

    if (selfJidRow?.user) {
      phoneSelfRowId = selfJidRow._id ?? null;
      phone = normalizeOwnerPhoneNumber(
        selfJidRow.user.split(":")[0] ?? selfJidRow.user,
      );
    }
  } catch {
    // Graceful fallback if type column doesn't exist
  }

  // 2. The owner's own LID rows (lid_me, or a type 11 LID JID), resolved to
  // a phone number through jid_map when the phone is unknown. A status_me
  // row also marks the owner, but its user part is not necessarily a LID,
  // so only lid-namespaced rows contribute to the LID itself.
  try {
    const selfLidRows = db.$client
      .query<{ _id: number; user: string | null; server: string | null }, []>(
        `SELECT _id, user, server FROM jid
         WHERE server IN ('lid_me', 'status_me')
           OR (type = 11 AND server IN ('lid', 'lid_me'))`,
      )
      .all();
    for (const row of selfLidRows) {
      if (!row.user) continue;
      if (!lid && row.server?.startsWith("lid")) {
        lid = ownerLidFromUserPart(row.user);
      }
      if (!phone) phone = phoneFromLidRowId(row._id);
      if (lid && phone) break;
    }
  } catch {
    // Graceful fallback if type/server columns don't exist
  }

  // 3. Reverse jid_map: the LID belonging to the type 11 phone row. Keeping
  // it lets a later backup from the same account match even after the owner
  // changes phone numbers, because the LID itself does not change.
  if (!lid && phoneSelfRowId !== null) {
    try {
      const row = db.$client
        .query<{ user: string | null }, [number]>(
          `SELECT lj.user AS user
           FROM jid_map jm
           JOIN jid lj ON lj._id = jm.lid_row_id
           WHERE jm.jid_row_id = ?
             AND lj.server IN ('lid', 'lid_me')
           LIMIT 1`,
        )
        .get(phoneSelfRowId);
      if (row?.user) lid = ownerLidFromUserPart(row.user);
    } catch {
      // jid_map or its columns may not exist on legacy schemas
    }
  }

  // 4. Props table fallback (my_jid / registration_jid). A value on the lid
  // namespace is an LID, not a phone number, so it must never be normalized
  // into a fake +number.
  try {
    const rows = db.$client
      .query<{ value: string }, []>(
        `SELECT value FROM props
         WHERE key IN ('my_jid', 'registration_jid')
         ORDER BY CASE key WHEN 'my_jid' THEN 0 ELSE 1 END`,
      )
      .all();
    for (const row of rows) {
      if (row.value) applyJidValue(row.value);
      if (phone && lid) break;
    }
  } catch {
    // Props table might not exist
  }

  // 5. Settings table fallback (backup_user_jid)
  if (!phone || !lid) {
    try {
      const row = db.$client
        .query<{ value: string }, []>(
          `SELECT value FROM settings WHERE key = 'backup_user_jid' LIMIT 1`,
        )
        .get();
      if (row?.value) applyJidValue(row.value);
    } catch {
      // Settings table might not exist
    }
  }

  return { phone, lid };
}

export async function detectWhatsAppOwnerPhone(
  db: AppDatabase,
): Promise<string | null> {
  return (await detectWhatsAppOwnerIdentity(db)).phone;
}

export function getOwnerJidRowIds(db: AppDatabase): Set<number> {
  const ownerRowIds = new Set<number>();

  // 1. WhatsApp JID type 11 (JID_TYPE_USER_SELF) or server in ('lid_me', 'status_me')
  try {
    const rows = db.$client
      .query<{ _id: number }, []>(
        `SELECT _id FROM jid WHERE type = 11 OR server IN ('lid_me', 'status_me')`,
      )
      .all();
    for (const r of rows) {
      if (r._id) ownerRowIds.add(r._id);
    }
  } catch {
    // Graceful fallback if type column doesn't exist
  }

  // 2. Props / settings fallback
  try {
    const prop = db.$client
      .query<{ value: string }, []>(
        `SELECT value FROM props WHERE key IN ('my_jid', 'registration_jid') LIMIT 1`,
      )
      .get();
    if (prop?.value) {
      const userPart = prop.value.split("@")[0] || prop.value;
      const rows = db.$client
        .query<{ _id: number }, [string]>(`SELECT _id FROM jid WHERE user = ?`)
        .all(userPart);
      for (const r of rows) {
        if (r._id) ownerRowIds.add(r._id);
      }
    }
  } catch {
    // Props or jid table may not exist in mock schema
  }

  // 3. Fallback for mock test / legacy databases where type 11 is not set:
  // If there's a jid row with Nigerian phone number, identify it as owner.
  // The Nigerian-number predicate runs in SQL (same digit rules as
  // normalizeNigerianPhoneNumber) so the whole jid table is not loaded into
  // memory just to find the first match in scan order.
  if (ownerRowIds.size === 0) {
    try {
      const firstNigerian = db.$client
        .query<{ _id: number }, []>(
          `SELECT _id FROM (
             SELECT _id,
               replace(replace(replace(replace(replace(replace(user, '+', ''), '-', ''), ' ', ''), '.', ''), '(', ''), ')', '') AS cleaned
             FROM jid
             WHERE server = 's.whatsapp.net'
           )
           WHERE cleaned NOT GLOB '*[^0-9]*'
             AND ((length(cleaned) = 13 AND substr(cleaned, 1, 3) = '234' AND substr(cleaned, 4, 1) IN ('7', '8', '9'))
               OR (length(cleaned) = 11 AND substr(cleaned, 1, 1) = '0' AND substr(cleaned, 2, 1) IN ('7', '8', '9'))
               OR (length(cleaned) = 10 AND substr(cleaned, 1, 1) IN ('7', '8', '9')))
           LIMIT 1`,
        )
        .get();
      if (firstNigerian?._id) {
        ownerRowIds.add(firstNigerian._id);
      } else {
        const firstRow = db.$client
          .query<{ _id: number }, []>(
            `SELECT _id FROM jid WHERE server = 's.whatsapp.net' LIMIT 1`,
          )
          .get();
        if (firstRow?._id) {
          ownerRowIds.add(firstRow._id);
        }
      }
    } catch {
      // JID table may not exist
    }
  }

  // 4. Default fallback when jid table doesn't exist (e.g. mock test with only group_participant_user)
  if (ownerRowIds.size === 0) {
    ownerRowIds.add(1);
  }

  return ownerRowIds;
}

function timestampToMs(timestamp: number): number {
  return timestamp > 1_000_000_000_000 ? timestamp : timestamp * 1000;
}

/**
 * Resolves the backup owner's own JID row ids using only strong self
 * signals (JID type 11, lid_me/status_me servers, or the detected owner
 * phone), expanded through jid_map so both phone and LID participant rows
 * match. Unlike getOwnerJidRowIds this never guesses an owner, because a
 * guessed join date would silently distort tenure aware ranking.
 */
async function getSelfJidRowIds(db: AppDatabase): Promise<Set<number>> {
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
function getOwnerJoinedAtByGroup(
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

/**
 * Normalizes and cleans a WhatsApp group invite link, stripping any search parameters.
 */
export function normalizeWhatsAppGroupLink(raw: string): string | null {
  const match = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/i.exec(
    raw,
  );
  if (!match || !match[1]) return null;
  return `https://chat.whatsapp.com/${match[1]}`;
}

export interface ExtractedLinkSource {
  chatRowId: number;
  jid: string | null;
  subject: string | null;
  isGroup: boolean;
  /** Earliest message timestamp (ms) carrying this link in this chat. */
  firstSeenAtMs?: number | null;
}

/**
 * Extracts all unique WhatsApp group invite links from all messages in the database
 * along with their originating chat sources (group or direct message),
 * optionally filtered by date/time and limited to the last N newest links.
 */
export async function extractWhatsAppGroupLinksWithSources(
  db: AppDatabase,
  filterOpts?: ExportFilterOptions,
): Promise<{ link: string; sources: ExtractedLinkSource[] }[]> {
  let sql = `
    SELECT 
      m.text_data as textData,
      m.chat_row_id as chatRowId,
      m.timestamp as timestamp,
      c.subject as subject,
      COALESCE(j.raw_string, (j.user || '@' || j.server)) as jid,
      j.server as server,
      c.group_type as groupType
    FROM message m
    LEFT JOIN chat c ON m.chat_row_id = c._id
    LEFT JOIN jid j ON c.jid_row_id = j._id
    WHERE m.text_data LIKE '%chat.whatsapp.com%'
  `;
  const params: (number | string)[] = [];

  if (filterOpts) {
    const { startTime, endTime } = parseDateRange(filterOpts);
    if (startTime !== undefined) {
      sql += ` AND m.timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND m.timestamp <= ?`;
      params.push(endTime);
    }
  }

  sql += ` ORDER BY m.timestamp DESC, m._id DESC`;

  type LinkMessageRow = {
    textData: string | null;
    chatRowId: number;
    timestamp: number | null;
    subject: string | null;
    jid: string | null;
    server: string | null;
    groupType: number | null;
  };

  // Rows are streamed through an iterator instead of materialized into one
  // array first, so backups with many matching messages use bounded memory
  // and the `last` limit below can stop reading early.
  let messageRowIter: Iterable<LinkMessageRow>;
  try {
    messageRowIter = db.$client
      .query(sql)
      .iterate(...params) as Iterable<LinkMessageRow>;
  } catch {
    // Fallback if joined tables or specific columns fail in non-standard/legacy schemas
    try {
      const fallbackSql = `
        SELECT 
          m.text_data as textData,
          m.chat_row_id as chatRowId,
          m.timestamp as timestamp,
          c.subject as subject,
          NULL as jid,
          NULL as server,
          c.group_type as groupType
        FROM message m
        LEFT JOIN chat c ON m.chat_row_id = c._id
        WHERE m.text_data LIKE '%chat.whatsapp.com%'
        ORDER BY m.timestamp DESC, m._id DESC
      `;
      messageRowIter = db.$client
        .query(fallbackSql)
        .iterate() as Iterable<LinkMessageRow>;
    } catch {
      const basicSql = `
        SELECT 
          text_data as textData,
          chat_row_id as chatRowId,
          timestamp as timestamp,
          NULL as subject,
          NULL as jid,
          NULL as server,
          NULL as groupType
        FROM message
        WHERE text_data LIKE '%chat.whatsapp.com%'
        ORDER BY timestamp DESC, _id DESC
      `;
      messageRowIter = db.$client
        .query(basicSql)
        .iterate() as Iterable<LinkMessageRow>;
    }
  }

  const linkMap = new Map<string, ExtractedLinkSource[]>();
  const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;

  const lastLimit = filterOpts?.last
    ? typeof filterOpts.last === "string"
      ? parseInt(filterOpts.last, 10)
      : filterOpts.last
    : undefined;

  for (const row of messageRowIter) {
    if (!row.textData) continue;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(row.textData)) !== null) {
      if (match[1]) {
        const link = `https://chat.whatsapp.com/${match[1]}`;
        const isGroup = Boolean(
          (row.jid && (row.jid.endsWith("@g.us") || row.server === "g.us")) ||
          row.groupType === 1 ||
          (row.subject && row.subject.trim().length > 0),
        );
        const firstSeenAtMs =
          row.timestamp !== null && Number.isFinite(row.timestamp)
            ? timestampToMs(row.timestamp)
            : null;
        const sourceInfo: ExtractedLinkSource = {
          chatRowId: row.chatRowId,
          jid: row.jid ?? null,
          subject: row.subject ?? null,
          isGroup,
          firstSeenAtMs,
        };

        const existingSources = linkMap.get(link);
        if (!existingSources) {
          linkMap.set(link, [sourceInfo]);
        } else {
          const alreadyPresent = existingSources.some(
            (s) =>
              (s.jid && sourceInfo.jid && s.jid === sourceInfo.jid) ||
              s.chatRowId === sourceInfo.chatRowId,
          );
          if (!alreadyPresent) {
            existingSources.push(sourceInfo);
          } else if (firstSeenAtMs !== null) {
            // Rows stream newest to oldest, so each repeat sighting of the
            // same chat is an earlier post; keep the earliest timestamp.
            for (const s of existingSources) {
              if (
                s.chatRowId === sourceInfo.chatRowId ||
                (s.jid && sourceInfo.jid && s.jid === sourceInfo.jid)
              ) {
                if (
                  s.firstSeenAtMs === null ||
                  s.firstSeenAtMs === undefined ||
                  firstSeenAtMs < s.firstSeenAtMs
                ) {
                  s.firstSeenAtMs = firstSeenAtMs;
                }
              }
            }
          }
        }

        if (
          lastLimit !== undefined &&
          lastLimit > 0 &&
          linkMap.size >= lastLimit
        ) {
          break;
        }
      }
    }
    if (lastLimit !== undefined && lastLimit > 0 && linkMap.size >= lastLimit) {
      break;
    }
  }

  const sortedLinks = Array.from(linkMap.keys()).sort((a, b) =>
    a.localeCompare(b),
  );

  return sortedLinks.map((link) => ({
    link,
    sources: linkMap.get(link) ?? [],
  }));
}

/**
 * Extracts all unique WhatsApp group invite links from all messages in the database,
 * optionally filtered by date/time and limited to the last N newest links,
 * cleaned of search parameters and sorted alphabetically.
 */
export async function extractWhatsAppGroupLinks(
  db: AppDatabase,
  filterOpts?: ExportFilterOptions,
): Promise<string[]> {
  let sql = `SELECT text_data as textData FROM message WHERE text_data LIKE '%chat.whatsapp.com%'`;
  const params: (number | string)[] = [];

  if (filterOpts) {
    const { startTime, endTime } = parseDateRange(filterOpts);
    if (startTime !== undefined) {
      sql += ` AND timestamp >= ?`;
      params.push(startTime);
    }
    if (endTime !== undefined) {
      sql += ` AND timestamp <= ?`;
      params.push(endTime);
    }
  }

  sql += ` ORDER BY timestamp DESC, _id DESC`;

  const messageRowIter = db.$client.query(sql).iterate(...params) as Iterable<{
    textData: string | null;
  }>;

  const uniqueLinks = new Set<string>();
  const linkRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;

  const lastLimit = filterOpts?.last
    ? typeof filterOpts.last === "string"
      ? parseInt(filterOpts.last, 10)
      : filterOpts.last
    : undefined;

  for (const row of messageRowIter) {
    if (!row.textData) continue;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(row.textData)) !== null) {
      if (match[1]) {
        uniqueLinks.add(`https://chat.whatsapp.com/${match[1]}`);
        if (
          lastLimit !== undefined &&
          lastLimit > 0 &&
          uniqueLinks.size >= lastLimit
        ) {
          break;
        }
      }
    }
    if (
      lastLimit !== undefined &&
      lastLimit > 0 &&
      uniqueLinks.size >= lastLimit
    ) {
      break;
    }
  }

  return Array.from(uniqueLinks).sort((a, b) => a.localeCompare(b));
}

export const MINIMUM_OBSERVATION_DAYS = 7;

/**
 * What the backup's message table can tell us about traffic. Older backups
 * lack sender/from_me/message_type columns or the message_system table, so
 * every anti-noise predicate is applied only when the schema supports it.
 */
interface MessageScanCapabilities {
  hasSender: boolean;
  hasFromMe: boolean;
  hasMessageType: boolean;
  hasMessageSystem: boolean;
}

function messageScanCapabilities(db: AppDatabase): MessageScanCapabilities {
  let columns = new Set<string>();
  try {
    columns = new Set(
      (
        db.$client.query(`PRAGMA table_info(message)`).all() as {
          name: string;
        }[]
      ).map((column) => column.name),
    );
  } catch {
    // Treat an unreadable schema as the minimal one.
  }
  const hasTable = (name: string): boolean => {
    try {
      return (
        db.$client
          .query(
            `SELECT 1 as ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
          )
          .get(name) !== null
      );
    } catch {
      return false;
    }
  };
  return {
    hasSender: columns.has("sender_jid_row_id"),
    hasFromMe: columns.has("from_me"),
    hasMessageType: columns.has("message_type"),
    hasMessageSystem: hasTable("message_system"),
  };
}

function rankMessageSelect(capabilities: MessageScanCapabilities): string {
  return `SELECT
        c.jid_row_id as groupJidRowId,
        ${capabilities.hasSender ? "m.sender_jid_row_id" : "NULL"} as senderJidRowId,
        m.text_data as textData,
        (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) as timestamp
      FROM message m
      INNER JOIN chat c ON m.chat_row_id = c._id
      ${capabilities.hasMessageSystem ? "LEFT JOIN message_system ms ON ms.message_row_id = m._id" : ""}`;
}

function rankMessageWhere(
  capabilities: MessageScanCapabilities,
  groupPlaceholders: string,
): string {
  const clauses = [
    `c.jid_row_id IN (${groupPlaceholders})`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) >= ?`,
    `(CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?`,
  ];
  // Traffic is conversation only: system rows (joins, leaves, admin
  // changes) and our own messages are not group activity.
  if (capabilities.hasFromMe) clauses.push(`m.from_me = 0`);
  if (capabilities.hasMessageType) {
    clauses.push(`(m.message_type IS NULL OR m.message_type != 7)`);
  }
  if (capabilities.hasMessageSystem) clauses.push(`ms.message_row_id IS NULL`);
  return clauses.join(" AND ");
}

export interface RankTraffic {
  /** Conversation messages in the observed window. */
  messages: number;
  /** Distinct members who posted an invite link. */
  inviteSenderCount: number;
  /** Messages that look like spam: burst repeats or invite floods. */
  spamMessages: number;
  inviteCodes: Set<string>;
}

/**
 * Scans one window of a group's message history. Only conversation counts:
 * system rows and our own messages are filtered in SQL when the backup schema
 * supports it. A sender's volume is not held against them; only messages that
 * repeat one sender's long text or flood invite links inside a short burst are
 * reported as spam, so the score can discount them.
 */
function scanRankTraffic(options: {
  db: AppDatabase;
  groupJidRowIds: number[];
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
  inviteStartSecondsByGroup: Map<number, number>;
}): Map<number, RankTraffic> {
  const {
    db,
    groupJidRowIds,
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup,
    inviteStartSecondsByGroup,
  } = options;
  const traffic = new Map<number, RankTraffic>();
  for (const groupJidRowId of groupJidRowIds) {
    traffic.set(groupJidRowId, {
      messages: 0,
      inviteSenderCount: 0,
      spamMessages: 0,
      inviteCodes: new Set(),
    });
  }
  if (groupJidRowIds.length === 0) return traffic;

  const capabilities = messageScanCapabilities(db);
  const placeholders = groupJidRowIds.map(() => "?").join(",");
  const queryStartSeconds = Math.max(
    cutoffSeconds,
    Math.min(
      nowSeconds,
      ...groupJidRowIds.map(
        (groupJidRowId) =>
          startSecondsByGroup.get(groupJidRowId) ?? cutoffSeconds,
      ),
    ),
  );
  const messageRowIter = db.$client
    .query(
      `${rankMessageSelect(capabilities)}
      WHERE ${rankMessageWhere(capabilities, placeholders)}
      ORDER BY m.timestamp ASC`,
    )
    .iterate(...groupJidRowIds, queryStartSeconds, nowSeconds) as Iterable<{
    groupJidRowId: number;
    senderJidRowId: number | null;
    textData: string | null;
    timestamp: number | null;
  }>;

  const inviteSendersByGroup = new Map<number, Set<number>>();
  const burstTrafficByGroup = new Map<number, Map<number, SenderBurst>>();

  for (const row of messageRowIter) {
    if (row.timestamp === null || !Number.isFinite(row.timestamp)) continue;
    const timestampSeconds = row.timestamp;
    const observedStartSeconds =
      startSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    const inviteStartSeconds =
      inviteStartSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
    if (timestampSeconds < inviteStartSeconds) continue;
    const isObserved = timestampSeconds >= observedStartSeconds;
    const entry = traffic.get(row.groupJidRowId);
    if (!entry) continue;

    let senderTraffic: SenderBurst | null = null;
    if (row.senderJidRowId !== null) {
      let senders = burstTrafficByGroup.get(row.groupJidRowId);
      if (!senders) {
        senders = new Map();
        burstTrafficByGroup.set(row.groupJidRowId, senders);
      }
      senderTraffic = senders.get(row.senderJidRowId) ?? null;
      if (!senderTraffic) {
        senderTraffic = { invites: null, textBursts: new Map() };
        senders.set(row.senderJidRowId, senderTraffic);
      }
    }

    if (isObserved) entry.messages++;

    if (row.textData && row.textData.includes("chat.whatsapp.com")) {
      for (const match of row.textData.matchAll(
        /chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/g,
      )) {
        if (match[1]) entry.inviteCodes.add(match[1]);
      }
      if (row.senderJidRowId !== null) {
        let senders = inviteSendersByGroup.get(row.groupJidRowId);
        if (!senders) {
          senders = new Set();
          inviteSendersByGroup.set(row.groupJidRowId, senders);
        }
        senders.add(row.senderJidRowId);
      }
      if (isObserved && senderTraffic) {
        const burst = countBurst(senderTraffic.invites, timestampSeconds);
        senderTraffic.invites = burst.state;
        if (burst.isSpam) entry.spamMessages++;
      }
    }

    // Repeating one long text is only spam when it happens in a rapid
    // burst. The same text three times over a month is normal conversation;
    // short repeats ("Lol", "❤") are chatter either way. Templates make
    // lightly edited copies (numbers, links changed) count as the same text.
    if (isObserved && senderTraffic && row.textData) {
      const template = normalizeMessageTemplate(row.textData);
      if (template.length >= 30) {
        const hash = hashMessageText(template);
        const burst = countBurst(
          senderTraffic.textBursts.get(hash),
          timestampSeconds,
        );
        senderTraffic.textBursts.set(hash, burst.state);
        if (burst.isSpam) entry.spamMessages++;
      }
    }
  }

  for (const groupJidRowId of groupJidRowIds) {
    const entry = traffic.get(groupJidRowId)!;
    entry.inviteSenderCount =
      inviteSendersByGroup.get(groupJidRowId)?.size ?? 0;
  }
  return traffic;
}

// A campaign needs the same sender and template in this many groups within a
// day. Two groups is too common for ordinary announcements; the measured
// distribution only turns into a clear blast from three upward.
const CROSS_POST_MIN_GROUPS = 3;
const CROSS_POST_WINDOW_SECONDS = 24 * 60 * 60;

interface CrossPostEntry {
  windowStart: number;
  firstGroup: number;
  firstCount: number;
  otherGroups: Map<number, number> | null;
}

/**
 * Finds senders who broadcast the same template across several groups in a
 * day. This is the shape spam campaigns take: each copy looks ordinary inside
 * one group, but the same account posting it in many groups at once is not
 * conversation. Returns spam message counts per group.
 */
function scanCrossGroupSpam(options: {
  db: AppDatabase;
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
}): Map<number, number> {
  const { db, cutoffSeconds, nowSeconds, startSecondsByGroup } = options;
  const capabilities = messageScanCapabilities(db);
  const spamByGroup = new Map<number, number>();
  if (!capabilities.hasSender) return spamByGroup;

  // A community appears twice in a backup, as a root chat and as its
  // announcement group, and the announcement group is the full record. Skip
  // the root so one community cannot count as two groups in a campaign.
  let hasChatGroupType: boolean;
  try {
    hasChatGroupType = (
      db.$client.query(`PRAGMA table_info(chat)`).all() as { name: string }[]
    ).some((column) => column.name === "group_type");
  } catch {
    hasChatGroupType = false;
  }
  const groupScope = `SELECT j._id FROM jid j JOIN chat ch ON ch.jid_row_id = j._id WHERE j.server = 'g.us'${hasChatGroupType ? " AND (ch.group_type IS NULL OR ch.group_type != 1)" : ""}`;

  const entries = new Map<string, CrossPostEntry>();
  try {
    const messageRowIter = db.$client
      .query(
        `${rankMessageSelect(capabilities)}
      WHERE ${rankMessageWhere(capabilities, groupScope)}
      ORDER BY m.timestamp ASC`,
      )
      .iterate(cutoffSeconds, nowSeconds) as Iterable<{
      groupJidRowId: number;
      senderJidRowId: number | null;
      textData: string | null;
      timestamp: number | null;
    }>;
    for (const row of messageRowIter) {
      if (row.senderJidRowId === null || !row.textData) continue;
      if (row.timestamp === null || !Number.isFinite(row.timestamp)) continue;
      const timestampSeconds = row.timestamp;
      const observedStartSeconds =
        startSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
      if (timestampSeconds < observedStartSeconds) continue;
      const template = normalizeMessageTemplate(row.textData);
      // Invite-only posts are already measured by invite diversity, and short
      // templates ("hi", "lol") would match half the room.
      if (template.length < 30 || template.startsWith("invite:")) continue;
      const key = `${row.senderJidRowId}:${hashMessageText(template)}`;
      const entry = entries.get(key);
      // Rows arrive in timestamp order, so a campaign cluster is a sliding
      // day: a lone copy weeks earlier cannot disqualify today's blast, and
      // copies spread past a day start a fresh cluster.
      if (
        !entry ||
        timestampSeconds - entry.windowStart > CROSS_POST_WINDOW_SECONDS
      ) {
        entries.set(key, {
          windowStart: timestampSeconds,
          firstGroup: row.groupJidRowId,
          firstCount: 1,
          otherGroups: null,
        });
        continue;
      }
      if (entry.otherGroups) {
        entry.otherGroups.set(
          row.groupJidRowId,
          (entry.otherGroups.get(row.groupJidRowId) ?? 0) + 1,
        );
      } else if (row.groupJidRowId !== entry.firstGroup) {
        entry.otherGroups = new Map([
          [entry.firstGroup, entry.firstCount],
          [row.groupJidRowId, 1],
        ]);
      } else {
        entry.firstCount++;
      }
    }
  } catch {
    // Backups without group chats or a jid table simply have no campaign
    // signal; the per-group measures still stand.
    return spamByGroup;
  }

  for (const entry of entries.values()) {
    if (!entry.otherGroups) continue;
    if (entry.otherGroups.size < CROSS_POST_MIN_GROUPS) continue;
    for (const [groupJidRowId, count] of entry.otherGroups) {
      spamByGroup.set(
        groupJidRowId,
        (spamByGroup.get(groupJidRowId) ?? 0) + count,
      );
    }
  }
  return spamByGroup;
}

export interface RoomGroupRank {
  groupJidRowId: number;
  subject: string;
  communityName?: string | null;
  /**
   * True when the row is the community itself, meaning its root chat or its
   * announcement group. A plain group that merely belongs to a community has
   * a communityName but neither flag.
   */
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  totalMembers: number;
  identifiableMembers?: number;
  nigerianCount: number;
  nigerianPercentage: number;
  newMembers: number;
  joinRatePerDay: number;
  newNigerianCount: number;
  newNigerianPercentage: number;
  uniqueInviteLinks: number;
  novelNigerianCount?: number;
  novelInviteLinks?: number;
  messagesPerDay: number;
  /**
   * Messages per day after the spam discount. Raw conversation volume is
   * never held against a chatty member; this only drops when burst repeats or
   * invite floods are detected.
   */
  effectiveMessagesPerDay: number;
  /** Distinct members who posted at least one invite link in the window. */
  inviteSenderCount?: number;
  /** Share of conversation messages that look like spam, from 0 to 1. */
  spamShare: number;
  /**
   * True when the backup shows the owner is no longer in the group, whether
   * they left it or were removed. The group is still listed, but it is not a
   * candidate, so the rank table shows it in the red tier with `exit` instead
   * of a score and sorts it after every group still joined.
   */
  isExited?: boolean;
  acceptanceScore: number;
  /**
   * The same score with members already saved as contacts removed from
   * audience reach. Equal to acceptanceScore when no saved corpus is given.
   */
  strictAcceptanceScore?: number;
  joinedAtMs?: number | null;
  tenureDays?: number | null;
  observationDays?: number;
}

interface GroupRankStats {
  totalMembers: number;
  identifiableMembers: number;
  nigerianCount: number;
  newMembers: number;
  newIdentifiableMembers: number;
  newNigerianCount: number;
}

export async function rankRoomGroups(
  db: AppDatabase,
  groups: {
    jidRowId: number;
    subject: string;
    communityName?: string | null;
    isCommunityRoot?: boolean;
    isAnnouncement?: boolean;
    /**
     * Chat whose participant record describes this group. A community root
     * carries only the members you can see, while its announcement group
     * carries the whole community, so the root ranks from the announcement.
     */
    statsJidRowId?: number;
  }[],
  days = 30,
  nowMs = Date.now(),
  options?: {
    noveltyByGroup?: Map<
      number,
      { novelPhones: number; novelLinks: number; novelPhoneKeys?: Set<string> }
    >;
    /**
     * Normalized phone numbers already saved as contacts. Members in this set
     * are not net-new reach, so they are discounted from the audience term.
     * The displayed Nigerian percentage stays raw.
     */
    savedPhones?: Set<string>;
  },
): Promise<RoomGroupRank[]> {
  if (groups.length === 0) return [];

  const windowDays = Math.max(1, days);
  const nowSeconds = nowMs / 1000;
  const cutoffSeconds = nowSeconds - windowDays * 24 * 60 * 60;
  const statsJidByGroup = new Map<number, number>();
  for (const group of groups) {
    statsJidByGroup.set(group.jidRowId, group.statsJidRowId ?? group.jidRowId);
  }
  const statsJidRowIds = Array.from(new Set(statsJidByGroup.values()));
  const placeholders = statsJidRowIds.map(() => "?").join(",");

  const selfJidRowIds = await getSelfJidRowIds(db);
  // A group the owner has left or been removed from still exists in the
  // backup as a chat, but it is not a candidate to join. Like tenure
  // detection, this needs a strong self signal so a guessed owner row never
  // marks someone else's group as exited.
  const exitedGroupIds =
    selfJidRowIds.size > 0
      ? getExitedGroupJids(db, statsJidRowIds)
      : new Set<number>();
  const joinedAtByGroup = getOwnerJoinedAtByGroup(
    db,
    statsJidRowIds,
    selfJidRowIds,
    nowMs,
  );
  const tenureDaysByGroup = new Map<number, number>();
  const observationDaysByGroup = new Map<number, number>();
  // Rates are never extrapolated from fewer than seven days of observation
  // when the window allows it, so a one or two day burst cannot be scaled
  // up to a full window at full weight.
  const minimumObservationDays = Math.min(MINIMUM_OBSERVATION_DAYS, windowDays);
  for (const groupJidRowId of statsJidRowIds) {
    const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
    if (joinedAtMs === undefined) {
      observationDaysByGroup.set(groupJidRowId, windowDays);
      continue;
    }
    const tenureDays = Math.max(0, (nowMs - joinedAtMs) / 86_400_000);
    tenureDaysByGroup.set(groupJidRowId, tenureDays);
    observationDaysByGroup.set(
      groupJidRowId,
      Math.min(windowDays, Math.max(minimumObservationDays, tenureDays)),
    );
  }
  const shortTenureGroupIds = statsJidRowIds.filter((groupJidRowId) => {
    const tenureDays = tenureDaysByGroup.get(groupJidRowId);
    return tenureDays !== undefined && tenureDays < windowDays;
  });

  const stats = new Map<number, GroupRankStats>();

  for (const groupJidRowId of statsJidRowIds) {
    stats.set(groupJidRowId, {
      totalMembers: 0,
      identifiableMembers: 0,
      nigerianCount: 0,
      newMembers: 0,
      newIdentifiableMembers: 0,
      newNigerianCount: 0,
    });
  }

  const observedStartSecondsByGroup = new Map<number, number>(
    statsJidRowIds.map((groupJidRowId) => {
      const tenureDays = tenureDaysByGroup.get(groupJidRowId);
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      const startSeconds =
        tenureDays !== undefined &&
        tenureDays < windowDays &&
        joinedAtMs !== undefined
          ? joinedAtMs / 1000
          : cutoffSeconds;
      return [groupJidRowId, startSeconds];
    }),
  );
  const inviteStartSecondsByGroup = observedStartSecondsByGroup;
  const parallelRank = await tryParallelRank({
    db,
    groups: statsJidRowIds.map((jidRowId) => ({ jidRowId })),
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup: observedStartSecondsByGroup,
    inviteStartSecondsByGroup,
    selfJidRowIds,
  });
  if (!parallelRank) {
    const query = `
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
  `;

    let rows: {
      groupJidRowId: number;
      userJidRowId: number;
      addTimestamp: number | null;
      phone: string | null;
    }[] = [];

    try {
      rows = db.$client.query(query).all(...statsJidRowIds) as typeof rows;
    } catch {
      const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        gpu.user_jid_row_id as userJidRowId,
        gpu.add_timestamp as addTimestamp,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      rows = db.$client
        .query(fallbackQuery)
        .all(...statsJidRowIds) as typeof rows;
    }

    for (const row of rows) {
      const groupStats = stats.get(row.groupJidRowId);
      if (!groupStats) continue;

      groupStats.totalMembers++;
      const hasPhone = row.phone !== null && row.phone.trim().length > 0;
      if (hasPhone) groupStats.identifiableMembers++;
      const isNigerian =
        hasPhone && normalizeNigerianPhoneNumber(row.phone!) !== null;
      if (isNigerian) groupStats.nigerianCount++;

      if (row.addTimestamp !== null) {
        const timestampSeconds =
          row.addTimestamp > 1000000000000
            ? row.addTimestamp / 1000
            : row.addTimestamp;
        const observedStartSeconds =
          observedStartSecondsByGroup.get(row.groupJidRowId) ?? cutoffSeconds;
        if (
          timestampSeconds >= observedStartSeconds &&
          timestampSeconds <= nowSeconds &&
          !(
            observedStartSeconds > cutoffSeconds &&
            selfJidRowIds.has(row.userJidRowId)
          )
        ) {
          groupStats.newMembers++;
          if (hasPhone) groupStats.newIdentifiableMembers++;
          if (isNigerian) groupStats.newNigerianCount++;
        }
      }
    }
  }

  const inviteLinksByGroup = new Map<number, Set<string>>();
  const messagesByGroup = new Map<number, number>();
  const inviteSenderCountByGroup = new Map<number, number>();
  const spamMessagesByGroup = new Map<number, number>();
  // Sender attribution is what makes the traffic measures honest. Backups
  // without a sender column keep the old volume behaviour rather than being
  // treated as having zero senders.
  const capabilities = messageScanCapabilities(db);

  if (parallelRank) {
    for (const row of parallelRank) {
      const groupStats = stats.get(row.groupJidRowId);
      if (groupStats) {
        groupStats.totalMembers = row.totalMembers ?? 0;
        groupStats.identifiableMembers = row.identifiableMembers ?? 0;
        groupStats.nigerianCount = row.nigerianCount ?? 0;
        groupStats.newMembers = row.newMembers ?? 0;
        groupStats.newIdentifiableMembers = row.newIdentifiableMembers ?? 0;
        groupStats.newNigerianCount = row.newNigerianCount ?? 0;
      }
      messagesByGroup.set(row.groupJidRowId, row.messageCount ?? 0);
      inviteSenderCountByGroup.set(
        row.groupJidRowId,
        row.inviteSenderCount ?? 0,
      );
      spamMessagesByGroup.set(row.groupJidRowId, row.spamMessageCount ?? 0);
      if (row.inviteCodes.length > 0) {
        inviteLinksByGroup.set(row.groupJidRowId, new Set(row.inviteCodes));
      }
    }
  } else {
    try {
      // Stream rows and apply each group's observed start in JS, matching the
      // parallel worker: groups joined mid-window only count messages and
      // invites since the owner joined. Shared group history can now include
      // messages from before the join, so the per-group bound is load-bearing.
      const scanned = scanRankTraffic({
        db,
        groupJidRowIds: statsJidRowIds,
        cutoffSeconds,
        nowSeconds,
        startSecondsByGroup: observedStartSecondsByGroup,
        inviteStartSecondsByGroup,
      });
      for (const [groupJidRowId, traffic] of scanned) {
        messagesByGroup.set(groupJidRowId, traffic.messages);
        inviteSenderCountByGroup.set(groupJidRowId, traffic.inviteSenderCount);
        spamMessagesByGroup.set(groupJidRowId, traffic.spamMessages);
        if (traffic.inviteCodes.size > 0) {
          inviteLinksByGroup.set(groupJidRowId, traffic.inviteCodes);
        }
      }
    } catch {
      // Leave message & invite counts at zero for backups without chat message tables.
    }
  }

  // When the owner recently joined, WhatsApp writes the whole existing
  // member list in one burst right after the owner's row. Those members were
  // already in the group, so they are not new joins and must not feed inflow.
  const burstPhoneKeysByGroup =
    shortTenureGroupIds.length > 0
      ? applyBurstAdjustedJoins({
          db,
          stats,
          groupJidRowIds: shortTenureGroupIds,
          joinedAtByGroup,
          nowMs,
          selfJidRowIds,
        })
      : new Map<number, Set<string>>();

  // The parallel worker already applies per-group observed starts, so this
  // message recount only runs on the sequential fallback path.
  if (!parallelRank && shortTenureGroupIds.length > 0) {
    const observedStartMsByGroup = new Map<number, number>();
    for (const groupJidRowId of shortTenureGroupIds) {
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      if (joinedAtMs !== undefined) {
        observedStartMsByGroup.set(groupJidRowId, joinedAtMs);
      }
    }

    try {
      const observedStartSecondsByGroup = new Map(
        shortTenureGroupIds.map((groupJidRowId) => [
          groupJidRowId,
          (observedStartMsByGroup.get(groupJidRowId) ?? cutoffSeconds * 1000) /
            1000,
        ]),
      );
      const scanned = scanRankTraffic({
        db,
        groupJidRowIds: shortTenureGroupIds,
        cutoffSeconds,
        nowSeconds,
        startSecondsByGroup: observedStartSecondsByGroup,
        inviteStartSecondsByGroup: observedStartSecondsByGroup,
      });
      for (const [groupJidRowId, traffic] of scanned) {
        messagesByGroup.set(groupJidRowId, traffic.messages);
        inviteSenderCountByGroup.set(groupJidRowId, traffic.inviteSenderCount);
        spamMessagesByGroup.set(groupJidRowId, traffic.spamMessages);
        inviteLinksByGroup.set(groupJidRowId, traffic.inviteCodes);
      }
    } catch {
      // Keep the full window message counts if the observed recount fails
    }
  }

  // Campaign spam is discovered across every group in the backup, then
  // charged to the groups in this room.
  if (capabilities.hasSender) {
    const crossGroupSpam = scanCrossGroupSpam({
      db,
      cutoffSeconds,
      nowSeconds,
      startSecondsByGroup: observedStartSecondsByGroup,
    });
    for (const groupJidRowId of statsJidRowIds) {
      const count = crossGroupSpam.get(groupJidRowId);
      if (!count) continue;
      spamMessagesByGroup.set(
        groupJidRowId,
        (spamMessagesByGroup.get(groupJidRowId) ?? 0) + count,
      );
    }
  }

  // Members already saved as contacts should not count as reach again. The
  // saved corpus lives in another database, so intersect it here in one query
  // for the whole room rather than one query per member.
  const savedNigerianCountByStatsJid = new Map<number, number>();
  const savedPhones = options?.savedPhones;
  if (savedPhones && savedPhones.size > 0) {
    const query = `
    SELECT
      gpu.group_jid_row_id as groupJidRowId,
      COALESCE(
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END,
        CASE WHEN pj.server = 's.whatsapp.net' THEN pj.user END
      ) as phone
    FROM group_participant_user gpu
    LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
    LEFT JOIN jid_map jm ON j._id = jm.lid_row_id
    LEFT JOIN jid pj ON jm.jid_row_id = pj._id
    WHERE gpu.group_jid_row_id IN (${placeholders})
  `;
    let rows: { groupJidRowId: number; phone: string | null }[] = [];
    try {
      rows = db.$client.query(query).all(...statsJidRowIds) as typeof rows;
    } catch {
      const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      rows = db.$client
        .query(fallbackQuery)
        .all(...statsJidRowIds) as typeof rows;
    }
    for (const row of rows) {
      if (!row.phone) continue;
      const normalized = normalizeNigerianPhoneNumber(row.phone);
      if (!normalized || !savedPhones.has(normalized)) continue;
      savedNigerianCountByStatsJid.set(
        row.groupJidRowId,
        (savedNigerianCountByStatsJid.get(row.groupJidRowId) ?? 0) + 1,
      );
    }
  }

  const ranked = groups.map((group) => {
    const statsJidRowId = statsJidByGroup.get(group.jidRowId) ?? group.jidRowId;
    const groupStats = stats.get(statsJidRowId)!;
    const memberDenominator =
      groupStats.identifiableMembers > 0
        ? groupStats.identifiableMembers
        : groupStats.totalMembers;
    const nigerianPercentage =
      memberDenominator > 0
        ? Number(
            ((groupStats.nigerianCount / memberDenominator) * 100).toFixed(1),
          )
        : 0;
    const newMemberDenominator =
      groupStats.newIdentifiableMembers > 0
        ? groupStats.newIdentifiableMembers
        : groupStats.newMembers;
    const newNigerianPercentage =
      newMemberDenominator > 0
        ? Number(
            (
              (groupStats.newNigerianCount / newMemberDenominator) *
              100
            ).toFixed(1),
          )
        : 0;

    const joinedAtMs = joinedAtByGroup.get(statsJidRowId) ?? null;
    const tenureDays = tenureDaysByGroup.get(statsJidRowId) ?? null;
    const observationDays =
      observationDaysByGroup.get(statsJidRowId) ?? windowDays;
    const uniqueInviteLinks = inviteLinksByGroup.get(statsJidRowId)?.size ?? 0;
    const novelty = options?.noveltyByGroup?.get(statsJidRowId);
    const burstPhones = burstPhoneKeysByGroup.get(statsJidRowId);
    // Novel joiners are a subset of new joiners. For a burst-corrected group,
    // drop the phones written in the roster burst before capping, so burst
    // members cannot keep credit as novel joiners. Groups without a burst keep
    // their ledger count untouched.
    const novelNigerianCount = novelty
      ? burstPhones
        ? Math.min(
            novelty.novelPhoneKeys
              ? Array.from(novelty.novelPhoneKeys).filter(
                  (phone) => !burstPhones.has(phone),
                ).length
              : novelty.novelPhones,
            groupStats.newNigerianCount,
          )
        : novelty.novelPhones
      : groupStats.newNigerianCount;
    const novelInviteLinks = novelty ? novelty.novelLinks : uniqueInviteLinks;
    const conversationMessages = messagesByGroup.get(statsJidRowId) ?? 0;
    const messagesPerDay = Number(
      (conversationMessages / observationDays).toFixed(2),
    );
    const spamShare =
      conversationMessages > 0
        ? Number(
            Math.min(
              1,
              (spamMessagesByGroup.get(statsJidRowId) ?? 0) /
                conversationMessages,
            ).toFixed(3),
          )
        : 0;

    return {
      groupJidRowId: group.jidRowId,
      subject: group.subject,
      communityName: group.communityName ?? null,
      isCommunityRoot: group.isCommunityRoot,
      isAnnouncement: group.isAnnouncement,
      totalMembers: groupStats.totalMembers,
      identifiableMembers: groupStats.identifiableMembers,
      nigerianCount: groupStats.nigerianCount,
      nigerianPercentage,
      newMembers: groupStats.newMembers,
      joinRatePerDay: Number(
        (groupStats.newMembers / observationDays).toFixed(2),
      ),
      newNigerianCount: groupStats.newNigerianCount,
      newNigerianPercentage,
      uniqueInviteLinks,
      novelNigerianCount,
      novelInviteLinks,
      messagesPerDay,
      effectiveMessagesPerDay: Number(
        (messagesPerDay * (1 - spamShare)).toFixed(2),
      ),
      inviteSenderCount: capabilities.hasSender
        ? (inviteSenderCountByGroup.get(statsJidRowId) ?? 0)
        : undefined,
      spamShare,
      isExited: exitedGroupIds.has(statsJidRowId),
      acceptanceScore: 0,
      strictAcceptanceScore: 0,
      joinedAtMs,
      tenureDays: tenureDays === null ? null : Number(tenureDays.toFixed(1)),
      observationDays: Number(observationDays.toFixed(1)),
    };
  });
  // Absolute reference scales instead of room maxima: a score has to mean the
  // same thing in every room, and one outlier group must not compress everyone
  // else. Each scale is the value that earns half of its component, chosen
  // from capacity arguments (how many people one person can actually work
  // through) rather than from the best group currently in the room.
  const reachHalfSaturation = 100;
  const flowHalfSaturation = 0.5;
  const activityHalfSaturation = 20;
  const inviteHalfSaturation = 0.2;
  const purityPrior = 25;
  const priorPurity = 0.5;
  // Recent joiners are more novel than incumbents, who have had longer to be
  // seen in other groups. The joiner novelty rate is therefore shrunk toward a
  // lower incumbent rate before it discounts the current stock.
  const noveltyPriorJoiners = 20;
  const priorNoveltyRate = 0.35;
  const flowPseudoDays = 3;
  const flowPseudoRate = 0.5;
  // A backup without sender attribution cannot tell one blaster from ten
  // sharers. Rather than silently dropping the cap, keep half the volume.
  const missingSenderDiscount = 0.5;
  const saturate = (value: number, halfSaturation: number) =>
    Math.max(0, value) / (Math.max(0, value) + halfSaturation);
  const smoothstep = (edge0: number, edge1: number, value: number) => {
    const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  const novelInvitesPerDay = (rank: (typeof ranked)[number]) => {
    const novel = rank.novelInviteLinks ?? 0;
    const diverse = rank.inviteSenderCount;
    // One sender can produce many "novel" links, so a sender count, when the
    // backup can attribute senders, caps how much invite volume is credible.
    const credible =
      diverse === undefined
        ? novel * missingSenderDiscount
        : Math.min(novel, diverse);
    return credible / rank.observationDays;
  };
  const credibleInvitesPerDay = (rank: (typeof ranked)[number]) =>
    novelInvitesPerDay(rank) * (1 - rank.spamShare);

  // Score out of 10 for WAPE's goal of adding net-new Nigerian contacts. Four
  // independent ideas rather than six overlapping ones:
  // 3.5 Audience: saturating reach of novelty-discounted Nigerian stock.
  // 4.0 Fresh inflow: exposure-shrunk novel Nigerian joins per day, times the
  //     damped share of recent joiners that are Nigerian.
  // 1.5 Liveness: saturating effective conversation.
  // 1.0 Invite reach: saturating credible invite volume.
  // The Nigerian share is a single gate with a plateau, applied once to the
  // whole score: 30% purity is a bad experience even with many Nigerians,
  // while 85% and 98% barely differ. There is no hard zero: a group with
  // hidden phones is scored at the prior with low confidence, while a group
  // observed to have no Nigerians earns almost nothing.
  for (const rank of ranked) {
    if (rank.totalMembers <= 0) {
      rank.acceptanceScore = 0;
      continue;
    }

    const statsJidRowId =
      statsJidByGroup.get(rank.groupJidRowId) ?? rank.groupJidRowId;
    const savedNigerianCount =
      savedNigerianCountByStatsJid.get(statsJidRowId) ?? 0;
    const identifiableTotal = rank.identifiableMembers ?? 0;
    const hiddenMembers = Math.max(0, rank.totalMembers - identifiableTotal);
    const purityPosterior = Math.min(
      1,
      Math.max(
        0,
        (rank.nigerianCount + purityPrior * priorPurity) /
          (identifiableTotal + purityPrior),
      ),
    );
    const noveltyRate = Math.min(
      1,
      Math.max(
        0,
        ((rank.novelNigerianCount ?? 0) +
          noveltyPriorJoiners * priorNoveltyRate) /
          (rank.newNigerianCount + noveltyPriorJoiners),
      ),
    );
    // Hidden members are expected to look like the group's posterior, so they
    // contribute their expected count instead of nothing. The normal score
    // credits the whole expected pool; the strict score first removes members
    // whose numbers are already saved as contacts.
    const expectedNigerianCount =
      rank.nigerianCount + hiddenMembers * purityPosterior;
    const strictNigerianCount =
      Math.max(0, rank.nigerianCount - savedNigerianCount) +
      hiddenMembers * purityPosterior;
    const novelStock = expectedNigerianCount * noveltyRate;
    const strictNovelStock = strictNigerianCount * noveltyRate;
    const incomingPrior = Math.max(5, Math.min(25, windowDays * 0.7));
    const incomingPurityPosterior = Math.min(
      1,
      Math.max(
        0,
        (rank.newNigerianCount + incomingPrior * priorPurity) /
          (rank.newMembers + incomingPrior),
      ),
    );
    const shrunkNovelPerDay =
      ((rank.novelNigerianCount ?? 0) + flowPseudoDays * flowPseudoRate) /
      (rank.observationDays + flowPseudoDays);

    const purityGate = smoothstep(0.35, 0.85, purityPosterior);
    const audience = saturate(novelStock, reachHalfSaturation);
    const strictAudience = saturate(strictNovelStock, reachHalfSaturation);
    const inflow =
      saturate(shrunkNovelPerDay, flowHalfSaturation) * incomingPurityPosterior;
    const liveness = saturate(
      rank.effectiveMessagesPerDay,
      activityHalfSaturation,
    );
    const inviteReach = saturate(
      credibleInvitesPerDay(rank),
      inviteHalfSaturation,
    );
    const supportScore = inflow * 4.0 + liveness * 1.5 + inviteReach * 1.0;

    const rawScore = purityGate * (audience * 3.5 + supportScore);
    const strictRawScore = purityGate * (strictAudience * 3.5 + supportScore);

    rank.acceptanceScore = Number.isFinite(rawScore)
      ? Number(Math.min(10, Math.max(0, rawScore)).toFixed(1))
      : 0;
    rank.strictAcceptanceScore = Number.isFinite(strictRawScore)
      ? Number(Math.min(10, Math.max(0, strictRawScore)).toFixed(1))
      : 0;
  }

  return ranked.sort((a, b) => {
    if (b.acceptanceScore !== a.acceptanceScore) {
      return b.acceptanceScore - a.acceptanceScore;
    }
    if (b.totalMembers !== a.totalMembers) {
      return b.totalMembers - a.totalMembers;
    }
    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });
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
function applyBurstAdjustedJoins(options: {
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

/**
 * A community appears twice in a backup: the community root chat, whose
 * participant list only holds the members you are allowed to see, and the
 * announcement group, which holds every member of the community. Ranking the
 * root by its own short list understates the community, so a root takes the
 * announcement group as its stats source. When a room holds both records they
 * are one community, so the root is kept as the row's identity (it is the chat
 * you can act on) and the duplicate announcement entry is dropped.
 */
export function resolveCommunityRankGroups(
  roomGroups: GroupSummary[],
  allGroups: GroupSummary[],
): (GroupSummary & { statsJidRowId?: number })[] {
  const announcementByCommunity = new Map<string, GroupSummary>();
  for (const group of allGroups) {
    if (!group.isAnnouncement || !group.communityName) continue;
    const existing = announcementByCommunity.get(group.communityName);
    if (!existing || group.participantCount > existing.participantCount) {
      announcementByCommunity.set(group.communityName, group);
    }
  }

  const byStatsSource = new Map<
    number,
    GroupSummary & { statsJidRowId?: number }
  >();
  for (const group of roomGroups) {
    const announcement = group.isCommunityRoot
      ? announcementByCommunity.get(group.communityName ?? group.subject)
      : undefined;
    const statsJidRowId =
      announcement && announcement.jidRowId !== group.jidRowId
        ? announcement.jidRowId
        : undefined;
    const statsSource = statsJidRowId ?? group.jidRowId;
    const existing = byStatsSource.get(statsSource);
    if (!existing || (!existing.isCommunityRoot && group.isCommunityRoot)) {
      byStatsSource.set(
        statsSource,
        statsJidRowId ? { ...group, statsJidRowId } : group,
      );
    }
  }
  return Array.from(byStatsSource.values());
}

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
  // (group_type = 1 or participation_status = 1) - these are containers, not exited chats
  try {
    const communityRoots = db.$client
      .query<{ jidRowId: number }, number[]>(
        `SELECT jid_row_id as jidRowId 
         FROM chat 
         WHERE (group_type = 1 OR participation_status = 1) 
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
  // a) Legacy/mock status: participation_status = 3 (when owner is absent from group_participant_user)
  try {
    const legacyStatusRows = db.$client
      .query<{ jidRowId: number }, number[]>(
        `SELECT jid_row_id as jidRowId 
         FROM chat 
         WHERE participation_status = 3 
           AND jid_row_id IN (${placeholders})`,
      )
      .all(...groupJidRowIds);
    for (const r of legacyStatusRows) {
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

async function tryParallelGroupChunks<T>(
  db: AppDatabase,
  jids: number[],
  minGroups: number,
  requestForChunk: (chunk: number[]) => Record<string, unknown>,
): Promise<T[] | null> {
  const dbPath = workerDbPath(db);
  if (!dbPath || jids.length < minGroups) return null;
  const chunks = chunkRoundRobin(jids, Math.min(workerCpuCount(), jids.length));
  const results = await runWorkerChunks(dbPath, chunks.map(requestForChunk));
  if (!results) return null;
  return results.flat() as T[];
}

// Worker results are validated before use: a malformed row must fall back
// to the sequential query rather than silently zero out real counts.
function rowsHaveNumericFields(rows: object[], fields: string[]): boolean {
  return rows.every((row) =>
    fields.every(
      (field) => typeof (row as Record<string, unknown>)[field] === "number",
    ),
  );
}

interface ParallelRankRow {
  groupJidRowId: number;
  totalMembers: number;
  identifiableMembers: number;
  nigerianCount: number;
  newMembers: number;
  newIdentifiableMembers: number;
  newNigerianCount: number;
  messageCount: number;
  inviteSenderCount: number;
  spamMessageCount: number;
  inviteCodes: string[];
}

async function tryParallelRank(options: {
  db: AppDatabase;
  groups: { jidRowId: number }[];
  cutoffSeconds: number;
  nowSeconds: number;
  startSecondsByGroup: Map<number, number>;
  inviteStartSecondsByGroup: Map<number, number>;
  selfJidRowIds: Set<number>;
}): Promise<ParallelRankRow[] | null> {
  const {
    db,
    groups,
    cutoffSeconds,
    nowSeconds,
    startSecondsByGroup,
    inviteStartSecondsByGroup,
    selfJidRowIds,
  } = options;
  const selfIds = Array.from(selfJidRowIds);
  const rows = await tryParallelGroupChunks<ParallelRankRow>(
    db,
    groups.map((g) => g.jidRowId),
    32,
    (chunk) => ({
      kind: "rank-chunk",
      jids: chunk,
      cutoffSeconds,
      nowSeconds,
      groupStarts: chunk.map((jid) => ({
        jid,
        startSeconds: startSecondsByGroup.get(jid) ?? cutoffSeconds,
        inviteStartSeconds: inviteStartSecondsByGroup.get(jid) ?? cutoffSeconds,
      })),
      selfJidRowIds: selfIds,
    }),
  );
  if (
    !rows ||
    !rowsHaveNumericFields(rows, [
      "groupJidRowId",
      "totalMembers",
      "identifiableMembers",
      "nigerianCount",
      "newMembers",
      "newIdentifiableMembers",
      "newNigerianCount",
      "messageCount",
      "inviteSenderCount",
      "spamMessageCount",
    ]) ||
    !rows.every((row) => Array.isArray(row.inviteCodes))
  ) {
    return null;
  }
  return rows;
}
