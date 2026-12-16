import pc from "picocolors";
import {
  MINIMUM_OBSERVATION_DAYS,
  resolveRoomGroups,
  type ExitableGroupAudit,
  type GroupDemographics,
  type GroupSummary,
  type ResolvedRoomGroupItem,
  type RoomGroupRank,
} from "../services/extractor";
import {
  getContactsForGroupJids,
  getListContactCount,
  getIgnoredJidSet,
  getRoomById,
  getRooms,
  isGroupInRoom,
  normalizeListName,
  removeContactsFromList,
  saveRoom,
  type ContactProvenanceGroup,
  type Room,
} from "../services/wape-store";
import type {
  CheckedBackupKind,
  GroupLookupResult,
} from "../services/group-lookup";
import { formatPhoneNumber } from "../services/phone";
import { printIgnoredGroups } from "./ignore-manager";
import { searchCheckbox, select } from "./prompt";

export function formatProvenanceGroupItem(
  group: ContactProvenanceGroup,
  options?: { showRooms?: boolean },
) {
  const comm = group.communityName
    ? `${pc.cyan(`[🏛️ ${group.communityName}]`)} └─ `
    : `${pc.dim("[Standalone]")} • `;

  const oneoffSources = group.sources.filter(
    (source) => source.sourceType === "oneoff",
  );
  let extraInfo = "";
  if (oneoffSources.length > 0) {
    const labels = oneoffSources
      .map((source) =>
        source.ownerPhone
          ? `${source.sourceLabel} • Owner: ${formatPhoneNumber(source.ownerPhone)}`
          : source.sourceLabel,
      )
      .join(", ");
    extraInfo = ` ${pc.magenta(`(One-off: ${labels})`)}`;
  }

  let roomInfo = "";
  if (options?.showRooms !== false && group.rooms !== undefined) {
    if (group.rooms.length > 0) {
      const roomLabel =
        group.rooms.length === 1
          ? `Room: ${group.rooms[0]}`
          : `Rooms: ${group.rooms.join(", ")}`;
      roomInfo = ` ${pc.green(`[${roomLabel}]`)}`;
    } else {
      roomInfo = ` ${pc.dim("[No Room]")}`;
    }
  }

  return `${comm}${group.subject}${extraInfo}${roomInfo}`;
}

export function getLinkMatchingRoomNames(
  sources: import("../services/extractor").ExtractedLinkSource[],
  allRooms: import("../services/wape-store").Room[],
): string[] {
  if (!sources || sources.length === 0) {
    return [];
  }

  const matchingRoomNames = new Set<string>();

  for (const source of sources) {
    if (source.isGroup) {
      const groupItem = {
        jid: source.jid ?? "",
        subject: source.subject ?? "",
      };
      for (const room of allRooms) {
        if (isGroupInRoom(groupItem, room)) {
          matchingRoomNames.add(room.id);
        }
      }
    }
  }

  return Array.from(matchingRoomNames).sort((a, b) => a.localeCompare(b));
}

/**
 * Joins a list of lines with one per line, inserting a blank line after every
 * 80 entries so large batches stay readable.
 */
export function joinLinesInChunks(lines: string[]): string {
  const chunkSize = 80;
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += chunkSize) {
    chunks.push(lines.slice(i, i + chunkSize).join("\n"));
  }
  return chunks.join("\n\n");
}

export function formatExtractedLinkGroups(
  items: {
    link: string;
    sources: import("../services/extractor").ExtractedLinkSource[];
  }[],
  allRooms: import("../services/wape-store").Room[],
): string[] {
  const singleRoomMap = new Map<string, string[]>();
  const others: string[] = [];
  const multiRoomItems: { link: string; rooms: string[] }[] = [];

  for (const item of items) {
    const rooms = getLinkMatchingRoomNames(item.sources, allRooms);
    if (rooms.length === 0) {
      others.push(item.link);
    } else if (rooms.length === 1) {
      const roomName = rooms[0]!;
      let list = singleRoomMap.get(roomName);
      if (!list) {
        list = [];
        singleRoomMap.set(roomName, list);
      }
      list.push(item.link);
    } else {
      multiRoomItems.push({ link: item.link, rooms });
    }
  }

  const caseInsensitiveCompare = (a: string, b: string) =>
    a.localeCompare(b, undefined, { sensitivity: "base" });

  const sections: string[] = [];

  const sortedRoomNames = Array.from(singleRoomMap.keys()).sort(
    caseInsensitiveCompare,
  );

  for (const roomName of sortedRoomNames) {
    const links = singleRoomMap.get(roomName);
    if (links && links.length > 0) {
      const sortedLinks = [...links].sort(caseInsensitiveCompare);
      sections.push(`[${roomName}]\n${joinLinesInChunks(sortedLinks)}`);
    }
  }

  if (others.length > 0) {
    const sortedOthers = [...others].sort(caseInsensitiveCompare);
    sections.push(`[others]\n${joinLinesInChunks(sortedOthers)}`);
  }

  if (multiRoomItems.length > 0) {
    const sortedMulti = [...multiRoomItems].sort((a, b) =>
      caseInsensitiveCompare(a.link, b.link),
    );
    const lines = sortedMulti.map((m) => `${m.link} [${m.rooms.join(", ")}]`);
    sections.push(joinLinesInChunks(lines));
  }

  return sections;
}

export function formatExtractedLinkWithSource(
  link: string,
  sources: import("../services/extractor").ExtractedLinkSource[],
  allRooms: import("../services/wape-store").Room[],
): string {
  if (!sources || sources.length === 0) {
    return `${link}  ${pc.dim("[No Room]")}`;
  }

  const matchingRoomNames = getLinkMatchingRoomNames(sources, allRooms);
  const hasGroup = sources.some((s) => s.isGroup);

  if (matchingRoomNames.length > 0) {
    const roomLabel =
      matchingRoomNames.length === 1
        ? `Room: ${matchingRoomNames[0]}`
        : `Rooms: ${matchingRoomNames.join(", ")}`;
    return `${link}  ${pc.green(`[${roomLabel}]`)}`;
  }

  if (hasGroup) {
    return `${link}  ${pc.dim("[No Room]")}`;
  }

  return `${link}  ${pc.dim("[Direct Chat • No Room]")}`;
}

