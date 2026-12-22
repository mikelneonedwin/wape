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

function subjectMatchRank(input: {
  subject: string;
  communityName: string | null;
  query: string;
}): number {
  const { subject, communityName, query } = input;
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

  if (matchesGroupSearchTokens([subject, communityName], query)) {
    return 4;
  }
  return 5;
}

/**
 * A group matches when every word typed appears somewhere in its name or
 * parent community, in any order and not necessarily next to each other.
 * One word is therefore a plain substring search, and remembering the
 * first and last words of a long group name is enough to surface it.
 */
function matchesQuery(input: {
  subject: string;
  communityName: string | null;
  query: string;
}): boolean {
  return matchesGroupSearchTokens(
    [input.subject, input.communityName],
    input.query,
  );
}

/**
 * Merges everything wape knows about groups matching a name fragment: the
 * groups in the backup being checked (still in, or exited, relative to that
 * backup's owner), past scans of your own backups, every one-off collection
 * the group was scanned from, rooms, and ignored groups. Results are keyed
 * by WhatsApp JID so two groups that share a name stay separate, and sorted
 * with still-in groups first and exact name matches before partial ones.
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

  const results = new Map<string, MutableResult>();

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
    result.communityName = group.communityName;
    result.inCurrentBackup = true;
    result.isExitedInCurrentBackup = exitedJidRowIds.has(group.jidRowId);
    result.currentParticipantCount = group.participantCount;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank({
        subject: group.subject,
        communityName: group.communityName,
        query: queryLower,
      }),
    );
    return result;
  };

  for (const group of currentGroups) {
    if (
      matchesQuery({
        subject: group.subject,
        communityName: group.communityName,
        query: queryLower,
      })
    ) {
      applyCurrentGroup(group);
    }
  }

  for (const item of input.history) {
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
      result.communityName = item.communityName;
    }
    result.historicalParticipantCount = item.participantCount;
    result.recordedContactCount = item.recordedContactCount;
    result.hasOwnHistory = item.hasOwnHistory;
    result.hasOneoffHistory = item.hasOneoffHistory;
    result.historySources = item.sources;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank({
        subject: item.subject,
        communityName: item.communityName,
        query: queryLower,
      }),
    );
  }

  for (const ignored of input.ignoredGroups) {
    if (
      !matchesQuery({
        subject: ignored.subject,
        communityName: ignored.communityName ?? null,
        query: queryLower,
      })
    ) {
      continue;
    }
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
      result.communityName = ignored.communityName ?? null;
    }
    result.ignoredAt = ignored.ignoredAt;
    result.matchRank = Math.min(
      result.matchRank,
      subjectMatchRank({
        subject: ignored.subject,
        communityName: ignored.communityName ?? null,
        query: queryLower,
      }),
    );
  }

  const resultByJidRowId = new Map<number, MutableResult>();
  for (const result of results.values()) {
    if (result.jidRowId !== null) resultByJidRowId.set(result.jidRowId, result);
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
        (Number.isInteger(Number(idString)) && idString.trim() !== ""
          ? resultByJidRowId.get(Number(idString))
          : undefined);

      if (
        !result &&
        name &&
        matchesQuery({ subject: name, communityName: null, query: queryLower })
      ) {
        const numericId = Number(idString);
        const key = idLower.includes("@") ? idLower : `room-row:${idLower}`;
        result = createResult(key, {
          jid: idString,
          jidRowId:
            !idLower.includes("@") && Number.isInteger(numericId)
              ? numericId
              : null,
          subject: name,
          communityName: null,
        });
        if (result.jidRowId !== null) {
          resultByJidRowId.set(result.jidRowId, result);
        }
        result.matchRank = Math.min(
          result.matchRank,
          subjectMatchRank({
            subject: name,
            communityName: null,
            query: queryLower,
          }),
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
