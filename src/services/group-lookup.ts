import { getRoomGroupIds } from "./store/room-group-keys";
import type { GroupSummary } from "./extractor";
import {
  matchesGroupSearchTokens,
  normalizeGroupSearchText,
  type GroupHistoryItem,
  type GroupHistorySource,
  type IgnoredGroup,
  type Room,
} from "./wape-store";

export type GroupLookupStatus =
  "still-in" | "left" | "not-in-your-backup" | "unknown";

export interface GroupLookupResult {
  jid: string;
  jidRowId: number | null;
  subject: string;
  communityName: string | null;
  isCommunity: boolean;
  isAnnouncement: boolean;
  status: GroupLookupStatus;
  inCurrentBackup: boolean;
  isExitedInCurrentBackup: boolean;
  currentParticipantCount: number | null;
  historicalParticipantCount: number | null;
  recordedContactCount: number;
  hasOwnHistory: boolean;
  hasOneoffHistory: boolean;
  historySources: GroupHistorySource[];
  rooms: string[];
  ignoredAt: number | null;
}

/**
 * Whether the backup being checked is your own primary backup ("own") or a
 * one-off backup belonging to someone else ("adhoc", passed with -k or
 * --label). With an adhoc backup, still-in and left describe that backup's
 * owner, and absence from it never proves that you left a group your own
 * history shows you were in.
 */
export type CheckedBackupKind = "own" | "adhoc";

export interface GroupLookupInput {
  query: string;
  currentGroups?: GroupSummary[];
  exitedJidRowIds?: Iterable<number>;
  history: GroupHistoryItem[];
  rooms: Room[];
  ignoredGroups: IgnoredGroup[];
  checkedBackupKind?: CheckedBackupKind;
}

interface MutableResult extends GroupLookupResult {
  category: number;
  matchRank: number;
}

/**
 * One community gathered from its root chat, its announcement group and the
 * scans that recorded either of them. The announcement group holds the full
 * membership, so it supplies the member count whenever it is available.
 */
interface CommunityRecord {
  name: string;
  rootCurrent?: GroupSummary;
  announcementCurrent?: GroupSummary;
  rootHistory?: GroupHistoryItem;
  announcementHistory?: GroupHistoryItem;
  /** Scans from before group types were stored, identified by name alone. */
  untypedHistory: GroupHistoryItem[];
}

function historyItems(record: CommunityRecord): GroupHistoryItem[] {
  return [
    record.rootHistory,
    record.announcementHistory,
    ...record.untypedHistory,
  ].filter((item): item is GroupHistoryItem => Boolean(item));
}

function subjectMatchRank(subject: string, query: string): number {
  const subjectLower = normalizeGroupSearchText(subject);
  if (subjectLower === query) return 0;
  if (subjectLower.startsWith(query)) return 1;
  if (subjectLower.includes(query)) return 2;

  const tokens = query.split(" ").filter(Boolean);
  if (
    tokens.length > 1 &&
    tokens.every((token) => subjectLower.includes(token))
  ) {
    return 3;
  }

  if (matchesGroupSearchTokens([subject], query)) {
    return 4;
  }
  return 5;
}

/**
 * A group or community matches when every word typed appears in its own
 * name, in any order and not necessarily next to each other. One word is
 * therefore a plain substring search, and remembering the first and last
 * words of a long name is enough to surface it. A group is not matched
 * through its parent community: a community match is reported once, as the
 * community itself, instead of expanding into every group it contains.
 */
function matchesQuery(subject: string, query: string): boolean {
  return matchesGroupSearchTokens([subject], query);
}

function communityKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Whether a history row is the community's own record rather than a group
 * inside it. Rows recorded before group types were stored can only be
 * recognized by carrying the community's name as their own subject.
 */
function isCommunityHistoryRecord(item: GroupHistoryItem): boolean {
  if (item.groupType === 1 || item.groupType === 3) return true;
  if (item.groupType !== null) return false;
  return Boolean(
    item.communityName &&
    communityKey(item.subject) === communityKey(item.communityName),
  );
}

function bestRecordedMemberCount(item: GroupHistoryItem): number {
  let best = -1;
  for (const source of item.sources) {
    if (
      source.participantCount !== null &&
      source.participantCount !== undefined
    ) {
      best = Math.max(best, source.participantCount);
    }
  }
  return best;
}