export function printContactSourceReport(
  provenance: NonNullable<
    ReturnType<typeof import("../services/wape-store").getContactProvenance>
  >,
  normalizedPhone: string,
  options?: { roomId?: string },
): void {
  const roomFilter = options?.roomId?.trim().toLowerCase();
  if (roomFilter) {
    const roomGroups = provenance.groups.filter((g) =>
      g.rooms?.some((r) => r.toLowerCase() === roomFilter),
    );
    if (roomGroups.length === 0) {
      return;
    }

    console.log(pc.cyan("\n" + "=".repeat(66)));
    console.log(
      pc.bold(
        pc.cyan(
          `📱 CONTACT SOURCE REPORT: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})`,
        ),
      ),
    );
    console.log("=".repeat(66));
    console.log(
      pc.bold(pc.underline(`\nIDENTIFIED GROUPS (Room: ${roomFilter}):`)),
    );
    roomGroups.forEach((g, gIdx) => {
      console.log(
        `  ${pc.bold(`${gIdx + 1}.`)} ${formatProvenanceGroupItem(g)}`,
      );
    });
    console.log("");
    return;
  }

  if (
    provenance.groups.length === 0 &&
    provenance.rooms.length === 0 &&
    provenance.lists.length === 0
  ) {
    console.log(
      pc.yellow(
        `\nNo provenance records found for contact: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})\n`,
      ),
    );
    return;
  }

  console.log(pc.cyan("\n" + "=".repeat(66)));
  console.log(
    pc.bold(
      pc.cyan(
        `📱 CONTACT SOURCE REPORT: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})`,
      ),
    ),
  );
  console.log("=".repeat(66));
  console.log(
    `${pc.bold("Total Groups Identified In:")} ${pc.magenta(provenance.totalGroupsCount.toString())}`,
  );

  if (provenance.groups.length > 0) {
    console.log(pc.bold(pc.underline("\nIDENTIFIED GROUPS:")));
    provenance.groups.forEach((g, gIdx) => {
      console.log(
        `  ${pc.bold(`${gIdx + 1}.`)} ${formatProvenanceGroupItem(g)}`,
      );
    });
  }

  console.log(pc.bold(pc.underline("\nROOMS:")));
  if (provenance.rooms.length > 0) {
    provenance.rooms.forEach((r) => {
      console.log(`  • ${pc.green(r)}`);
      const matchingGroups = provenance.groups.filter((g) =>
        g.rooms?.includes(r),
      );
      if (matchingGroups.length > 0) {
        matchingGroups.forEach((g) => {
          const comm = g.communityName
            ? `${pc.cyan(`[🏛️ ${g.communityName}]`)} `
            : "";
          console.log(`    • ${comm}${g.subject}`);
        });
      } else {
        console.log(`    • ${pc.dim("(Present via list only)")}`);
      }
    });
  } else {
    console.log(pc.dim("  (None)"));
  }

  if (provenance.lists.length > 0) {
    console.log(pc.bold(pc.underline("\nPRESENT IN LISTS:")));
    provenance.lists.forEach((l) => {
      console.log(`  • ${pc.green(l)}`);
    });
  }
  console.log("\n" + "=".repeat(66) + "\n");
}

export function formatGroupLabel(group: {
  subject: string;
  communityName: string | null;
  participantCount?: number;
  isCommunityRoot?: boolean;
  isAnnouncement?: boolean;
  isSubgroup?: boolean;
  isStandalone?: boolean;
  groupType?: number;
}): string {
  const countLabel =
    group.participantCount !== undefined
      ? ` ${pc.dim(`(${group.participantCount.toLocaleString()} members)`)}`
      : "";

  const isRoot = group.isCommunityRoot ?? group.groupType === 1;
  const isAnn = group.isAnnouncement ?? group.groupType === 3;

  if (isRoot) {
    return `${pc.magenta(pc.bold("[🏛️ Community]"))} ${group.subject}${countLabel}`;
  }

  if (group.communityName) {
    const badge = isAnn ? ` └─ ${pc.yellow("[Announcement]")} ` : " └─ ";
    return `${pc.cyan(`[🏛️ ${group.communityName}]`)}${badge}${group.subject}${countLabel}`;
  }

  return `${pc.dim("[Standalone]")} • ${group.subject}${countLabel}`;
}

export function printGroups(
  groups: GroupSummary[],
  options?: { rank?: boolean; roomId?: string },
): void {
  if (groups.length === 0) {
    const scopeMsg = options?.roomId
      ? `No active group chats found in room '${options.roomId}'.`
      : "No active group chats found.";
    console.log(pc.yellow(`\n${scopeMsg}\n`));
    return;
  }

  const roomSuffix = options?.roomId ? ` IN ROOM '${options.roomId}'` : "";

  if (options?.rank) {
    const ranked = [...groups].sort((a, b) => {
      if (b.participantCount !== a.participantCount) {
        return b.participantCount - a.participantCount;
      }
      return a.subject.localeCompare(b.subject, undefined, {
        sensitivity: "base",
      });
    });

    console.log(pc.cyan("\n" + "=".repeat(75)));
    console.log(
      pc.bold(
        pc.cyan(
          `🏆 RANKED WHATSAPP GROUPS${roomSuffix} (${ranked.length} total)`,
        ),
      ),
    );
    console.log("=".repeat(75) + "\n");

    ranked.forEach((g, idx) => {
      const num = pc.dim((idx + 1).toString().padStart(3, " ") + ".");
      console.log(`  ${num} ${formatGroupLabel(g)}`);
    });

    console.log("\n" + "=".repeat(75) + "\n");
    return;
  }

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(
      pc.cyan(
        `👥 ACTIVE WHATSAPP GROUPS${roomSuffix} (${groups.length} total)`,
      ),
    ),
  );
  console.log("=".repeat(75) + "\n");

  const communityMap = new Map<string, GroupSummary[]>();
  const standaloneItems: GroupSummary[] = [];

  for (const g of groups) {
    if (g.communityName) {
      const list = communityMap.get(g.communityName) ?? [];
      list.push(g);
      communityMap.set(g.communityName, list);
    } else {
      standaloneItems.push(g);
    }
  }

  const sortedCommunityNames = Array.from(communityMap.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" }),
  );

  let globalIndex = 1;

  for (const commName of sortedCommunityNames) {
    const commItems = communityMap.get(commName)!;
    commItems.sort((a, b) => {
      const typeRank = (g: GroupSummary) => {
        if (g.isCommunityRoot ?? g.groupType === 1) return 1;
        if (g.isAnnouncement ?? g.groupType === 3) return 2;
        if (g.isSubgroup ?? (g.groupType === 2 || g.groupType === 6)) return 3;
        return 4;
      };
      const rankDiff = typeRank(a) - typeRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.subject.localeCompare(b.subject, undefined, {
        sensitivity: "base",
      });
    });

    console.log(`  ${pc.cyan(pc.bold(`🏛️  ${commName}`))}`);
    for (const item of commItems) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;
      const isRoot = item.isCommunityRoot ?? item.groupType === 1;
      const isAnn = item.isAnnouncement ?? item.groupType === 3;

      if (isRoot) {
        const countLabel = ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`;
        console.log(
          `    ${num} ${pc.magenta(pc.bold("[Community]"))} ${item.subject}${countLabel}`,
        );
      } else if (isAnn) {
        const countLabel = ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`;
        console.log(
          `    ${num} └─ ${pc.yellow("[Announcement]")} ${item.subject}${countLabel}`,
        );
      } else {
        const countLabel = ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`;
        console.log(`    ${num} └─ ${item.subject}${countLabel}`);
      }
    }
    console.log("");
  }

  if (standaloneItems.length > 0) {
    standaloneItems.sort((a, b) =>
      a.subject.localeCompare(b.subject, undefined, { sensitivity: "base" }),
    );

    if (sortedCommunityNames.length > 0) {
      console.log(`  ${pc.bold(pc.dim("🌐 Standalone Groups"))}`);
    }

    for (const item of standaloneItems) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;
      const countLabel = ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`;
      console.log(`  ${num} ${item.subject}${countLabel}`);
    }
    console.log("");
  }

  console.log("=".repeat(75) + "\n");
}

