import type { AppDatabase } from "../db";
import {
  normalizeNigerianPhoneNumber,
  normalizeOwnerPhoneNumber,
  normalizeWhatsAppOwnerLid,
} from "./phone";
import { saveRoom, type Room } from "./wape-store";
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

export interface CommunitySummary {
  jidRowId: number;
  jidString: string;
  subject: string;
  memberCount: number;
}

/**
 * Resolves the parent Community name for a given group chat based on its group_type,
 * direct node relationships, and participant containment in community announcement groups.
 */
export async function fetchCommunities(
  db: AppDatabase,
): Promise<CommunitySummary[]> {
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
       LEFT JOIN community_chat cc ON cc.chat_row_id = c._id
       WHERE c.group_type = 3
         AND c.subject IS NOT NULL AND c.subject != ''
         AND (cc.closed IS NULL OR cc.closed = 0)
       GROUP BY c.jid_row_id, j.user, j.server, j.raw_string, c.subject
       ORDER BY memberCount DESC, c.subject COLLATE NOCASE ASC`,
    )
    .all();

  return rows
    .filter((row) => row.jidRowId !== null && row.subject)
    .map((row) => ({
      jidRowId: row.jidRowId,
      jidString:
        row.jidRawString ??
        (row.jidUser && row.jidServer
          ? `${row.jidUser}@${row.jidServer}`
          : `${row.jidRowId}`),
      subject: row.subject!.trim(),
      memberCount: row.memberCount,
    }));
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

  // 2. Query community parent root chats (group_type = 1)
  const rootRows = db.$client
    .query<
      {
        jidRowId: number | null;
        subject: string | null;
        groupType: number | null;
      },
      []
    >(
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

  // 3. Query direct parent links from message_system_with_group_nodes if table is present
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

  // 4. Map announcement groups (group_type = 3) to their parent community
  const g3ParentMap = new Map<number, string>();
  const sortedRoots = Array.from(rootMap.values()).sort(
    (a, b) => b.length - a.length,
  );

  for (const g of groupRows) {
    if (g.groupType === 3 && g.subject) {
      const direct =
        g.jidRowId !== null ? directParentMap.get(g.jidRowId) : undefined;
      if (direct) {
        g3ParentMap.set(g.jidRowId!, direct);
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

        g3ParentMap.set(g.jidRowId!, matched || g.subject.trim());
      }
    }
  }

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
  if (groupJidRowIds.length === 0 || selfRowIds.size === 0) {
    return joinedAtByGroup;
  }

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

  return joinedAtByGroup;
}

export interface GroupProvenanceExtraction {
  uniqueNigerianNumbers: Set<string>;
  groupPhonesMap: Map<number, Set<string>>;
}

export async function extractNigerianNumbersWithGroupMapping(
  db: AppDatabase,
  groupJidRowIds: number[],
): Promise<GroupProvenanceExtraction> {
  if (groupJidRowIds.length === 0) {
    return {
      uniqueNigerianNumbers: new Set<string>(),
      groupPhonesMap: new Map<number, Set<string>>(),
    };
  }

  const uniqueNigerianNumbers = new Set<string>();
  const groupPhonesMap = new Map<number, Set<string>>();

  for (const id of groupJidRowIds) {
    groupPhonesMap.set(id, new Set<string>());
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
        ) as phone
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
        ) as phone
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
          pj.server as phoneServer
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
            }
          }
        }
      } catch (err) {
        console.error("Extraction fallback query failed:", err);
      }
    }
  }

  return { uniqueNigerianNumbers, groupPhonesMap };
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
        const sourceInfo: ExtractedLinkSource = {
          chatRowId: row.chatRowId,
          jid: row.jid ?? null,
          subject: row.subject ?? null,
          isGroup,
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

export interface GroupDemographics {
  groupJidRowId: number;
  subject: string;
  communityName: string | null;
  totalMembers: number;
  nigerianCount: number;
  nonNigerianCount: number;
  unmappedCount: number;
  nonNigerianPercentage: number;
  isFlagged: boolean;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  isSubgroup?: boolean;
  isStandalone?: boolean;
}

export const MINIMUM_OBSERVATION_DAYS = 7;

export interface RoomGroupRank {
  groupJidRowId: number;
  subject: string;
  totalMembers: number;
  nigerianCount: number;
  nigerianPercentage: number;
  newMembers: number;
  joinRatePerDay: number;
  newNigerianCount: number;
  newNigerianPercentage: number;
  uniqueInviteLinks: number;
  messagesPerDay: number;
  acceptanceScore: number;
  joinedAtMs?: number | null;
  tenureDays?: number | null;
  observationDays?: number;
}

export async function rankRoomGroups(
  db: AppDatabase,
  groups: {
    jidRowId: number;
    subject: string;
  }[],
  days = 30,
  nowMs = Date.now(),
): Promise<RoomGroupRank[]> {
  if (groups.length === 0) return [];

  const windowDays = Math.max(1, days);
  const nowSeconds = nowMs / 1000;
  const cutoffSeconds = nowSeconds - windowDays * 24 * 60 * 60;
  const groupJidRowIds = groups.map((group) => group.jidRowId);
  const placeholders = groupJidRowIds.map(() => "?").join(",");

  const selfJidRowIds = await getSelfJidRowIds(db);
  const joinedAtByGroup = getOwnerJoinedAtByGroup(
    db,
    groupJidRowIds,
    selfJidRowIds,
    nowMs,
  );
  const tenureDaysByGroup = new Map<number, number>();
  const observationDaysByGroup = new Map<number, number>();
  // Rates are never extrapolated from fewer than seven days of observation
  // when the window allows it, so a one or two day burst cannot be scaled
  // up to a full window at full weight.
  const minimumObservationDays = Math.min(MINIMUM_OBSERVATION_DAYS, windowDays);
  for (const groupJidRowId of groupJidRowIds) {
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
  const shortTenureGroupIds = groupJidRowIds.filter((groupJidRowId) => {
    const tenureDays = tenureDaysByGroup.get(groupJidRowId);
    return tenureDays !== undefined && tenureDays < windowDays;
  });

  const stats = new Map<
    number,
    {
      totalMembers: number;
      nigerianCount: number;
      newMembers: number;
      newNigerianCount: number;
    }
  >();

  for (const group of groups) {
    stats.set(group.jidRowId, {
      totalMembers: 0,
      nigerianCount: 0,
      newMembers: 0,
      newNigerianCount: 0,
    });
  }

  const observedStartSecondsByGroup = new Map<number, number>(
    groupJidRowIds.map((groupJidRowId) => {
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
  const inviteStartSecondsByGroup = new Map<number, number>(
    groupJidRowIds.map((groupJidRowId) => {
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      return [groupJidRowId, joinedAtMs === undefined ? 0 : joinedAtMs / 1000];
    }),
  );
  const parallelRank = await tryParallelRank({
    db,
    groups,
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
      addTimestamp: number | null;
      phone: string | null;
    }[] = [];

    try {
      rows = db.$client.query(query).all(...groupJidRowIds) as typeof rows;
    } catch {
      const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        gpu.add_timestamp as addTimestamp,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      rows = db.$client
        .query(fallbackQuery)
        .all(...groupJidRowIds) as typeof rows;
    }

    for (const row of rows) {
      const groupStats = stats.get(row.groupJidRowId);
      if (!groupStats) continue;

      groupStats.totalMembers++;
      const isNigerian =
        row.phone !== null && normalizeNigerianPhoneNumber(row.phone) !== null;
      if (isNigerian) groupStats.nigerianCount++;

      if (row.addTimestamp !== null) {
        const timestampSeconds =
          row.addTimestamp > 1000000000000
            ? row.addTimestamp / 1000
            : row.addTimestamp;
        if (
          timestampSeconds >= cutoffSeconds &&
          timestampSeconds <= nowSeconds
        ) {
          groupStats.newMembers++;
          if (isNigerian) groupStats.newNigerianCount++;
        }
      }
    }
  }

  const inviteLinksByGroup = new Map<number, Set<string>>();
  const messagesByGroup = new Map<number, number>();
  const inviteRegex = /(?:https?:\/\/)?chat\.whatsapp\.com\/([a-zA-Z0-9_-]+)/gi;
  const collectInvites = (groupJidRowId: number, textData: string | null) => {
    if (!textData) return;
    inviteRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = inviteRegex.exec(textData)) !== null) {
      if (!match[1]) continue;
      let links = inviteLinksByGroup.get(groupJidRowId);
      if (!links) {
        links = new Set();
        inviteLinksByGroup.set(groupJidRowId, links);
      }
      links.add(match[1]);
    }
  };

  if (parallelRank) {
    for (const row of parallelRank) {
      const groupStats = stats.get(row.groupJidRowId);
      if (groupStats) {
        groupStats.totalMembers = row.totalMembers ?? 0;
        groupStats.nigerianCount = row.nigerianCount ?? 0;
        groupStats.newMembers = row.newMembers ?? 0;
        groupStats.newNigerianCount = row.newNigerianCount ?? 0;
      }
      messagesByGroup.set(row.groupJidRowId, row.messageCount ?? 0);
      if (row.inviteCodes.length > 0) {
        inviteLinksByGroup.set(row.groupJidRowId, new Set(row.inviteCodes));
      }
    }
  } else {
    try {
      const combinedRows = db.$client
        .query(
          `
      SELECT
        c.jid_row_id as groupJidRowId,
        SUM(
          CASE
            WHEN (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) >= ?
             AND (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?
            THEN 1 ELSE 0
          END
        ) as messageCount,
        GROUP_CONCAT(CASE WHEN m.text_data LIKE '%chat.whatsapp.com%' THEN m.text_data END, char(10)) as inviteTexts
      FROM message m
      INNER JOIN chat c ON m.chat_row_id = c._id
      WHERE c.jid_row_id IN (${placeholders})
      GROUP BY c.jid_row_id
    `,
        )
        .all(cutoffSeconds, nowSeconds, ...groupJidRowIds) as {
        groupJidRowId: number;
        messageCount: number;
        inviteTexts: string | null;
      }[];
      for (const row of combinedRows) {
        messagesByGroup.set(row.groupJidRowId, row.messageCount ?? 0);
        collectInvites(row.groupJidRowId, row.inviteTexts);
      }
    } catch {
      try {
        const inviteMessages = db.$client
          .query(
            `
        SELECT c.jid_row_id as groupJidRowId, m.text_data as textData
        FROM message m
        INNER JOIN chat c ON m.chat_row_id = c._id
        WHERE c.jid_row_id IN (${placeholders})
          AND m.text_data LIKE '%chat.whatsapp.com%'
      `,
          )
          .all(...groupJidRowIds) as {
          groupJidRowId: number;
          textData: string | null;
        }[];
        for (const message of inviteMessages) {
          collectInvites(message.groupJidRowId, message.textData);
        }
      } catch {
        // Leave message & invite counts at zero for backups without chat message tables.
      }
    }
  }

  // The parallel worker already applies per-group observed starts, so this
  // recount only runs on the sequential fallback path.
  if (!parallelRank && shortTenureGroupIds.length > 0) {
    const shortPlaceholders = shortTenureGroupIds.map(() => "?").join(",");
    const observedStartMsByGroup = new Map<number, number>();
    for (const groupJidRowId of shortTenureGroupIds) {
      const joinedAtMs = joinedAtByGroup.get(groupJidRowId);
      if (joinedAtMs !== undefined) {
        observedStartMsByGroup.set(groupJidRowId, joinedAtMs);
      }
    }

    try {
      const participantQuery = `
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
    WHERE gpu.group_jid_row_id IN (${shortPlaceholders})
  `;
      let participantRows: Iterable<{
        groupJidRowId: number;
        userJidRowId: number;
        addTimestamp: number | null;
        phone: string | null;
      }> = [];
      try {
        participantRows = db.$client
          .query(participantQuery)
          .iterate(...shortTenureGroupIds) as Iterable<{
          groupJidRowId: number;
          userJidRowId: number;
          addTimestamp: number | null;
          phone: string | null;
        }>;
      } catch {
        const fallbackQuery = `
      SELECT
        gpu.group_jid_row_id as groupJidRowId,
        gpu.user_jid_row_id as userJidRowId,
        gpu.add_timestamp as addTimestamp,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${shortPlaceholders})
    `;
        participantRows = db.$client
          .query(fallbackQuery)
          .iterate(...shortTenureGroupIds) as Iterable<{
          groupJidRowId: number;
          userJidRowId: number;
          addTimestamp: number | null;
          phone: string | null;
        }>;
      }

      const observedJoins = new Map<
        number,
        { newMembers: number; newNigerianCount: number }
      >();
      for (const groupJidRowId of shortTenureGroupIds) {
        observedJoins.set(groupJidRowId, {
          newMembers: 0,
          newNigerianCount: 0,
        });
      }
      for (const row of participantRows) {
        const observedStartMs = observedStartMsByGroup.get(row.groupJidRowId);
        if (observedStartMs === undefined) continue;
        if (selfJidRowIds.has(row.userJidRowId)) continue;
        if (row.addTimestamp === null || !Number.isFinite(row.addTimestamp)) {
          continue;
        }
        const joinedAtMs = timestampToMs(row.addTimestamp);
        if (joinedAtMs < observedStartMs || joinedAtMs > nowMs) continue;
        const counts = observedJoins.get(row.groupJidRowId);
        if (!counts) continue;
        counts.newMembers++;
        const isNigerian =
          row.phone !== null &&
          normalizeNigerianPhoneNumber(row.phone) !== null;
        if (isNigerian) counts.newNigerianCount++;
      }
      for (const groupJidRowId of shortTenureGroupIds) {
        const groupStats = stats.get(groupJidRowId);
        const counts = observedJoins.get(groupJidRowId);
        if (groupStats && counts) {
          groupStats.newMembers = counts.newMembers;
          groupStats.newNigerianCount = counts.newNigerianCount;
        }
      }
    } catch {
      // Keep the full window join counts if the observed recount fails
    }

    try {
      const messageRowIter = db.$client
        .query(
          `
      SELECT
        c.jid_row_id as groupJidRowId,
        m.text_data as textData,
        m.timestamp as timestamp
      FROM message m
      INNER JOIN chat c ON m.chat_row_id = c._id
      WHERE c.jid_row_id IN (${shortPlaceholders})
        AND (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) >= ?
        AND (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?
    `,
        )
        .iterate(
          ...shortTenureGroupIds,
          cutoffSeconds,
          nowSeconds,
        ) as Iterable<{
        groupJidRowId: number;
        textData: string | null;
        timestamp: number | null;
      }>;
      const observedMessages = new Map<number, number>();
      for (const groupJidRowId of shortTenureGroupIds) {
        observedMessages.set(groupJidRowId, 0);
        inviteLinksByGroup.set(groupJidRowId, new Set());
      }
      for (const row of messageRowIter) {
        const observedStartMs = observedStartMsByGroup.get(row.groupJidRowId);
        if (observedStartMs === undefined) continue;
        if (row.timestamp === null || !Number.isFinite(row.timestamp)) {
          continue;
        }
        const messageAtMs = timestampToMs(row.timestamp);
        if (messageAtMs < observedStartMs || messageAtMs > nowMs) continue;
        observedMessages.set(
          row.groupJidRowId,
          (observedMessages.get(row.groupJidRowId) ?? 0) + 1,
        );
        collectInvites(row.groupJidRowId, row.textData);
      }
      for (const groupJidRowId of shortTenureGroupIds) {
        messagesByGroup.set(
          groupJidRowId,
          observedMessages.get(groupJidRowId) ?? 0,
        );
      }
    } catch {
      // Keep the full window message counts if the observed recount fails
    }
  }

  const settledKnownTenureGroupIds = groupJidRowIds.filter(
    (groupJidRowId) =>
      joinedAtByGroup.has(groupJidRowId) &&
      !shortTenureGroupIds.includes(groupJidRowId),
  );
  if (!parallelRank && settledKnownTenureGroupIds.length > 0) {
    try {
      const settledPlaceholders = settledKnownTenureGroupIds
        .map(() => "?")
        .join(",");
      const inviteRowIter = db.$client
        .query(
          `
      SELECT
        c.jid_row_id as groupJidRowId,
        m.text_data as textData,
        m.timestamp as timestamp
      FROM message m
      INNER JOIN chat c ON m.chat_row_id = c._id
      WHERE c.jid_row_id IN (${settledPlaceholders})
        AND m.text_data LIKE '%chat.whatsapp.com%'
        AND (CASE WHEN m.timestamp > 1000000000000 THEN m.timestamp / 1000.0 ELSE m.timestamp END) <= ?
    `,
        )
        .iterate(...settledKnownTenureGroupIds, nowSeconds) as Iterable<{
        groupJidRowId: number;
        textData: string | null;
        timestamp: number | null;
      }>;
      for (const groupJidRowId of settledKnownTenureGroupIds) {
        inviteLinksByGroup.set(groupJidRowId, new Set());
      }
      for (const row of inviteRowIter) {
        const joinedAtMs = joinedAtByGroup.get(row.groupJidRowId);
        if (joinedAtMs === undefined) continue;
        if (row.timestamp === null || !Number.isFinite(row.timestamp)) {
          continue;
        }
        if (timestampToMs(row.timestamp) < joinedAtMs) continue;
        collectInvites(row.groupJidRowId, row.textData);
      }
    } catch {
      // Keep the combined invite counts if the since-join recount fails
    }
  }

  const ranked = groups.map((group) => {
    const groupStats = stats.get(group.jidRowId)!;
    const nigerianPercentage =
      groupStats.totalMembers > 0
        ? Number(
            (
              (groupStats.nigerianCount / groupStats.totalMembers) *
              100
            ).toFixed(1),
          )
        : 0;
    const newNigerianPercentage =
      groupStats.newMembers > 0
        ? Number(
            (
              (groupStats.newNigerianCount / groupStats.newMembers) *
              100
            ).toFixed(1),
          )
        : 0;

    const joinedAtMs = joinedAtByGroup.get(group.jidRowId) ?? null;
    const tenureDays = tenureDaysByGroup.get(group.jidRowId) ?? null;
    const observationDays =
      observationDaysByGroup.get(group.jidRowId) ?? windowDays;

    return {
      groupJidRowId: group.jidRowId,
      subject: group.subject,
      totalMembers: groupStats.totalMembers,
      nigerianCount: groupStats.nigerianCount,
      nigerianPercentage,
      newMembers: groupStats.newMembers,
      joinRatePerDay: Number(
        (groupStats.newMembers / observationDays).toFixed(2),
      ),
      newNigerianCount: groupStats.newNigerianCount,
      newNigerianPercentage,
      uniqueInviteLinks: inviteLinksByGroup.get(group.jidRowId)?.size ?? 0,
      messagesPerDay: Number(
        ((messagesByGroup.get(group.jidRowId) ?? 0) / observationDays).toFixed(
          2,
        ),
      ),
      acceptanceScore: 0,
      joinedAtMs,
      tenureDays: tenureDays === null ? null : Number(tenureDays.toFixed(1)),
      observationDays: Number(observationDays.toFixed(1)),
    };
  });
  const nigerianCountRef = Math.max(
    100,
    ...ranked.map((rank) => rank.nigerianCount),
  );
  const newNigeriansPerDayRef = Math.max(
    3,
    ...ranked.map((rank) => rank.newNigerianCount / rank.observationDays),
  );
  const messagesPerDayRef = Math.max(
    10,
    ...ranked.map((rank) => rank.messagesPerDay),
  );
  const windowEquivalentInvites = (rank: (typeof ranked)[number]) =>
    rank.uniqueInviteLinks * (windowDays / rank.observationDays);
  const invitesRef = Math.max(5, ...ranked.map(windowEquivalentInvites));
  const newMembersConfidencePrior = Math.max(5, Math.min(25, windowDays * 0.7));
  const membersConfidencePrior = 25;

  // Score out of 10 tailored to WAPE's goal of adding clean Nigerian contacts:
  // 2.8 Audience purity (Bayesian-damped Nigerian %, exponent 1.25)
  // 2.2 Nigerian contact yield (sub-linear vs room/floor max)
  // 2.0 Recent Nigerian join rate (sub-linear vs room/floor max)
  // 1.5 Incoming Nigerian purity (Bayesian-damped new Nigerian %)
  // 1.0 Group activity (log-scaled messages/day, gated by Nigerian ratio)
  // 0.5 Group discovery potential (log-scaled unique invites, gated by Nigerian ratio)
  // Window based components use observationDays, the time since the owner
  // joined the group capped at the requested window, so a group joined three
  // days ago is not scored as if it had thirty days to prove itself. Tenures
  // under seven days use a seven day denominator when the window allows it,
  // which shrinks very short bursts instead of extrapolating them at full
  // weight. Groups with an unknown join time, and groups joined at least
  // one window ago, keep the original window denominators.
  for (const rank of ranked) {
    if (rank.totalMembers <= 0 || rank.nigerianCount <= 0) {
      rank.acceptanceScore = 0;
      continue;
    }

    const nigerianRatio = Math.min(
      1,
      Math.max(0, rank.nigerianCount / rank.totalMembers),
    );
    const newNigerianRatio =
      rank.newMembers > 0
        ? Math.min(1, Math.max(0, rank.newNigerianCount / rank.newMembers))
        : 0;
    const purityConfidence =
      rank.totalMembers / (rank.totalMembers + membersConfidencePrior);
    const effectiveNewMembersPrior =
      rank.tenureDays === null || rank.tenureDays === undefined
        ? newMembersConfidencePrior
        : Math.max(
            2,
            Math.min(newMembersConfidencePrior, rank.observationDays * 0.7),
          );
    const newPurityConfidence =
      rank.newMembers > 0
        ? rank.newMembers / (rank.newMembers + effectiveNewMembersPrior)
        : 0;
    const nigerianYield = Math.pow(
      Math.max(0, rank.nigerianCount) / nigerianCountRef,
      0.7,
    );
    const newNigerianRate = Math.pow(
      Math.max(0, rank.newNigerianCount / rank.observationDays) /
        newNigeriansPerDayRef,
      0.65,
    );
    const activitySignal =
      (Math.log1p(Math.max(0, rank.messagesPerDay)) /
        Math.log1p(messagesPerDayRef)) *
      nigerianRatio;
    const inviteSignal =
      (Math.log1p(Math.max(0, windowEquivalentInvites(rank))) /
        Math.log1p(invitesRef)) *
      nigerianRatio;

    const rawScore =
      Math.pow(nigerianRatio, 1.25) * purityConfidence * 2.8 +
      nigerianYield * 2.2 +
      newNigerianRate * 2.0 +
      Math.pow(newNigerianRatio, 1.25) * newPurityConfidence * 1.5 +
      activitySignal * 1.0 +
      inviteSignal * 0.5;

    rank.acceptanceScore = Number.isFinite(rawScore)
      ? Number(Math.min(10, Math.max(0, rawScore)).toFixed(1))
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

/**
 * Audits group participant demographics for a set of WhatsApp groups.
 * Flags any group where the non-Nigerian contact count exceeds the specified threshold percentage of total members.
 * By default, automatically filters out groups that have been exited by the account owner.
 */
export async function auditGroupDemographics(
  db: AppDatabase,
  groups: {
    jidRowId: number;
    subject: string;
    communityName?: string | null;
    isCommunityRoot?: boolean;
    isAnnouncement?: boolean;
    isSubgroup?: boolean;
    isStandalone?: boolean;
  }[],
  thresholdPercent = 50,
  options?: { filterExited?: boolean },
): Promise<GroupDemographics[]> {
  let targetGroups = groups;
  if (options?.filterExited !== false) {
    const exitedJids = getExitedGroupJids(
      db,
      groups.map((g) => g.jidRowId),
    );
    targetGroups = groups.filter((g) => !exitedJids.has(g.jidRowId));
  }

  if (targetGroups.length === 0) return [];

  const groupStatsMap = new Map<
    number,
    {
      total: number;
      nigerian: number;
      nonNigerian: number;
      unmapped: number;
    }
  >();

  for (const g of targetGroups) {
    groupStatsMap.set(g.jidRowId, {
      total: 0,
      nigerian: 0,
      nonNigerian: 0,
      unmapped: 0,
    });
  }

  const groupJidRowIds = targetGroups.map((g) => g.jidRowId);
  const sqliteDb = db.$client;
  const placeholders = groupJidRowIds.map(() => "?").join(",");

  const parallelDemographics = await tryParallelDemographics(
    db,
    groupJidRowIds,
  );
  if (parallelDemographics) {
    for (const row of parallelDemographics) {
      const stats = groupStatsMap.get(row.groupJidRowId);
      if (!stats) continue;
      stats.total = row.total ?? 0;
      stats.nigerian = row.nigerian ?? 0;
      stats.nonNigerian = row.nonNigerian ?? 0;
      stats.unmapped = row.unmapped ?? 0;
    }
  } else {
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

    let rows: {
      groupJidRowId: number;
      phone: string | null;
    }[] = [];

    try {
      rows = sqliteDb.query(query).all(...groupJidRowIds) as typeof rows;
    } catch {
      // Fallback if jid_map is not available in legacy schema
      const fallbackQuery = `
      SELECT 
        gpu.group_jid_row_id as groupJidRowId,
        CASE WHEN j.server = 's.whatsapp.net' THEN j.user END as phone
      FROM group_participant_user gpu
      LEFT JOIN jid j ON gpu.user_jid_row_id = j._id
      WHERE gpu.group_jid_row_id IN (${placeholders})
    `;
      try {
        rows = sqliteDb
          .query(fallbackQuery)
          .all(...groupJidRowIds) as typeof rows;
      } catch (err) {
        console.error("Demographic audit query failed:", err);
      }
    }

    for (const row of rows) {
      const stats = groupStatsMap.get(row.groupJidRowId);
      if (!stats) continue;

      stats.total++;

      const candidateNumber = row.phone;
      if (candidateNumber) {
        const isNigerian =
          normalizeNigerianPhoneNumber(candidateNumber) !== null;
        if (isNigerian) {
          stats.nigerian++;
        } else {
          const digits = candidateNumber.replace(/\D/g, "");
          if (digits.length >= 7 && digits.length <= 15) {
            stats.nonNigerian++;
          } else {
            stats.unmapped++;
          }
        }
      } else {
        stats.unmapped++;
      }
    }
  }

  return targetGroups.map((g) => {
    const stats = groupStatsMap.get(g.jidRowId) ?? {
      total: 0,
      nigerian: 0,
      nonNigerian: 0,
      unmapped: 0,
    };
    const pct = stats.total > 0 ? (stats.nonNigerian / stats.total) * 100 : 0;
    const roundedPct = Number(pct.toFixed(1));

    return {
      groupJidRowId: g.jidRowId,
      subject: g.subject,
      communityName: g.communityName ?? null,
      totalMembers: stats.total,
      nigerianCount: stats.nigerian,
      nonNigerianCount: stats.nonNigerian,
      unmappedCount: stats.unmapped,
      nonNigerianPercentage: roundedPct,
      isFlagged: pct > thresholdPercent,
      isCommunityRoot: g.isCommunityRoot,
      isAnnouncement: g.isAnnouncement,
      isSubgroup: g.isSubgroup,
      isStandalone: g.isStandalone,
    };
  });
}

export type ExitableGroupCategory =
  | "left_undeleted"
  | "inactive"
  | "temporary_event"
  | "turnstile"
  | "spam_link_sink"
  | "depleted_abandoned";

export interface ExitableGroupAudit {
  groupJidRowId: number;
  subject: string;
  communityName: string | null;
  totalMembers: number;
  category: ExitableGroupCategory;
  reason: string;
  details: string;
  lastMessageTimestamp: number | null;
  messageCount: number;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
}

/**
 * Audits all groups in the database to identify groups recommended for leaving or deleting:
 * 1. Left groups whose chat history has not been deleted.
 * 2. Inactive / completely dead groups with no messages in months (>90 days).
 * 3. Temporary or event-based groups whose activity spiked and then flatlined.
 * 4. Turnstile groups where recent activity is almost entirely join/leave system events.
 * 5. Spam / link dump groups where standalone URLs dominate without conversation.
 * 6. Depleted / abandoned groups where all admins have left or member count is <= 2.
 */
interface BatchStatsRow {
  jidRowId: number;
  total: number;
  minTs: number | null;
  maxTs: number | null;
  systemCount: number;
  textCount: number;
  linkCount: number;
  recentTotal: number;
  recentSystem: number;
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

async function tryParallelBatchStats(
  db: AppDatabase,
  jids: number[],
  recentCutoff: number,
): Promise<BatchStatsRow[] | null> {
  const rows = await tryParallelGroupChunks<BatchStatsRow>(
    db,
    jids,
    64,
    (chunk) => ({
      kind: "exitable-batch",
      jids: chunk,
      recentCutoff,
    }),
  );
  if (
    !rows ||
    !rowsHaveNumericFields(rows, [
      "jidRowId",
      "total",
      "systemCount",
      "textCount",
      "linkCount",
      "recentTotal",
      "recentSystem",
    ])
  ) {
    return null;
  }
  return rows;
}

interface ParallelRankRow {
  groupJidRowId: number;
  totalMembers: number;
  nigerianCount: number;
  newMembers: number;
  newNigerianCount: number;
  messageCount: number;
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
      "nigerianCount",
      "newMembers",
      "newNigerianCount",
      "messageCount",
    ]) ||
    !rows.every((row) => Array.isArray(row.inviteCodes))
  ) {
    return null;
  }
  return rows;
}

interface ParallelDemographicsRow {
  groupJidRowId: number;
  total: number;
  nigerian: number;
  nonNigerian: number;
  unmapped: number;
}

async function tryParallelDemographics(
  db: AppDatabase,
  jids: number[],
): Promise<ParallelDemographicsRow[] | null> {
  const rows = await tryParallelGroupChunks<ParallelDemographicsRow>(
    db,
    jids,
    32,
    (chunk) => ({ kind: "demographics-chunk", jids: chunk }),
  );
  if (
    !rows ||
    !rowsHaveNumericFields(rows, [
      "groupJidRowId",
      "total",
      "nigerian",
      "nonNigerian",
      "unmapped",
    ])
  ) {
    return null;
  }
  return rows;
}

export async function auditExitableGroups(
  db: AppDatabase,
  allGroups: GroupSummary[],
  options?: {
    inactiveDaysThreshold?: number;
    nowMs?: number;
  },
): Promise<ExitableGroupAudit[]> {
  const now = options?.nowMs ?? Date.now();
  const inactiveDays = options?.inactiveDaysThreshold ?? 90;
  const inactiveThresholdMs = inactiveDays * 24 * 60 * 60 * 1000;

  // 1. Identify left groups
  const allGroupJids = allGroups.map((g) => g.jidRowId);
  const exitedJidSet = getExitedGroupJids(db, allGroupJids);

  // Group metadata lookup (built first so exited-group subjects resolve
  // through the map instead of a linear scan per exited group)
  const groupMetaMap = new Map<number, GroupSummary>();
  for (const g of allGroups) {
    groupMetaMap.set(g.jidRowId, g);
  }

  // Combine exited groups from allGroups
  const leftJidMap = new Map<number, string>();
  for (const jid of exitedJidSet) {
    const meta = groupMetaMap.get(jid);
    leftJidMap.set(jid, meta?.subject || `Group ${jid}`);
  }

  const exitable: ExitableGroupAudit[] = [];

  // Check messages for left groups to confirm undeleted chat history in batch
  const leftJids = Array.from(leftJidMap.keys());
  if (leftJids.length > 0) {
    try {
      const leftPlaceholders = leftJids.map(() => "?").join(",");
      const batchRows = db.$client
        .query<
          { jidRowId: number; count: number; maxTs: number | null },
          number[]
        >(
          `SELECT c.jid_row_id as jidRowId, count(m._id) as count, max(m.timestamp) as maxTs
           FROM chat c
           JOIN message m ON m.chat_row_id = c._id
           WHERE c.jid_row_id IN (${leftPlaceholders})
           GROUP BY c.jid_row_id`,
        )
        .all(...leftJids);

      for (const row of batchRows) {
        if (row.count > 0) {
          const subject =
            leftJidMap.get(row.jidRowId) || `Group ${row.jidRowId}`;
          const meta = groupMetaMap.get(row.jidRowId);
          exitable.push({
            groupJidRowId: row.jidRowId,
            subject,
            communityName: meta?.communityName ?? null,
            totalMembers: meta?.participantCount ?? 0,
            category: "left_undeleted",
            reason: "Left group but chat history was never deleted.",
            details: `You already left this group. ${row.count.toLocaleString()} cached messages are still stored on your device.`,
            lastMessageTimestamp: row.maxTs,
            messageCount: row.count,
            isCommunityRoot: meta?.isCommunityRoot,
            isAnnouncement: meta?.isAnnouncement,
          });
        }
      }
    } catch {
      // Fallback if batch query fails
      for (const [leftJid, subject] of leftJidMap.entries()) {
        let msgCount = 0;
        let lastTs: number | null = null;
        try {
          const stats = db.$client
            .query<{ count: number; maxTs: number | null }, [number]>(
              `SELECT count(m._id) as count, max(m.timestamp) as maxTs 
               FROM message m 
               JOIN chat c ON m.chat_row_id = c._id 
               WHERE c.jid_row_id = ?`,
            )
            .get(leftJid);
          msgCount = stats?.count ?? 0;
          lastTs = stats?.maxTs ?? null;
        } catch {
          // Fallback
        }

        if (msgCount > 0) {
          const meta = groupMetaMap.get(leftJid);
          exitable.push({
            groupJidRowId: leftJid,
            subject,
            communityName: meta?.communityName ?? null,
            totalMembers: meta?.participantCount ?? 0,
            category: "left_undeleted",
            reason: "Left group but chat history was never deleted.",
            details: `You already left this group. ${msgCount.toLocaleString()} cached messages are still stored on your device.`,
            lastMessageTimestamp: lastTs,
            messageCount: msgCount,
            isCommunityRoot: meta?.isCommunityRoot,
            isAnnouncement: meta?.isAnnouncement,
          });
        }
      }
    }
  }

  // 2. Query admin participants per group (restricted to the groups being
  // audited so the participant table is read through its group index)
  const groupAdminCountMap = new Map<number, number>();
  try {
    const adminPlaceholders = allGroupJids.map(() => "?").join(",");
    const adminRows = db.$client
      .query<{ groupJidRowId: number; adminCount: number }, number[]>(
        `SELECT group_jid_row_id as groupJidRowId, count(_id) as adminCount
         FROM group_participant_user
         WHERE rank IN (1, 2)${adminPlaceholders ? ` AND group_jid_row_id IN (${adminPlaceholders})` : ""}
         GROUP BY group_jid_row_id`,
      )
      .all(...allGroupJids);
    for (const r of adminRows) {
      groupAdminCountMap.set(r.groupJidRowId, r.adminCount);
    }
  } catch {
    // Fallback if table structure differs
  }

  // 3. Analyze active (non-exited) groups
  interface GroupMsgStats {
    total: number;
    minTs: number | null;
    maxTs: number | null;
    systemCount: number;
    textCount: number;
    linkCount: number;
    recentTotal: number;
    recentSystem: number;
  }

  const activeGroups = allGroups.filter((g) => !leftJidMap.has(g.jidRowId));
  // Message stats are collected for every group, not just active ones, so
  // community-root sibling checks below can reuse these aggregates instead
  // of issuing one query per community.
  const statsJids = allGroupJids;
  const recentCutoff = now - inactiveThresholdMs;
  const groupStatsMap = new Map<number, GroupMsgStats>();

  if (statsJids.length > 0) {
    // The batch aggregate scans every message of every audited group; on
    // file-backed backups it runs across worker threads (one group chunk
    // per worker) with the sequential query below as the fallback for
    // in-memory/mock databases and any worker failure.
    const parallelStats = await tryParallelBatchStats(
      db,
      statsJids,
      recentCutoff,
    );
    if (parallelStats) {
      for (const row of parallelStats) {
        groupStatsMap.set(row.jidRowId, {
          total: row.total ?? 0,
          minTs: row.maxTs ? row.minTs : null,
          maxTs: row.maxTs,
          systemCount: row.systemCount ?? 0,
          textCount: row.textCount ?? 0,
          linkCount: row.linkCount ?? 0,
          recentTotal: row.recentTotal ?? 0,
          recentSystem: row.recentSystem ?? 0,
        });
      }
    } else {
      try {
        const activePlaceholders = statsJids.map(() => "?").join(",");
        const batchStats = db.$client
          .query<
            {
              jidRowId: number;
              total: number;
              minTs: number | null;
              maxTs: number | null;
              systemCount: number;
              textCount: number;
              linkCount: number;
              recentTotal: number;
              recentSystem: number;
            },
            number[]
          >(
            `SELECT 
             c.jid_row_id as jidRowId,
             count(m._id) as total,
             min(m.timestamp) as minTs,
             max(m.timestamp) as maxTs,
             sum(CASE WHEN m.message_type = 7 OR ms.message_row_id IS NOT NULL THEN 1 ELSE 0 END) as systemCount,
             sum(CASE WHEN m.text_data GLOB '*[^ ]*' THEN 1 ELSE 0 END) as textCount,
             sum(CASE WHEN m.text_data LIKE '%http://%' OR m.text_data LIKE '%https://%' THEN 1 ELSE 0 END) as linkCount,
             sum(CASE WHEN m.timestamp >= ? THEN 1 ELSE 0 END) as recentTotal,
             sum(CASE WHEN m.timestamp >= ? AND (m.message_type = 7 OR ms.message_row_id IS NOT NULL) THEN 1 ELSE 0 END) as recentSystem
           FROM chat c
           JOIN message m ON m.chat_row_id = c._id 
           LEFT JOIN message_system ms ON m._id = ms.message_row_id
           WHERE c.jid_row_id IN (${activePlaceholders})
           GROUP BY c.jid_row_id`,
          )
          .all(recentCutoff, recentCutoff, ...statsJids);

        for (const row of batchStats) {
          groupStatsMap.set(row.jidRowId, {
            total: row.total ?? 0,
            minTs: row.maxTs ? row.minTs : null,
            maxTs: row.maxTs,
            systemCount: row.systemCount ?? 0,
            textCount: row.textCount ?? 0,
            linkCount: row.linkCount ?? 0,
            recentTotal: row.recentTotal ?? 0,
            recentSystem: row.recentSystem ?? 0,
          });
        }
      } catch {
        // Fallback query without message_system if schema differs
        try {
          const activePlaceholders = statsJids.map(() => "?").join(",");
          const fallbackStats = db.$client
            .query<
              {
                jidRowId: number;
                total: number;
                minTs: number | null;
                maxTs: number | null;
                textCount: number;
                linkCount: number;
                recentTotal: number;
              },
              number[]
            >(
              `SELECT 
               c.jid_row_id as jidRowId,
               count(m._id) as total,
               min(m.timestamp) as minTs,
               max(m.timestamp) as maxTs,
               sum(CASE WHEN m.text_data GLOB '*[^ ]*' THEN 1 ELSE 0 END) as textCount,
               sum(CASE WHEN m.text_data LIKE '%http://%' OR m.text_data LIKE '%https://%' THEN 1 ELSE 0 END) as linkCount,
               sum(CASE WHEN m.timestamp >= ? THEN 1 ELSE 0 END) as recentTotal
             FROM chat c
             JOIN message m ON m.chat_row_id = c._id 
             WHERE c.jid_row_id IN (${activePlaceholders})
             GROUP BY c.jid_row_id`,
            )
            .all(recentCutoff, ...statsJids);

          for (const row of fallbackStats) {
            groupStatsMap.set(row.jidRowId, {
              total: row.total ?? 0,
              minTs: row.maxTs ? row.minTs : null,
              maxTs: row.maxTs,
              systemCount: 0,
              textCount: row.textCount ?? 0,
              linkCount: row.linkCount ?? 0,
              recentTotal: row.recentTotal ?? 0,
              recentSystem: 0,
            });
          }
        } catch {
          // Leave map empty, will default to 0 stats
        }
      }
    }
  }

  for (const g of activeGroups) {
    const stats: GroupMsgStats = groupStatsMap.get(g.jidRowId) ?? {
      total: 0,
      minTs: null,
      maxTs: null,
      systemCount: 0,
      textCount: 0,
      linkCount: 0,
      recentTotal: 0,
      recentSystem: 0,
    };

    const adminCount = groupAdminCountMap.get(g.jidRowId) ?? 0;
    const daysSinceLastMessage = stats.maxTs
      ? Math.floor((now - stats.maxTs) / (24 * 60 * 60 * 1000))
      : null;

    // Pattern A: Temporary or Expired Event Groups
    const currentYear = new Date(now).getFullYear();
    const eventYearMatch = g.subject.match(/\b(201\d|202[0-5])\b/);
    const hasPastYear =
      eventYearMatch && eventYearMatch[1]
        ? parseInt(eventYearMatch[1], 10) < currentYear
        : false;
    const hasEventKeyword =
      /\b(wedding|birthday|hangout|trip|tour|planning|committee|volunteers|hackathon|cohort|batch|class of)\b/i.test(
        g.subject,
      );

    const isFlatlining =
      daysSinceLastMessage !== null && daysSinceLastMessage >= 45;

    if ((hasPastYear || hasEventKeyword) && isFlatlining) {
      const yearText = eventYearMatch ? ` for ${eventYearMatch[1]}` : "";
      exitable.push({
        groupJidRowId: g.jidRowId,
        subject: g.subject,
        communityName: g.communityName,
        totalMembers: g.participantCount,
        category: "temporary_event",
        reason: "Temporary or event group that has ended.",
        details: `Name indicates a past event or temporary group${yearText}. Last message was ${daysSinceLastMessage} days ago.`,
        lastMessageTimestamp: stats.maxTs,
        messageCount: stats.total,
        isCommunityRoot: g.isCommunityRoot,
        isAnnouncement: g.isAnnouncement,
      });
      continue;
    }

    // Pattern B: Inactive / Completely Dead
    // Community Roots (group_type = 1) are metadata nodes that don't receive user text messages directly.
    // They are only considered inactive if the entire community (all announcement and subgroups) is inactive.
    let isInactiveDead = false;
    if (g.isCommunityRoot && g.communityName) {
      const communitySiblings = allGroups.filter(
        (s) => s.communityName === g.communityName && s.jidRowId !== g.jidRowId,
      );
      if (communitySiblings.length > 0) {
        // Recent sibling activity reuses the batch message aggregates
        // collected above instead of one query per community root.
        let recentSiblingCount = 0;
        for (const sibling of communitySiblings) {
          recentSiblingCount +=
            groupStatsMap.get(sibling.jidRowId)?.recentTotal ?? 0;
        }
        if (recentSiblingCount === 0) {
          isInactiveDead = true;
        }
      } else if (
        stats.total === 0 ||
        (daysSinceLastMessage !== null && daysSinceLastMessage >= inactiveDays)
      ) {
        isInactiveDead = true;
      }
    } else if (
      stats.total === 0 ||
      (daysSinceLastMessage !== null && daysSinceLastMessage >= inactiveDays)
    ) {
      isInactiveDead = true;
    }

    if (isInactiveDead) {
      const timeDesc =
        daysSinceLastMessage !== null
          ? `${daysSinceLastMessage} days (${new Date(stats.maxTs!).toLocaleDateString(undefined, { month: "short", year: "numeric" })})`
          : "unknown";

      exitable.push({
        groupJidRowId: g.jidRowId,
        subject: g.subject,
        communityName: g.communityName,
        totalMembers: g.participantCount,
        category: "inactive",
        reason: "Inactive / completely dead.",
        details:
          stats.total === 0
            ? "No messages have ever been recorded in this group."
            : `No messages have been sent by anyone in over ${inactiveDays} days (last active: ${timeDesc}).`,
        lastMessageTimestamp: stats.maxTs,
        messageCount: stats.total,
        isCommunityRoot: g.isCommunityRoot,
        isAnnouncement: g.isAnnouncement,
      });
      continue;
    }

    // Pattern C: Depleted or Abandoned
    const isDepleted =
      g.participantCount <= 2 || (adminCount === 0 && !g.isCommunityRoot);
    if (isDepleted) {
      const detailReason =
        adminCount === 0
          ? "All group admins have left or no admins remain to manage the group."
          : `Only ${g.participantCount} members remain in this group.`;

      exitable.push({
        groupJidRowId: g.jidRowId,
        subject: g.subject,
        communityName: g.communityName,
        totalMembers: g.participantCount,
        category: "depleted_abandoned",
        reason: "Depleted / abandoned group.",
        details: detailReason,
        lastMessageTimestamp: stats.maxTs,
        messageCount: stats.total,
        isCommunityRoot: g.isCommunityRoot,
        isAnnouncement: g.isAnnouncement,
      });
      continue;
    }

    // Pattern D: Turnstile Group (High system joins/leaves, zero/negligible conversation)
    if (
      stats.recentTotal >= 10 &&
      stats.recentSystem > 0 &&
      stats.recentSystem / stats.recentTotal >= 0.8
    ) {
      const sysPct = Math.round((stats.recentSystem / stats.recentTotal) * 100);
      exitable.push({
        groupJidRowId: g.jidRowId,
        subject: g.subject,
        communityName: g.communityName,
        totalMembers: g.participantCount,
        category: "turnstile",
        reason: "Turnstile group with no real discussion.",
        details: `${sysPct}% of recent activity consists solely of members joining and leaving with no conversation.`,
        lastMessageTimestamp: stats.maxTs,
        messageCount: stats.total,
        isCommunityRoot: g.isCommunityRoot,
        isAnnouncement: g.isAnnouncement,
      });
      continue;
    }

    // Pattern E: Spam / Link Dump
    if (
      stats.total >= 10 &&
      stats.textCount > 0 &&
      stats.linkCount / stats.textCount >= 0.65
    ) {
      const linkPct = Math.round((stats.linkCount / stats.textCount) * 100);
      exitable.push({
        groupJidRowId: g.jidRowId,
        subject: g.subject,
        communityName: g.communityName,
        totalMembers: g.participantCount,
        category: "spam_link_sink",
        reason: "High spam and link dump activity.",
        details: `${linkPct}% of text messages in this group are standalone links or promotional broadcasts.`,
        lastMessageTimestamp: stats.maxTs,
        messageCount: stats.total,
        isCommunityRoot: g.isCommunityRoot,
        isAnnouncement: g.isAnnouncement,
      });
      continue;
    }
  }

  // Sort exitable groups by category priority, then by subject
  const categoryOrder: Record<ExitableGroupCategory, number> = {
    left_undeleted: 1,
    inactive: 2,
    temporary_event: 3,
    depleted_abandoned: 4,
    spam_link_sink: 5,
    turnstile: 6,
  };

  exitable.sort((a, b) => {
    const orderA = categoryOrder[a.category] ?? 99;
    const orderB = categoryOrder[b.category] ?? 99;
    if (orderA !== orderB) return orderA - orderB;
    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });

  return exitable;
}
