import { getRoomGroupIds } from "../store/room-group-keys";
import type { AppDatabase } from "../../db";
import type { Room } from "../store/config";
import { saveRoom } from "../store/rooms";
import type { GroupSummary } from "./communities";
import {
  buildAnnouncementByCommunity,
  resolveCommunityNameMaps,
} from "./community-names";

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
  for (const [communityName, announcement] of buildAnnouncementByCommunity(
    validGroups,
  )) {
    announcementCountByCommunity.set(
      communityName,
      announcement.participantCount,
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
  const ids: (string | number)[] = getRoomGroupIds(room);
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