function formatLookupDate(timestamp: number | null | undefined): string {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatGroupLookupStatusBadge(input: {
  result: GroupLookupResult;
  checkedBackupKind?: CheckedBackupKind;
}): string {
  const { result, checkedBackupKind } = input;
  switch (result.status) {
    case "still-in":
      return pc.green(pc.bold("[Still in]"));
    case "left":
      return pc.yellow(pc.bold("[Left]"));
    case "not-in-your-backup":
      return pc.dim(
        pc.bold(
          checkedBackupKind === "adhoc"
            ? "[Not in checked backup]"
            : "[Not in your backup]",
        ),
      );
    case "unknown":
      return pc.yellow(pc.bold("[Unknown]"));
  }
}

/**
 * Prints group lookup matches with a plain membership verdict for each group:
 * whether you are still in it, left it, or only know it from a one-off scan
 * of someone else's backup. Member counts come from the backup being checked
 * when the group is in it, and every recorded collection (your own backup
 * and each one-off collection) is then listed with the member count it had
 * when that collection was last scanned.
 */
export function printGroupLookupResults(options: {
  results: GroupLookupResult[];
  query: string;
  totalMatches?: number;
  backupError?: string;
  checkedBackupKind?: CheckedBackupKind;
  checkedBackupLabel?: string;
}): void {
  const { results, query } = options;
  const totalMatches = options.totalMatches ?? results.length;

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(
      pc.cyan(
        `🔍 GROUP LOOKUP: "${query}" (${totalMatches} match${totalMatches === 1 ? "" : "es"})`,
      ),
    ),
  );
  console.log("=".repeat(75));

  if (options?.backupError) {
    console.log(
      pc.yellow(
        `\nCould not check the current backup (${options.backupError}). Statuses below are based on saved wape history only.`,
      ),
    );
  }

  if (options?.checkedBackupKind === "adhoc") {
    console.log(
      pc.yellow(
        `\nChecking a one-off backup${options.checkedBackupLabel ? ` (${options.checkedBackupLabel})` : ""}. Still-in and left below describe that backup's owner, and your own history is listed separately.`,
      ),
    );
  }

  console.log("");

  results.forEach((result, idx) => {
    const num = pc.dim((idx + 1).toString().padStart(3, " ") + ".");
    const badge = formatGroupLookupStatusBadge({
      result,
      checkedBackupKind: options.checkedBackupKind,
    });
    const community = result.communityName
      ? `${pc.cyan(`[🏛️  ${result.communityName}]`)} • `
      : `${pc.dim("[Standalone]")} • `;

    const checkedBackupNoun =
      options?.checkedBackupKind === "adhoc"
        ? "checked backup"
        : "current backup";
    let countLabel = "";
    if (result.currentParticipantCount !== null) {
      countLabel =
        result.currentParticipantCount > 0
          ? ` ${pc.dim(`(${result.currentParticipantCount.toLocaleString()} members in ${checkedBackupNoun})`)}`
          : ` ${pc.dim(`(no members recorded in ${checkedBackupNoun})`)}`;
    } else if (result.historicalParticipantCount !== null) {
      countLabel = ` ${pc.dim(`(${result.historicalParticipantCount.toLocaleString()} members when last scanned)`)}`;
    } else if (!result.inCurrentBackup && result.recordedContactCount > 0) {
      countLabel = ` ${pc.dim(`(${result.recordedContactCount.toLocaleString()} Nigerian contacts recorded)`)}`;
    }

    console.log(
      `  ${num} ${badge} ${community}${pc.bold(result.subject)}${countLabel}`,
    );

    const details: string[] = [];
    const isAdhocChecked = options?.checkedBackupKind === "adhoc";
    const checkedOwnerSubject = isAdhocChecked
      ? `The owner of the checked one-off backup${options?.checkedBackupLabel ? ` (${options.checkedBackupLabel})` : ""}`
      : "You";
    const hasOwnEvidence =
      result.hasOwnHistory ||
      result.rooms.length > 0 ||
      result.ignoredAt !== null;

    if (result.status === "still-in") {
      details.push(
        isAdhocChecked
          ? `${checkedOwnerSubject} is still in this group.`
          : "You're still in this group.",
      );
    } else if (result.status === "left" && result.inCurrentBackup) {
      details.push(
        isAdhocChecked
          ? `${checkedOwnerSubject} left this group, but its chat is still in the checked backup.`
          : "You left this group, but its chat is still in your current backup.",
      );
    } else if (result.status === "left") {
      details.push(
        "You were in this group, and it is no longer in your current backup.",
      );
    } else if (result.status === "not-in-your-backup" && isAdhocChecked) {
      details.push(
        hasOwnEvidence
          ? "You were in this group in your own scan history, but it is not in the checked one-off backup."
          : "It is not in the checked one-off backup either.",
      );
    } else if (
      result.status === "not-in-your-backup" &&
      !hasOwnEvidence &&
      result.hasOneoffHistory
    ) {
      details.push(
        "No record of you being in this group. It was only seen in one-off collections.",
      );
    } else if (result.status === "unknown" && result.inCurrentBackup) {
      details.push(
        "This chat is in the backup with no recorded participants, so membership cannot be told from the backup.",
      );
    } else if (result.status === "unknown" && result.hasOwnHistory) {
      details.push(
        "You were in this group, but the current backup could not be checked.",
      );
    } else if (result.status === "unknown" && result.hasOneoffHistory) {
      details.push(
        "This group was seen in a one-off scan, but the current backup could not be checked.",
      );
    }

    const sortedSources = [...result.historySources].sort((a, b) => {
      const rankA = a.type === "oneoff" ? 1 : 0;
      const rankB = b.type === "oneoff" ? 1 : 0;
      return rankA - rankB || b.scannedAt - a.scannedAt;
    });
    for (const source of sortedSources) {
      const participantCount = source.participantCount ?? null;
      const recorded = source.recordedContactCount ?? 0;

      if (source.type === "oneoff") {
        const owner = source.ownerPhone
          ? ` (owner ${formatPhoneNumber(source.ownerPhone)})`
          : "";
        if (participantCount !== null) {
          details.push(
            `One-off collection "${source.label}"${owner}: ${participantCount.toLocaleString()} members on ${formatLookupDate(source.participantCountAt ?? source.scannedAt)}.`,
          );
        } else if (recorded > 0) {
          details.push(
            `One-off collection "${source.label}"${owner}: seen on ${formatLookupDate(source.scannedAt)}, ${recorded.toLocaleString()} Nigerian contact(s) recorded (no total member count recorded then).`,
          );
        } else {
          details.push(
            `One-off collection "${source.label}"${owner}: seen on ${formatLookupDate(source.scannedAt)}.`,
          );
        }
      } else if (participantCount !== null) {
        details.push(
          `Your backup: ${participantCount.toLocaleString()} members on ${formatLookupDate(source.participantCountAt ?? source.scannedAt)}.`,
        );
      } else if (recorded > 0) {
        details.push(
          `Your backup: last scanned on ${formatLookupDate(source.scannedAt)}, ${recorded.toLocaleString()} Nigerian contact(s) recorded (no total member count recorded then).`,
        );
      } else {
        details.push(
          `Your backup: last scanned on ${formatLookupDate(source.scannedAt)}.`,
        );
      }
    }

    if (
      sortedSources.length === 0 &&
      !result.inCurrentBackup &&
      result.historicalParticipantCount === null &&
      result.recordedContactCount > 0 &&
      (result.hasOwnHistory || result.hasOneoffHistory)
    ) {
      details.push(
        `No total member count was recorded at that time; ${result.recordedContactCount.toLocaleString()} Nigerian contact(s) were recorded from it.`,
      );
    }

    if (result.rooms.length > 0) {
      details.push(`In room(s): ${result.rooms.join(", ")}.`);
    }
    if (result.ignoredAt) {
      details.push(`Ignored on ${formatLookupDate(result.ignoredAt)}.`);
    }
    details.push(`JID: ${result.jid}`);

    for (const detail of details) {
      console.log(`     ${pc.dim(detail)}`);
    }
    console.log("");
  });

  console.log("=".repeat(75) + "\n");
}

