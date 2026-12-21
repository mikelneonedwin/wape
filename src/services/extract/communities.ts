import type { AppDatabase } from "../../db";
import { resolveCommunityNameMaps, type CommunityGroupRow } from "./internal";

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