/**
 * Picks the history row most likely to be the community's full-membership
 * record when the rows carry no group type: the one that saw the most members,
 * then the one with the most recorded contacts, then the most recent scan.
 */
function bestUntypedCommunityHistory(
  items: GroupHistoryItem[],
): GroupHistoryItem | undefined {
  return [...items].sort(
    (a, b) =>
      bestRecordedMemberCount(b) - bestRecordedMemberCount(a) ||
      b.recordedContactCount - a.recordedContactCount ||
      b.lastScannedAt - a.lastScannedAt,
  )[0];
}

interface CommunityHistorySummary {
  participantCount: number | null;
  recordedContactCount: number;
  hasOwnHistory: boolean;
  hasOneoffHistory: boolean;
  sources: GroupHistorySource[];
}

function betterCommunitySource(
  incoming: GroupHistorySource,
  existing: GroupHistorySource | undefined,
): boolean {
  if (!existing) return true;
  const incomingCount = incoming.participantCount ?? null;
  const existingCount = existing.participantCount ?? null;
  if (incomingCount !== null) {
    return existingCount === null || incomingCount > existingCount;
  }
  if (existingCount !== null) return false;
  const incomingContacts = incoming.recordedContactCount ?? 0;
  const existingContacts = existing.recordedContactCount ?? 0;
  if (incomingContacts !== existingContacts) {
    return incomingContacts > existingContacts;
  }
  return incoming.scannedAt > existing.scannedAt;
}

/**
 * Combines every recorded community row into one history entry. The root chat
 * and the announcement group can appear under the same name in scans from
 * before group types were stored, so the same collection is counted from the
 * record that saw the most members instead of whichever row happened to come
 * first. The announcement group holds the full membership, so this keeps its
 * count and ignores the root's partial one.
 */
function summarizeCommunityHistory(
  record: CommunityRecord,
): CommunityHistorySummary | null {
  const items = historyItems(record);
  if (items.length === 0) return null;

  // The announcement group is the only record with full membership. When one
  // is known, its counts are used exclusively so the root chat's partial
  // number can never stand as the community's size. Untyped rows from older
  // scans are the fallback because one of them may be the announcement, and
  // a root-only record supplies no member count at all.
  const authoritativeItems = record.announcementHistory
    ? [record.announcementHistory]
    : record.untypedHistory;
  const countedItems = authoritativeItems;

  const sources = new Map<string, GroupHistorySource>();
  let participantCount: number | null = null;
  let participantCountAt: number | null = null;
  let recordedContactCount = 0;
  let hasOwnHistory = false;
  let hasOneoffHistory = false;

  for (const item of items) {
    hasOwnHistory = hasOwnHistory || item.hasOwnHistory;
    hasOneoffHistory = hasOneoffHistory || item.hasOneoffHistory;
  }

  for (const item of countedItems) {
    recordedContactCount = Math.max(
      recordedContactCount,
      item.recordedContactCount,
    );

    if (
      item.participantCount !== null &&
      (participantCount === null ||
        item.participantCount > participantCount ||
        (item.participantCount === participantCount &&
          (item.participantCountAt ?? 0) > (participantCountAt ?? 0)))
    ) {
      participantCount = item.participantCount;
      participantCountAt = item.participantCountAt;
    }

    for (const source of item.sources) {
      const key = `${source.type}\0${source.label}`;
      if (betterCommunitySource(source, sources.get(key))) {
        sources.set(key, source);
      }
    }
  }

  return {
    participantCount,
    recordedContactCount,
    hasOwnHistory,
    hasOneoffHistory,
    sources: Array.from(sources.values()),
  };
}

/**
 * Merges everything wape knows about groups and communities matching a name
 * fragment: the groups in the backup being checked (still in, or exited,
 * relative to that backup's owner), past scans of your own backups, every
 * one-off collection the group was scanned from, rooms, and ignored groups.
 * A matching community is reported once, with the member count from its
 * announcement group, rather than as every group that belongs to it. Group
 * results are keyed by WhatsApp JID so two groups that share a name stay
 * separate, and everything is sorted with still-in entries first and exact
 * name matches before partial ones.
 */