export function printRoomsTable(rooms: Room[], groups?: GroupSummary[]): void {
  if (rooms.length === 0) {
    console.log(
      pc.yellow("\nNo rooms found. Use 'wape rooms new <id>' to create one.\n"),
    );
    return;
  }

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(pc.bold(pc.cyan("🏠 CONFIGURED WAPE ROOMS")));
  console.log("=".repeat(75));

  rooms.forEach((r, idx) => {
    const listName = r.targetList ? normalizeListName(r.targetList) : r.id;
    const count = getListContactCount(listName);
    const listInfo = `${pc.green(listName)} ${pc.yellow(`(${count.toLocaleString()} contacts)`)}`;

    const resolved = resolveRoomGroups(r, groups);
    const totalCount = resolved.resolvedItems.length;
    const missingCount = resolved.missingCount;
    const missingBadge =
      missingCount > 0 ? ` ${pc.red(`(${missingCount} missing/exited)`)}` : "";

    console.log(
      `  ${pc.bold((idx + 1).toString().padStart(2, " "))}. ${pc.bold(pc.white(r.id))}`,
    );
    console.log(
      `      ${pc.dim("Groups:")} ${pc.yellow(totalCount)} groups${missingBadge} | ${pc.dim("List:")} ${listInfo}`,
    );
    if (r.groupNames && r.groupNames.length > 0) {
      const preview = r.groupNames.slice(0, 2).join(", ");
      const more =
        r.groupNames.length > 2
          ? pc.dim(`, +${r.groupNames.length - 2} more`)
          : "";
      console.log(`      ${pc.dim("Included:")} ${preview}${more}`);
    }
    console.log(pc.dim("-".repeat(75)));
  });
  console.log("");
}

export function printRoomDetail(room: Room, groups?: GroupSummary[]): void {
  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(pc.bold(pc.cyan(`🏠 ROOM: ${room.id.toUpperCase()}`)));
  console.log("=".repeat(75));
  console.log(`${pc.bold("Room ID:")}           ${pc.yellow(room.id)}`);

  const listName = room.targetList
    ? normalizeListName(room.targetList)
    : room.id;
  const count = getListContactCount(listName);
  console.log(`${pc.bold("Target List:")}       ${pc.green(listName)}`);
  console.log(
    `${pc.bold("Contacts in List:")}  ${pc.magenta(count.toLocaleString() + " contacts")}`,
  );

  const resolved = resolveRoomGroups(room, groups);
  const totalCount = resolved.resolvedItems.length;
  const activeCount = resolved.activeCount;
  const missingCount = resolved.missingCount;

  const countBadge =
    missingCount > 0
      ? `${pc.cyan(totalCount.toString())} (${pc.green(`${activeCount} active`)}, ${pc.red(`${missingCount} missing/exited`)})`
      : pc.cyan(totalCount.toString());

  console.log(`${pc.bold("Total Groups:")}      ${countBadge}`);
  console.log("-".repeat(75));
  console.log(pc.bold(pc.cyan("📋 INCLUDED GROUPS:")));

  if (totalCount === 0) {
    console.log(pc.dim("  (No groups included in this room yet)"));
  } else {
    resolved.resolvedItems.forEach((item, idx) => {
      const num = pc.dim((idx + 1).toString().padStart(2, " ") + ".");
      if (!item.isMissing) {
        console.log(`  ${num} ${formatGroupLabel(item)}`);
      } else {
        const comm = item.communityName
          ? `${pc.cyan(`[🏛️ ${item.communityName}]`)} └─ `
          : "";
        console.log(
          `  ${num} ${comm}${pc.red(`[⚠️ MISSING / EXITED]`)} ${pc.strikethrough(pc.dim(item.subject))} ${pc.dim(`(ID: ${item.id} • Read-only)`)}`,
        );
      }
    });
  }

  console.log("=".repeat(75) + "\n");
}

