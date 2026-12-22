import { isAnnouncementGroupLike } from "../services/extract/community-names";
import pc from "picocolors";
import {
  collapseCommunityGroups,
  resolveRoomGroups,
  type GroupSummary,
  type RoomGroupRank,
} from "../services/extractor";
import {
  addIgnoredGroups,
  getIgnoredGroups,
  getIgnoredJidSet,
  getRoomRankIgnores,
  getRooms,
  removeIgnoredGroups,
  setRoomRankIgnores,
  type Room,
  type RoomRankIgnoreUpdate,
} from "../services/wape-store";
import {
  formatGroupLabel,
  hasLowPhoneCoverage,
  isExitedRank,
} from "./room-manager";
import { searchCheckbox } from "./prompt";

export async function ignoreGroupsInteractive(
  groups: GroupSummary[],
): Promise<void> {
  const ignoredJids = getIgnoredJidSet();
  const rooms = getRooms();
  const roomJids = new Set(
    rooms.flatMap((r) => resolveRoomGroups(r, groups).activeJidStrings),
  );

  const availableGroups = groups.filter(
    (g) =>
      !ignoredJids.has(g.jidString.toLowerCase()) && !roomJids.has(g.jidString),
  );

  if (availableGroups.length === 0) {
    console.log(
      pc.yellow(
        "\nNo groups available to ignore (all groups are already ignored or configured in rooms).\n",
      ),
    );
    return;
  }

  console.log(pc.cyan("\n🚫 Ignore Groups\n"));
  console.log(
    pc.dim(
      "Select groups to mark as ignored (they will be hidden from rooms and scans):",
    ),
  );

  const selectedJidStrings = await searchCheckbox<string>({
    message:
      "Select groups to mark as ignored (Type to filter, Space to check, Enter to submit):",
    pageSize: 16,
    required: true,
    choices: availableGroups.map((g) => ({
      name: formatGroupLabel(g),
      value: g.jidString,
      category: g.communityName ?? "Standalone Groups",
    })),
  });

  if (selectedJidStrings.length === 0) {
    console.log(pc.yellow("\nNo groups were selected.\n"));
    return;
  }

  const selectedGroups = groups.filter((g) =>
    selectedJidStrings.includes(g.jidString),
  );

  const { addedCount, totalCount } = addIgnoredGroups(
    selectedGroups.map((g) => ({
      jid: g.jidString,
      subject: g.subject,
      communityName: g.communityName,
    })),
  );

  console.log(
    pc.green(
      `\n🚫 Marked ${addedCount} group(s) as ignored (${totalCount} total ignored groups now):`,
    ),
  );
  selectedGroups.forEach((g, idx) => {
    console.log(
      `  ${pc.bold((idx + 1).toString().padStart(2, " "))}. ${formatGroupLabel(g)}`,
    );
  });
  console.log("");
}