export function resolveGroupLookup(
  input: GroupLookupInput,
): GroupLookupResult[] {
  const query = input.query.trim();
  const queryLower = normalizeGroupSearchText(query);
  if (!query) return [];

  const backupAvailable = input.currentGroups !== undefined;
  const checkedBackupKind = input.checkedBackupKind ?? "own";
  const currentGroups = input.currentGroups ?? [];
  const exitedJidRowIds = new Set(input.exitedJidRowIds ?? []);

  const currentByJid = new Map<string, GroupSummary>();
  for (const group of currentGroups) {
    const key = group.jidString.toLowerCase();
    if (!currentByJid.has(key)) currentByJid.set(key, group);
  }

  const historyByJid = new Map<string, GroupHistoryItem>();
  for (const item of input.history) {
    const key = item.jid.toLowerCase();
    if (!historyByJid.has(key)) historyByJid.set(key, item);
  }

  const communityRecords = new Map<string, CommunityRecord>();
  const getCommunityRecord = (name: string): CommunityRecord => {
    const key = communityKey(name);
    let record = communityRecords.get(key);
    if (!record) {
      record = { name: name.trim(), untypedHistory: [] };
      communityRecords.set(key, record);
    }
    return record;
  };

  for (const group of currentGroups) {
    if (!group.communityName) continue;
    if (!group.isCommunityRoot && !group.isAnnouncement) continue;
    const record = getCommunityRecord(group.communityName);
    if (group.isCommunityRoot) {
      record.rootCurrent = group;
      record.name = group.subject.trim();
    } else if (group.isAnnouncement) {
      record.announcementCurrent = group;
    }
  }

  for (const item of input.history) {
    if (!item.communityName || !isCommunityHistoryRecord(item)) continue;
    const record = getCommunityRecord(item.communityName);
    if (item.groupType === 1) record.rootHistory = item;
    else if (item.groupType === 3) record.announcementHistory = item;
    else record.untypedHistory.push(item);
  }

  const results = new Map<string, MutableResult>();
  const communityByJidString = new Map<string, MutableResult>();
  const communityByJidRowId = new Map<number, MutableResult>();

  const createResult = (
    key: string,
    init: Partial<GroupLookupResult>,
  ): MutableResult => {
    const existing = results.get(key);
    if (existing) return existing;
    const result: MutableResult = {
      jid: init.jid ?? key,
      jidRowId: init.jidRowId ?? null,
      subject: init.subject ?? "",
      communityName: init.communityName ?? null,
      isCommunity: init.isCommunity ?? false,
      isAnnouncement: init.isAnnouncement ?? false,
      status: "unknown",
      inCurrentBackup: false,
      isExitedInCurrentBackup: false,
      currentParticipantCount: null,
      historicalParticipantCount: null,
      recordedContactCount: 0,
      hasOwnHistory: false,
      hasOneoffHistory: false,
      historySources: [],
      rooms: [],
      ignoredAt: null,
      category: 5,
      matchRank: 4,
      ...init,
    };
    results.set(key, result);
    return result;
  };

  const applyCurrentGroup = (group: GroupSummary): MutableResult => {
    const key = group.jidString.toLowerCase();
    const result = createResult(key, {
      jid: group.jidString,
      jidRowId: group.jidRowId,
      subject: group.subject,
      communityName: group.communityName,
    });
    result.jid = group.jidString;
    result.jidRowId = group.jidRowId;
    result.subject = group.subject;
    // A group can be mapped to a community in an earlier scan and read as
    // standalone now (or the mapping can be missing from this backup), so a
    // null current value must not erase the community we already know.
    result.communityName = group.communityName ?? result.communityName;
    result.isCommunity =
      result.isCommunity ||
      group.isCommunityRoot === true ||
      group.isAnnouncement === true;
    result.isAnnouncement =
      result.isAnnouncement || group.isAnnouncement === true;
    result.inCurrentBackup = true;
    result.isExitedInCurrentBackup = exitedJidRowIds.has(group.jidRowId);
    result.currentParticipantCount = group.participantCount;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank(group.subject, queryLower),
    );
    return result;
  };

  const communityMatchRank = (record: CommunityRecord): number => {
    const names = new Set<string>([record.name]);
    for (const group of [record.rootCurrent, record.announcementCurrent]) {
      if (group) names.add(group.subject);
    }
    for (const item of historyItems(record)) {
      names.add(item.subject);
    }

    let rank = 5;
    for (const name of names) {
      if (!matchesQuery(name, queryLower)) continue;
      rank = Math.min(rank, subjectMatchRank(name, queryLower));
    }
    return rank;
  };

  const buildCommunityResult = (
    record: CommunityRecord,
    matchRank: number,
  ): MutableResult => {
    const key = `community:${communityKey(record.name)}`;
    const untypedHistory = bestUntypedCommunityHistory(record.untypedHistory);
    const history = summarizeCommunityHistory(record);

    const result = createResult(key, {
      jid:
        record.rootCurrent?.jidString ??
        record.announcementCurrent?.jidString ??
        record.rootHistory?.jid ??
        record.announcementHistory?.jid ??
        untypedHistory?.jid ??
        "",
      jidRowId:
        record.rootCurrent?.jidRowId ??
        record.announcementCurrent?.jidRowId ??
        null,
      subject: record.name,
      communityName: record.name,
      isCommunity: true,
    });
    result.matchRank = Math.min(result.matchRank, matchRank);

    const currentMembership = record.announcementCurrent ?? record.rootCurrent;
    if (currentMembership) {
      result.inCurrentBackup = true;
      result.isExitedInCurrentBackup = exitedJidRowIds.has(
        currentMembership.jidRowId,
      );
    }
    result.currentParticipantCount =
      record.announcementCurrent?.participantCount ?? null;

    if (history) {
      result.historicalParticipantCount = history.participantCount;
      result.recordedContactCount = history.recordedContactCount;
      result.hasOwnHistory = history.hasOwnHistory;
      result.hasOneoffHistory = history.hasOneoffHistory;
      result.historySources = history.sources;
    }

    for (const group of [record.rootCurrent, record.announcementCurrent]) {
      if (!group) continue;
      communityByJidString.set(group.jidString.toLowerCase(), result);
      communityByJidRowId.set(group.jidRowId, result);
    }
    for (const item of historyItems(record)) {
      communityByJidString.set(item.jid.toLowerCase(), result);
    }

    return result;
  };

  for (const record of communityRecords.values()) {
    const rank = communityMatchRank(record);
    if (rank < 5) buildCommunityResult(record, rank);
  }

  for (const group of currentGroups) {
    if (group.isCommunityRoot || group.isAnnouncement) continue;
    if (matchesQuery(group.subject, queryLower)) applyCurrentGroup(group);
  }

  for (const item of input.history) {
    if (
      item.communityName &&
      isCommunityHistoryRecord(item) &&
      communityRecords.has(communityKey(item.communityName))
    ) {
      continue;
    }
    if (!matchesQuery(item.subject, queryLower)) continue;

    const key = item.jid.toLowerCase();
    const current = currentByJid.get(key);
    const result = current
      ? applyCurrentGroup(current)
      : createResult(key, {
          jid: item.jid,
          subject: item.subject,
          communityName: item.communityName,
        });

    if (!current) {
      result.jid = item.jid;
      result.subject = item.subject;
    }
    result.communityName = result.communityName ?? item.communityName;
    if (item.groupType === 1 || item.groupType === 3) {
      result.isCommunity = true;
    }
    if (item.groupType === 3) result.isAnnouncement = true;
    result.historicalParticipantCount = item.participantCount;
    result.recordedContactCount = item.recordedContactCount;
    result.hasOwnHistory = item.hasOwnHistory;
    result.hasOneoffHistory = item.hasOneoffHistory;
    result.historySources = item.sources;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank(item.subject, queryLower),
    );
  }

  for (const ignored of input.ignoredGroups) {
    const community = communityByJidString.get(ignored.jid.toLowerCase());
    if (community) {
      community.ignoredAt = ignored.ignoredAt;
      continue;
    }
    if (!matchesQuery(ignored.subject, queryLower)) continue;

    const key = ignored.jid.toLowerCase();
    const current = currentByJid.get(key);
    const result = current
      ? applyCurrentGroup(current)
      : createResult(key, {
          jid: ignored.jid,
          subject: ignored.subject,
          communityName: ignored.communityName ?? null,
        });
    if (
      !current &&
      !result.inCurrentBackup &&
      !result.hasOwnHistory &&
      !result.hasOneoffHistory
    ) {
      result.subject = ignored.subject;
    }
    result.communityName =
      result.communityName ?? ignored.communityName ?? null;
    result.ignoredAt = ignored.ignoredAt;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank(ignored.subject, queryLower),
    );
  }

  const resultByJidRowId = new Map<number, MutableResult>();
  for (const result of results.values()) {
    if (result.jidRowId !== null) resultByJidRowId.set(result.jidRowId, result);
  }
  for (const [rowId, community] of communityByJidRowId) {
    if (!resultByJidRowId.has(rowId)) resultByJidRowId.set(rowId, community);
  }

  for (const room of input.rooms) {
    const ids = getRoomGroupIds(room);
    const names = room.groupNames ?? [];
    ids.forEach((rawId, index) => {
      const idString = String(rawId);
      const idLower = idString.toLowerCase();
      const name = names[index] ?? "";

      let result =
        results.get(idLower) ??
        communityByJidString.get(idLower) ??
        (Number.isInteger(Number(idString)) && idString.trim() !== ""
          ? resultByJidRowId.get(Number(idString))
          : undefined);

      if (!result && name && matchesQuery(name, queryLower)) {
        const numericId = Number(idString);
        const key = idLower.includes("@") ? idLower : `room-row:${idLower}`;
        const knownCurrent = currentByJid.get(idLower);
        const knownHistory = historyByJid.get(idLower);
        const knownIsCommunity =
          knownCurrent?.isCommunityRoot === true ||
          knownCurrent?.isAnnouncement === true ||
          knownHistory?.groupType === 1 ||
          knownHistory?.groupType === 3;
        result = createResult(key, {
          jid: idString,
          jidRowId:
            !idLower.includes("@") && Number.isInteger(numericId)
              ? numericId
              : null,
          subject: name,
          communityName:
            knownCurrent?.communityName ?? knownHistory?.communityName ?? null,
          isCommunity: knownIsCommunity,
          isAnnouncement: knownHistory?.groupType === 3,
        });
        if (result.jidRowId !== null) {
          resultByJidRowId.set(result.jidRowId, result);
        }
        result.matchRank = Math.min(
          result.matchRank,
          subjectMatchRank(name, queryLower),
        );
      }

      if (!result) return;
      if (!result.rooms.includes(room.id)) result.rooms.push(room.id);
    });
  }

  const finalized: MutableResult[] = [];
  for (const result of results.values()) {
    const hasOwnEvidence =
      result.hasOwnHistory ||
      result.rooms.length > 0 ||
      result.ignoredAt !== null;

    if (result.inCurrentBackup && result.isExitedInCurrentBackup) {
      result.status = "left";
      result.category = 1;
    } else if (result.inCurrentBackup && result.currentParticipantCount === 0) {
      // A chat with no recorded participants carries no membership signal:
      // presence alone cannot tell still-in from left here.
      result.status = "unknown";
      result.category = 3;
    } else if (result.inCurrentBackup) {
      result.status = "still-in";
      result.category = 0;
    } else if (!backupAvailable) {
      result.status = "unknown";
      result.category = hasOwnEvidence ? 3 : 5;
    } else if (checkedBackupKind === "adhoc") {
      // Absence from someone else's backup says nothing about your own
      // membership, so own-history groups are reported as not in the
      // checked backup rather than as left.
      result.status = "not-in-your-backup";
      result.category = hasOwnEvidence ? 2 : 4;
    } else if (hasOwnEvidence) {
      result.status = "left";
      result.category = 2;
    } else if (result.hasOneoffHistory) {
      result.status = "not-in-your-backup";
      result.category = 4;
    } else {
      result.status = "unknown";
      result.category = 5;
    }

    finalized.push(result);
  }

  finalized.sort(
    (a, b) =>
      a.category - b.category ||
      a.matchRank - b.matchRank ||
      a.subject.localeCompare(b.subject, undefined, {
        sensitivity: "base",
      }) ||
      a.jid.localeCompare(b.jid),
  );

  return finalized.map(
    ({ category: _category, matchRank: _matchRank, ...result }) => result,
  );
}