export function printRoomGroups(room: Room, groups?: GroupSummary[]): void {
  const resolved = resolveRoomGroups(room, groups);

  if (resolved.resolvedItems.length === 0) {
    console.log(pc.yellow(`\nNo groups configured in room '${room.id}'.\n`));
    return;
  }

  console.log(
    pc.cyan(
      `\n📋 Groups in room '${pc.bold(room.id)}' (${resolved.resolvedItems.length} groups):\n`,
    ),
  );

  const communityMap = new Map<string, typeof resolved.resolvedItems>();
  const standaloneItems: typeof resolved.resolvedItems = [];

  for (const item of resolved.resolvedItems) {
    if (item.communityName) {
      const list = communityMap.get(item.communityName) ?? [];
      list.push(item);
      communityMap.set(item.communityName, list);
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
      const typeRank = (g: typeof a) => {
        if (g.isCommunityRoot ?? g.groupType === 1) return 1;
        if (g.isAnnouncement ?? g.groupType === 3) return 2;
        if (g.isSubgroup ?? (g.groupType === 2 || g.groupType === 6)) return 3;
        return 4;
      };
      const rankDiff = typeRank(a) - typeRank(b);
      if (rankDiff !== 0) return rankDiff;
      return a.subject.localeCompare(b.subject, undefined, {
        sensitivity: "base",
      });
    });

    console.log(`  ${pc.cyan(pc.bold(`🏛️  ${commName}`))}`);
    for (const item of commItems) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;
      const isRoot = item.isCommunityRoot ?? item.groupType === 1;
      const isAnn = item.isAnnouncement ?? item.groupType === 3;

      if (isRoot) {
        const countLabel =
          item.participantCount !== undefined
            ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
            : "";
        console.log(
          `    ${num} ${pc.magenta(pc.bold("[Community]"))} ${item.subject}${countLabel}`,
        );
      } else if (isAnn) {
        const countLabel =
          item.participantCount !== undefined
            ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
            : "";
        console.log(
          `    ${num} └─ ${pc.yellow("[Announcement]")} ${item.subject}${countLabel}`,
        );
      } else {
        const countLabel =
          item.participantCount !== undefined
            ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
            : "";
        console.log(`    ${num} └─ ${item.subject}${countLabel}`);
      }
    }
    console.log("");
  }

  if (standaloneItems.length > 0) {
    standaloneItems.sort((a, b) =>
      a.subject.localeCompare(b.subject, undefined, { sensitivity: "base" }),
    );

    if (sortedCommunityNames.length > 0) {
      console.log(`  ${pc.bold(pc.dim("🌐 Standalone Groups"))}`);
    }

    for (const item of standaloneItems) {
      const num = pc.dim(globalIndex.toString().padStart(3, " ") + ".");
      globalIndex++;

      if (item.isMissing) {
        console.log(
          `  ${num} ${pc.red(`[⚠️ MISSING / EXITED]`)} ${pc.strikethrough(pc.dim(item.subject))} ${pc.dim(`(ID: ${item.id})`)}`,
        );
      } else {
        const countLabel =
          item.participantCount !== undefined
            ? ` ${pc.dim(`(${item.participantCount.toLocaleString()} members)`)}`
            : "";
        console.log(`  ${num} ${item.subject}${countLabel}`);
      }
    }
    console.log("");
  }
}

export function printRoomAudit(
  room: Room,
  demographics: GroupDemographics[],
  missingItems: ResolvedRoomGroupItem[] = [],
  thresholdPercent = 50,
  showAll = false,
  exitedCount = 0,
): void {
  const flagged = demographics.filter((d) => d.isFlagged);
  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(
      pc.cyan(
        `AUDIT RESULTS: ROOM "${room.id.toUpperCase()}" (Threshold: more than ${thresholdPercent}% non-Nigerian members)`,
      ),
    ),
  );
  console.log("=".repeat(75));
  console.log(`${pc.bold("Room ID:")}           ${pc.yellow(room.id)}`);
  const exitedNote =
    exitedCount > 0 ? ` ${pc.dim(`(${exitedCount} left groups skipped)`)}` : "";
  console.log(
    `${pc.bold("Active Groups:")}     ${pc.white(demographics.length.toString())}${exitedNote}`,
  );
  const flaggedBadge =
    flagged.length > 0
      ? pc.bold(pc.red(`${flagged.length} group(s)`))
      : pc.bold(pc.green("0 groups (None)"));
  console.log(`${pc.bold("Flagged Groups:")}    ${flaggedBadge}`);
  console.log("-".repeat(75));

  const itemsToDisplay = showAll ? demographics : flagged;
  const sectionTitle = showAll
    ? "ALL GROUPS IN ROOM:"
    : `FLAGGED GROUPS (more than ${thresholdPercent}% non-Nigerian members):`;
  console.log(pc.bold(pc.cyan(sectionTitle)));

  if (itemsToDisplay.length === 0) {
    if (showAll) {
      console.log(pc.dim("  (No groups found in this room)"));
    } else {
      console.log(
        pc.green(
          `\n  None! All active groups in this room have ${thresholdPercent}% or fewer non-Nigerian members.`,
        ),
      );
    }
  } else {
    itemsToDisplay.forEach((item, idx) => {
      const num = pc.dim((idx + 1).toString().padStart(2, " ") + ".");
      const statusBadge = item.isFlagged
        ? pc.bold(pc.red("[FLAGGED]"))
        : pc.bold(pc.green("[OK]     "));

      let typeBadge = "";
      if (item.isCommunityRoot) {
        typeBadge = `${pc.magenta(pc.bold("[Community]"))} `;
      } else if (item.isAnnouncement) {
        typeBadge = `${pc.yellow("[Announcement]")} `;
      }

      const commText = item.isCommunityRoot
        ? "Community (Parent)"
        : item.communityName
          ? item.communityName
          : "None (Standalone)";

      const totalLabel = " members";

      console.log(
        `\n  ${num} ${statusBadge} ${typeBadge}${pc.bold(item.subject)} ${pc.dim(`(${item.totalMembers.toLocaleString()}${totalLabel})`)}`,
      );
      console.log(`     ${pc.dim("Community:")}   ${pc.white(commText)}`);

      if (item.isFlagged) {
        console.log(
          `     ${pc.dim("Flag reason:")} ${pc.red(
            `${item.nonNigerianPercentage}% of members (${item.nonNigerianCount.toLocaleString()}) are from outside Nigeria, which is higher than your ${thresholdPercent}% limit.`,
          )}`,
        );
      } else {
        console.log(
          `     ${pc.dim("Status:")}      ${pc.green(
            `${item.nonNigerianPercentage}% of members are from outside Nigeria, which is within your ${thresholdPercent}% limit.`,
          )}`,
        );
      }

      const hiddenText =
        item.unmappedCount > 0
          ? `, ${item.unmappedCount.toLocaleString()} private/hidden profiles`
          : "";
      console.log(
        `     ${pc.dim("Breakdown:")}   ${item.nonNigerianCount.toLocaleString()} non-Nigerian, ${item.nigerianCount.toLocaleString()} Nigerian${hiddenText}.`,
      );
    });
  }

  if (showAll && missingItems.length > 0) {
    console.log(pc.dim("\n  Missing or Exited Groups:"));
    missingItems.forEach((item) => {
      const comm = item.communityName
        ? `${pc.cyan(`[🏛️ ${item.communityName}]`)} `
        : "";
      console.log(
        `    ${pc.red("[MISSING]")} ${comm}${pc.dim(item.subject)} ${pc.dim(`(ID: ${item.id})`)}`,
      );
    });
  }

  console.log("\n" + "=".repeat(75));
  if (flagged.length > 0) {
    console.log(
      pc.red(
        pc.bold(
          `Audit complete: ${flagged.length} of ${demographics.length} active groups have more than ${thresholdPercent}% non-Nigerian members.`,
        ),
      ),
    );
  } else {
    console.log(
      pc.green(
        pc.bold(
          `Audit complete: All active groups in this room are within your Nigerian demographic threshold (${thresholdPercent}% or fewer non-Nigerian members).`,
        ),
      ),
    );
  }
  console.log("=".repeat(75) + "\n");
}