export async function unignoreGroupsInteractive(
  groups?: GroupSummary[],
): Promise<void> {
  const ignored = getIgnoredGroups();
  if (ignored.length === 0) {
    console.log(pc.yellow("\nNo ignored groups found.\n"));
    return;
  }

  const groupsByJid = new Map(
    groups?.map((g) => [g.jidString.toLowerCase(), g]),
  );

  const choices = ignored.map((ig) => {
    const live = groupsByJid.get(ig.jid.toLowerCase());
    const label = formatGroupLabel({
      subject: live?.subject ?? ig.subject,
      communityName: live ? live.communityName : (ig.communityName ?? null),
      participantCount: live?.participantCount,
      isCommunityRoot: live?.isCommunityRoot,
      isAnnouncement: live?.isAnnouncement,
      isSubgroup: live?.isSubgroup,
      isStandalone: live?.isStandalone,
    });
    return {
      name: live
        ? label
        : `${pc.dim("[Stored]")} • ${ig.subject} ${pc.dim(`(JID: ${ig.jid})`)}`,
      value: ig.jid,
      category:
        (live ? live.communityName : ig.communityName) ?? "Standalone Groups",
    };
  });

  choices.sort((a, b) => {
    const isStandA = a.category === "Standalone Groups";
    const isStandB = b.category === "Standalone Groups";
    if (isStandA !== isStandB) return isStandA ? 1 : -1;
    if (a.category && b.category && a.category !== b.category) {
      return a.category.localeCompare(b.category, undefined, {
        sensitivity: "base",
      });
    }

    const liveA = groupsByJid.get(a.value.toLowerCase());
    const liveB = groupsByJid.get(b.value.toLowerCase());
    const typeRank = (g?: GroupSummary) => {
      if (!g) return 4;
      if (g.isCommunityRoot ?? g.groupType === 1) return 1;
      if (isAnnouncementGroupLike(g)) return 2;
      if (g.isSubgroup ?? (g.groupType === 2 || g.groupType === 6)) return 3;
      return 4;
    };
    const rankDiff = typeRank(liveA) - typeRank(liveB);
    if (rankDiff !== 0) return rankDiff;

    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const selectedJids = await searchCheckbox<string>({
    message:
      "Select groups to unignore / restore (Type to filter, Space to check, Enter to submit):",
    pageSize: 16,
    required: true,
    choices,
  });

  if (selectedJids.length === 0) {
    console.log(pc.yellow("\nNo groups were selected.\n"));
    return;
  }

  const { removedCount, totalCount } = removeIgnoredGroups(selectedJids);

  console.log(
    pc.green(
      `\n✅ Unignored ${removedCount} group(s) (${totalCount} ignored groups remaining).\n`,
    ),
  );
}

function printRoomRankIgnoreChange(
  roomId: string,
  result: RoomRankIgnoreUpdate,
): void {
  const changes = [
    result.addedCount > 0 ? `+${result.addedCount}` : null,
    result.removedCount > 0 ? `-${result.removedCount}` : null,
  ].filter((part): part is string => part !== null);
  const changeText =
    changes.length > 0 ? ` (${changes.join(" ")})` : " (no change)";
  console.log(
    pc.green(
      `\n✅ Room '${roomId}' rank ignores saved${changeText}: ${result.totalCount} group${result.totalCount === 1 ? "" : "s"} ignored.\n`,
    ),
  );
}

/**
 * Opens the room rank ignore picker. Every group currently in the room is
 * listed with the ones already ignored pre-checked, so unchecking restores
 * a group, and the picker's tab shortcut still toggles a whole community at
 * once. Stored ignores whose group is no longer in the room are listed too,
 * so they can still be cleared.
 */
export async function manageRoomRankIgnores(options: {
  room: Room;
  groups: GroupSummary[];
  ranks?: RoomGroupRank[];
}): Promise<boolean> {
  const { room, groups } = options;
  const existingIgnores = getRoomRankIgnores(room.id);
  const ignoredJids = new Set(existingIgnores.map((ignore) => ignore.jid));
  const rankByJidRowId = new Map(
    (options.ranks ?? []).map((rank) => [rank.groupJidRowId, rank]),
  );
  const choices = new Map<
    string,
    {
      name: string;
      value: string;
      checked: boolean;
      category: string;
    }
  >();
  const labels = new Map<string, string>();

  for (const group of groups) {
    const key = group.jidString.trim().toLowerCase();
    const rank = rankByJidRowId.get(group.jidRowId);
    const scoreSuffix = rank
      ? isExitedRank(rank)
        ? ` ${pc.red("· score exit")}`
        : ` ${pc.dim(`· score ${rank.acceptanceScore.toFixed(1)}${hasLowPhoneCoverage(rank) ? "?" : ""}`)}`
      : "";
    choices.set(key, {
      name: `${formatGroupLabel(group)}${scoreSuffix}`,
      value: key,
      checked: ignoredJids.has(key),
      category: group.communityName ?? "Standalone Groups",
    });
    labels.set(key, group.subject);
  }

  for (const ignore of existingIgnores) {
    if (choices.has(ignore.jid)) continue;
    choices.set(ignore.jid, {
      name: `${pc.dim("[Stored]")} ${ignore.label} ${pc.dim(`(JID: ${ignore.jid})`)}`,
      value: ignore.jid,
      checked: true,
      category: "Not in this room",
    });
    labels.set(ignore.jid, ignore.label);
  }

  if (choices.size === 0) {
    console.log(pc.yellow("\nNo groups in this room to ignore.\n"));
    return true;
  }

  let selected: string[];
  try {
    selected = await searchCheckbox<string>({
      message: `Groups ignored in room '${room.id}' ranking (Space toggles, Enter saves):`,
      pageSize: 16,
      choices: Array.from(choices.values()),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "ExitPromptError") {
      console.log(pc.yellow("\nNo changes made.\n"));
      return false;
    }
    throw error;
  }

  const result = setRoomRankIgnores({
    roomId: room.id,
    entries: selected.map((jid) => ({
      jid,
      label: labels.get(jid) ?? jid,
    })),
  });
  printRoomRankIgnoreChange(room.id, result);
  return true;
}

export function printIgnoredGroups(groups?: GroupSummary[]): void {
  const ignored = getIgnoredGroups();
  if (ignored.length === 0) {
    console.log(
      pc.yellow(
        "\nNo groups currently ignored. Use 'wape ignore' to mark groups as ignored.\n",
      ),
    );
    return;
  }

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(pc.cyan(`🚫 IGNORED WAPE GROUPS (${ignored.length} total)`)),
  );
  console.log("=".repeat(75));

  const groupsByJid = new Map(
    groups?.map((g) => [g.jidString.toLowerCase(), g]),
  );

  const communityMap = new Map<
    string,
    Array<{
      jid: string;
      subject: string;
      communityName: string | null;
      participantCount?: number;
      isMissing?: boolean;
      isCommunityRoot?: boolean;
      isAnnouncement?: boolean;
    }>
  >();
  const standaloneItems: Array<{
    jid: string;
    subject: string;
    participantCount?: number;
    isMissing?: boolean;
  }> = [];

  for (const ig of ignored) {
    const live = groupsByJid.get(ig.jid.toLowerCase());
    const comm = live ? live.communityName : ig.communityName;
    const item = {
      jid: ig.jid,
      subject: live ? live.subject : ig.subject,
      communityName: comm ?? null,
      participantCount: live?.participantCount,
      isMissing: groups ? !live : false,
      isCommunityRoot: live?.isCommunityRoot,
      isAnnouncement: live?.isAnnouncement,
    };
    if (comm) {
      const list = communityMap.get(comm) ?? [];
      list.push(item);
      communityMap.set(comm, list);
    } else {
      standaloneItems.push(item);
    }
  }

  const sortedCommunityNames = Array.from(communityMap.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );

  let globalIndex = 1;

  for (const commName of sortedCommunityNames) {
    const commItems = communityMap.get(commName)!;
    commItems.sort((a, b) => {
      const typeRank = (x: typeof a) => {
        if (x.isCommunityRoot) return 1;
        if (x.isAnnouncement) return 2;
        return 3;
      };
      const rankDiff = typeRank(a) - typeRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.subject.localeCompare(b.subject, undefined, {
        sensitivity: "base",
      });
    });

    console.log(`  ${pc.cyan(pc.bold(`🏛️  ${commName}`))}`);
    for (const item of collapseCommunityGroups(commItems)) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;
      const isRoot = item.isCommunityRoot;
      const isAnn = item.isAnnouncement;
      const countLabel =
        item.participantCount !== undefined
          ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
          : "";
      const missingBadge = item.isMissing
        ? ` ${pc.red("[⚠️ NOT IN CURRENT BACKUP]")}`
        : "";

      if (isRoot) {
        console.log(
          `    ${num} ${pc.magenta(pc.bold("[Community]"))} ${item.subject}${countLabel}${missingBadge} ${pc.dim(`(${item.jid})`)}`,
        );
      } else if (isAnn) {
        console.log(
          `    ${num} └─ ${pc.yellow("[Announcement]")} ${item.subject}${countLabel}${missingBadge} ${pc.dim(`(${item.jid})`)}`,
        );
      } else {
        console.log(
          `    ${num} └─ ${item.subject}${countLabel}${missingBadge} ${pc.dim(`(${item.jid})`)}`,
        );
      }
    }
    console.log("");
  }

  if (standaloneItems.length > 0) {
    standaloneItems.sort((a, b) =>
      a.subject.localeCompare(b.subject, undefined, { sensitivity: "base" }),
    );

    if (sortedCommunityNames.length > 0) {
      console.log(`  ${pc.bold(pc.dim("📁 Standalone Groups"))}`);
    }

    for (const item of standaloneItems) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;
      const countLabel =
        item.participantCount !== undefined
          ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
          : "";
      const missingBadge = item.isMissing
        ? ` ${pc.red("[⚠️ NOT IN CURRENT BACKUP]")}`
        : "";
      console.log(
        `  ${num} • ${item.subject}${countLabel}${missingBadge} ${pc.dim(`(${item.jid})`)}`,
      );
    }
    console.log("");
  }

  console.log("=".repeat(75) + "\n");
}