export const ROOM_RANK_SORT_FIELDS = [
  "acceptance-score",
  "members",
  "nigerian-count",
  "nigerian-percent",
  "new-members",
  "join-rate",
  "new-nigerian-count",
  "new-nigerian-percent",
  "unique-invite-links",
  "messages-per-day",
] as const;

export type RoomRankSortField = (typeof ROOM_RANK_SORT_FIELDS)[number];

export type AcceptanceScoreTier = "red" | "yellow" | "white" | "green";

export function getAcceptanceScoreTier(score: number): AcceptanceScoreTier {
  if (score >= 9) return "green";
  if (score >= 7) return "white";
  if (score >= 4) return "yellow";
  return "red";
}

function formatAcceptanceScore(score: number, provisional = false): string {
  const formatted = score.toFixed(1);
  if (provisional) return pc.dim(`${formatted}*`);
  switch (getAcceptanceScoreTier(score)) {
    case "green":
      return pc.bold(pc.green(formatted));
    case "white":
      return pc.bold(pc.white(formatted));
    case "yellow":
      return pc.bold(pc.yellow(formatted));
    case "red":
      return pc.bold(pc.redBright(formatted));
  }
}

function formatTenureDays(rank: RoomGroupRank): string {
  if (rank.tenureDays === null || rank.tenureDays === undefined) {
    return "unknown";
  }
  if (rank.tenureDays < 1) return "<1d";
  return `${Math.floor(rank.tenureDays)}d`;
}

function normalizeRankGroupName(name: string): string {
  return name
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function printRoomRank(
  room: Room,
  ranks: RoomGroupRank[],
  days: number,
  options: { sortBy?: RoomRankSortField; sortOrder?: "asc" | "desc" } = {},
): void {
  if (ranks.length === 0) {
    console.log(pc.yellow(`\nNo active groups found in room '${room.id}'.\n`));
    return;
  }

  console.log(
    pc.cyan(`\nROOM RANK: ${room.id.toUpperCase()} (${ranks.length} groups)`),
  );
  const provisionalThresholdDays = Math.min(
    MINIMUM_OBSERVATION_DAYS,
    Math.max(1, days),
  );
  const isProvisional = (rank: RoomGroupRank) =>
    rank.tenureDays !== null &&
    rank.tenureDays !== undefined &&
    rank.tenureDays < provisionalThresholdDays;
  const sortBy = options.sortBy ?? "acceptance-score";
  const sortOrder = options.sortOrder ?? "desc";
  const sortValues: Record<RoomRankSortField, (rank: RoomGroupRank) => number> =
    {
      "acceptance-score": (rank) => rank.acceptanceScore,
      members: (rank) => rank.totalMembers,
      "nigerian-count": (rank) => rank.nigerianCount,
      "nigerian-percent": (rank) => rank.nigerianPercentage,
      "new-members": (rank) => rank.newMembers,
      "join-rate": (rank) => rank.joinRatePerDay,
      "new-nigerian-count": (rank) => rank.newNigerianCount,
      "new-nigerian-percent": (rank) => rank.newNigerianPercentage,
      "unique-invite-links": (rank) => rank.uniqueInviteLinks,
      "messages-per-day": (rank) => rank.messagesPerDay,
    };
  const sortedRanks = [...ranks].sort((a, b) => {
    const difference = sortValues[sortBy](a) - sortValues[sortBy](b);
    if (difference !== 0) return sortOrder === "asc" ? difference : -difference;
    if (b.totalMembers !== a.totalMembers) {
      return b.totalMembers - a.totalMembers;
    }
    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });
  const columns = [
    "Group",
    "In Group",
    "Members",
    "Nigerian",
    "Observed Joins",
    "New Nigerian",
    "Unique Invites",
    "Msgs/day",
    "Score",
  ];
  const rows = sortedRanks.map((rank) => ({
    Group: normalizeRankGroupName(rank.subject),
    "In Group": formatTenureDays(rank),
    Members: rank.totalMembers,
    Nigerian: `${rank.nigerianCount} (${rank.nigerianPercentage.toFixed(1)}%)`,
    "Observed Joins": `${rank.newMembers} (${rank.joinRatePerDay.toFixed(2)} / day)`,
    "New Nigerian": `${rank.newNigerianCount} (${rank.newNigerianPercentage.toFixed(1)}%)`,
    "Unique Invites": rank.uniqueInviteLinks,
    "Msgs/day": rank.messagesPerDay.toFixed(2),
    Score: formatAcceptanceScore(rank.acceptanceScore, isProvisional(rank)),
  }));
  const width = process.stdout.columns ?? 80;
  const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const stripAnsi = (value: string) => value.replace(ansiPattern, "");
  const cellWidth = (value: string | number) =>
    Array.from(stripAnsi(String(value))).length;
  const fixedWidth = columns
    .slice(1)
    .reduce(
      (total, column) =>
        total +
        Math.max(
          column.length,
          ...rows.map((row) =>
            cellWidth(String(row[column as keyof typeof row] ?? "")),
          ),
        ),
      0,
    );
  const indexWidth = String(rows.length - 1).length;
  const bordersAndPadding = 4 * (columns.length + 1) + 1;
  const groupWidth = Math.max(
    8,
    width - fixedWidth - indexWidth - bordersAndPadding,
  );
  const truncate = (name: string) => {
    const chars = Array.from(name);
    return chars.length <= groupWidth
      ? name
      : `${chars.slice(0, Math.max(1, groupWidth - 1)).join("")}…`;
  };

  console.table(rows.map((row) => ({ ...row, Group: truncate(row.Group) })));

  if (sortedRanks.some(isProvisional)) {
    console.log(
      pc.dim(
        `* Provisional (<${provisionalThresholdDays}d in group): score is dimmed until ${provisionalThresholdDays} days of observation.`,
      ),
    );
  }
}

export function printExitableAudit(
  flaggedGroups: ExitableGroupAudit[],
  totalScannedCount: number,
  options?: { roomContext?: Room | null },
): void {
  console.log(pc.cyan("\n" + "=".repeat(75)));
  const title = options?.roomContext
    ? `AUDIT RESULTS: ROOM "${options.roomContext.id.toUpperCase()}" (GROUPS RECOMMENDED TO LEAVE OR DELETE)`
    : "AUDIT RESULTS: GROUPS RECOMMENDED TO LEAVE OR DELETE";
  console.log(pc.bold(pc.cyan(title)));
  console.log("=".repeat(75));
  if (options?.roomContext) {
    console.log(
      `${pc.bold("Room ID:")}              ${pc.yellow(options.roomContext.id)}`,
    );
  }
  console.log(
    `${pc.bold("Total Groups Scanned:")} ${pc.white(totalScannedCount.toLocaleString())}`,
  );
  const flaggedBadge =
    flaggedGroups.length > 0
      ? pc.bold(pc.red(`${flaggedGroups.length} group(s)`))
      : pc.bold(pc.green("0 groups (None)"));
  console.log(`${pc.bold("Groups Flagged:")}       ${flaggedBadge}`);
  console.log("-".repeat(75));

  console.log(pc.bold(pc.cyan("FLAGGED GROUPS:")));

  if (flaggedGroups.length === 0) {
    console.log(
      pc.green(
        "\n  None! All scanned groups appear active, healthy, and relevant.",
      ),
    );
  } else {
    flaggedGroups.forEach((item, idx) => {
      const num = pc.dim((idx + 1).toString().padStart(2, " ") + ".");
      const statusBadge = pc.bold(pc.red("[FLAGGED]"));

      const isRoot = item.isCommunityRoot;
      const isAnn = item.isAnnouncement;
      const typeBadge = isRoot
        ? ` ${pc.magenta(pc.bold("[Community]"))}`
        : isAnn
          ? ` ${pc.yellow("[Announcement Group]")}`
          : "";

      const commText = item.communityName
        ? item.communityName
        : "None (Standalone)";

      const memberText =
        item.totalMembers > 0
          ? ` (${item.totalMembers.toLocaleString()} members)`
          : "";

      console.log(
        `\n  ${num} ${statusBadge}${typeBadge} ${pc.bold(item.subject)}${pc.dim(memberText)}`,
      );
      console.log(`     ${pc.dim("Community:")}   ${pc.white(commText)}`);
      console.log(`     ${pc.dim("Flag reason:")} ${pc.red(item.reason)}`);
      console.log(`     ${pc.dim("Details:")}     ${pc.white(item.details)}`);
    });
  }

  console.log("\n" + "=".repeat(75));
  if (flaggedGroups.length > 0) {
    console.log(
      pc.red(
        pc.bold(
          `Audit complete: ${flaggedGroups.length} of ${totalScannedCount} scanned groups are recommended for leaving or deleting.`,
        ),
      ),
    );
  } else {
    console.log(
      pc.green(
        pc.bold(
          "Audit complete: No groups flagged. All groups appear healthy.",
        ),
      ),
    );
  }
  console.log("=".repeat(75) + "\n");
}

export async function createRoomInteractive(
  groups: GroupSummary[],
  id: string,
): Promise<Room | null> {
  const cleanId = id.trim().toLowerCase();

  if (getRoomById(cleanId)) {
    console.error(
      pc.red(`\n❌ Error: A room with ID '${cleanId}' already exists.\n`),
    );
    return null;
  }

  const rooms = getRooms();
  const otherRoomsResolved = rooms.map((r) => resolveRoomGroups(r, groups));
  const otherRoomJidStrings = new Set(
    otherRoomsResolved.flatMap((res) => res.activeJidStrings),
  );
  const ignoredJids = getIgnoredJidSet();

  const availableGroups = groups.filter(
    (g) =>
      !otherRoomJidStrings.has(g.jidString) &&
      !ignoredJids.has(g.jidString.toLowerCase()),
  );

  if (availableGroups.length === 0) {
    console.log(
      pc.yellow(
        `\nNo groups available to add to new room '${cleanId}'. (All groups are already in other rooms or marked as ignored).\n`,
      ),
    );
    return null;
  }

  console.log(pc.cyan(`\n🏠 Creating Room '${pc.bold(cleanId)}'\n`));
  console.log(pc.dim("Select the WhatsApp groups to include in this room:"));

  const selectedGroupJidStrings = await searchCheckbox<string>({
    message: `Select groups for room '${cleanId}' (Type to filter, Space to check, Enter to submit):`,
    pageSize: 16,
    required: true,
    choices: availableGroups.map((g) => ({
      name: formatGroupLabel(g),
      value: g.jidString,
      category: g.communityName ?? "Standalone Groups",
    })),
  });

  const selectedGroups = groups.filter((g) =>
    selectedGroupJidStrings.includes(g.jidString),
  );
  const groupNames = selectedGroups.map((g) => g.subject);

  const targetList = cleanId;

  const room: Room = {
    id: cleanId,
    groupIds: selectedGroupJidStrings,
    groupJidRowIds: selectedGroupJidStrings,
    groupNames,
    targetList,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  saveRoom(room);

  console.log(
    pc.green(
      `\n✅ Room '${pc.bold(room.id)}' created successfully with ${selectedGroupJidStrings.length} groups! (List: ${room.id})\n`,
    ),
  );
  return room;
}

export async function addGroupsToRoomInteractive(
  groups: GroupSummary[],
  initialId?: string,
): Promise<void> {
  const rooms = getRooms();
  if (rooms.length === 0) {
    console.log(
      pc.yellow("\nNo rooms found. Use 'wape rooms new <id>' to create one.\n"),
    );
    return;
  }

  let roomId = initialId?.trim().toLowerCase();
  if (roomId) {
    if (!getRoomById(roomId)) {
      console.error(
        pc.red(
          `\n❌ Error: Room '${initialId}' not found. Use 'wape rooms list' to see all rooms.\n`,
        ),
      );
      process.exit(1);
    }
  } else {
    roomId = await select<string>({
      message: "Select room to add groups to:",
      choices: rooms.map((r) => {
        const ids = r.groupIds ?? r.groupJidRowIds ?? [];
        return {
          name: `${r.id} ${pc.dim(`(${ids.length} groups)`)}`,
          value: r.id,
        };
      }),
    });
  }

  const room = getRoomById(roomId);
  if (!room) return;

  const resolved = resolveRoomGroups(room, groups);

  const otherRoomsResolved = rooms
    .filter((r) => r.id.toLowerCase() !== room.id.toLowerCase())
    .map((r) => resolveRoomGroups(r, groups));

  const otherRoomJidStrings = new Set(
    otherRoomsResolved.flatMap((res) => res.activeJidStrings),
  );
  const otherRoomJidRowIds = new Set(
    otherRoomsResolved.flatMap((res) => res.activeJidRowIds),
  );
  const existingJidStrings = new Set(resolved.activeJidStrings);
  const existingJidRowIds = new Set(resolved.activeJidRowIds);
  const ignoredJids = getIgnoredJidSet();

  const availableGroups = groups.filter(
    (g) =>
      !existingJidStrings.has(g.jidString) &&
      !existingJidRowIds.has(g.jidRowId) &&
      !otherRoomJidStrings.has(g.jidString) &&
      !otherRoomJidRowIds.has(g.jidRowId) &&
      !ignoredJids.has(g.jidString.toLowerCase()),
  );

  if (availableGroups.length === 0) {
    console.log(
      pc.yellow(
        `\nNo new groups available to add to room '${room.id}'. (All groups are already in this room, included in other rooms, or marked as ignored).\n`,
      ),
    );
    return;
  }

  const selectedGroupJidStrings = await searchCheckbox<string>({
    message: `Select groups to add to room '${room.id}' (Type to filter, Space to check, Enter to submit):`,
    pageSize: 16,
    required: true,
    choices: availableGroups.map((g) => ({
      name: formatGroupLabel(g),
      value: g.jidString,
      category: g.communityName ?? "Standalone Groups",
    })),
  });

  if (selectedGroupJidStrings.length === 0) {
    console.log(pc.yellow("\nNo groups were selected.\n"));
    return;
  }

  const selectedGroupObjects = groups.filter((g) =>
    selectedGroupJidStrings.includes(g.jidString),
  );

  const currentIds = room.groupIds ?? room.groupJidRowIds ?? [];
  room.groupIds = [...currentIds, ...selectedGroupJidStrings];
  room.groupJidRowIds = room.groupIds;
  room.groupNames = [
    ...(room.groupNames ?? []),
    ...selectedGroupObjects.map((g) => g.subject),
  ];

  saveRoom(room);

  console.log(
    pc.green(
      `\n✅ Added ${selectedGroupJidStrings.length} group(s) to room '${pc.bold(room.id)}' (${room.groupIds.length} total groups now):`,
    ),
  );
  selectedGroupObjects.forEach((g, idx) => {
    console.log(
      `  ${pc.bold((idx + 1).toString().padStart(2, " "))}. ${formatGroupLabel(g)}`,
    );
  });
  console.log("");
}

export async function removeGroupsFromRoomInteractive(
  groups: GroupSummary[],
  initialId?: string,
): Promise<void> {
  const rooms = getRooms();
  if (rooms.length === 0) {
    console.log(
      pc.yellow("\nNo rooms found. Use 'wape rooms new <id>' to create one.\n"),
    );
    return;
  }

  let roomId = initialId?.trim().toLowerCase();
  if (roomId) {
    if (!getRoomById(roomId)) {
      console.error(
        pc.red(
          `\n❌ Error: Room '${initialId}' not found. Use 'wape rooms list' to see all rooms.\n`,
        ),
      );
      process.exit(1);
    }
  } else {
    roomId = await select<string>({
      message: "Select room to remove groups from:",
      choices: rooms.map((r) => {
        const ids = r.groupIds ?? r.groupJidRowIds ?? [];
        return {
          name: `${r.id} ${pc.dim(`(${ids.length} groups)`)}`,
          value: r.id,
        };
      }),
    });
  }

  const room = getRoomById(roomId);
  if (!room) return;

  const resolved = resolveRoomGroups(room, groups);

  if (resolved.resolvedItems.length === 0) {
    console.log(pc.yellow(`\nRoom '${room.id}' has no groups to remove.\n`));
    return;
  }

  const sortedItems = [...resolved.resolvedItems].sort((a, b) => {
    if (a.isMissing !== b.isMissing) return a.isMissing ? 1 : -1;

    const isCommA = Boolean(a.communityName);
    const isCommB = Boolean(b.communityName);
    if (isCommA !== isCommB) return isCommA ? -1 : 1;

    if (
      a.communityName &&
      b.communityName &&
      a.communityName !== b.communityName
    ) {
      return a.communityName.localeCompare(b.communityName, undefined, {
        sensitivity: "base",
      });
    }

    if (a.communityName && b.communityName) {
      const typeRank = (g: typeof a) => {
        if (g.isCommunityRoot ?? g.groupType === 1) return 1;
        if (g.isAnnouncement ?? g.groupType === 3) return 2;
        if (g.isSubgroup ?? (g.groupType === 2 || g.groupType === 6)) return 3;
        return 4;
      };
      const rankDiff = typeRank(a) - typeRank(b);
      if (rankDiff !== 0) return rankDiff;
    }

    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });

  const choices = sortedItems.map((item) => {
    if (!item.isMissing) {
      return {
        name: formatGroupLabel(item),
        value: item.id,
        category: item.communityName ?? "Standalone Groups",
      };
    }
    return {
      name: `${pc.red("[⚠️ MISSING / EXITED]")} ${pc.strikethrough(pc.dim(item.subject))} ${pc.dim(`(ID: ${item.id})`)}`,
      value: item.id,
      category: "Missing / Exited Groups",
    };
  });

  const selectedIdsToRemove = await searchCheckbox<string | number>({
    message: `Select groups to remove from room '${room.id}' (Type to filter, Space to check, Enter to submit):`,
    pageSize: 16,
    required: true,
    choices,
  });

  if (selectedIdsToRemove.length === 0) {
    console.log(pc.yellow("\nNo groups were selected for removal.\n"));
    return;
  }

  const removeSet = new Set(selectedIdsToRemove);
  const remainingIds: (string | number)[] = [];
  const remainingNames: string[] = [];

  resolved.resolvedItems.forEach((item) => {
    if (!removeSet.has(item.id)) {
      remainingIds.push(item.id);
      remainingNames.push(item.subject);
    }
  });

  room.groupIds = remainingIds;
  room.groupJidRowIds = remainingIds;
  room.groupNames = remainingNames;

  saveRoom(room);

  const removedJids = selectedIdsToRemove.map((id) => String(id));
  const contactsToRemove = getContactsForGroupJids(removedJids);
  const removeResult =
    contactsToRemove.size > 0
      ? removeContactsFromList(room.id, contactsToRemove)
      : null;

  console.log(
    pc.green(
      `\n✅ Removed ${selectedIdsToRemove.length} group(s) from room '${room.id}' (${room.groupIds.length} groups remaining).`,
    ),
  );
  if (removeResult && removeResult.removedCount > 0) {
    console.log(
      pc.green(
        `   Removed ${removeResult.removedCount} contact(s) from room '${room.id}' (${removeResult.totalCount} contacts remaining).\n`,
      ),
    );
  } else {
    console.log();
  }
}

export async function manageRoomsMenu(groups: GroupSummary[]): Promise<void> {
  while (true) {
    const rooms = getRooms();
    const action = await select<"list" | "add" | "remove" | "ignored" | "exit">(
      {
        message: `🏠 Wape Room Management Menu (${rooms.length} rooms configured):`,
        choices: [
          { name: "📋 View all rooms", value: "list" },
          ...(rooms.length > 0
            ? [
                {
                  name: "➕ Add new groups to a room",
                  value: "add" as const,
                },
                {
                  name: "➖ Remove existing groups from a room",
                  value: "remove" as const,
                },
              ]
            : []),
          { name: "🚫 View ignored groups", value: "ignored" as const },
          { name: "🔙 Exit room manager", value: "exit" },
        ],
      },
    );

    if (action === "list") {
      printRoomsTable(rooms, groups);
    } else if (action === "add") {
      await addGroupsToRoomInteractive(groups);
    } else if (action === "remove") {
      await removeGroupsFromRoomInteractive(groups);
    } else if (action === "ignored") {
      printIgnoredGroups(groups);
    } else if (action === "exit") {
      break;
    }
  }
}
