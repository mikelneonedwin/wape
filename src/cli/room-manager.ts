import { isAnnouncementGroupLike } from "../services/extract/community-names";
import { getRoomTargetListName } from "../services/store/rooms";
import { getRoomGroupIds } from "../services/store/room-group-keys";
import pc from "picocolors";
import {
  MINIMUM_OBSERVATION_DAYS,
  collapseCommunityGroups,
  resolveRoomGroups,
  type GroupSummary,
  type RoomGroupRank,
} from "../services/extractor";
import {
  getContactsForGroupJids,
  getListContactCount,
  getIgnoredJidSet,
  getRoomById,
  getRooms,
  isGroupInRoom,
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

export function formatContactSourceReport(
  provenance: NonNullable<
    ReturnType<typeof import("../services/wape-store").getContactProvenance>
  >,
  normalizedPhone: string,
  options?: { roomId?: string },
): string {
  const roomFilter = options?.roomId?.trim().toLowerCase();
  if (roomFilter) {
    const roomGroups = provenance.groups.filter((g) =>
      g.rooms?.some((r) => r.toLowerCase() === roomFilter),
    );
    if (roomGroups.length === 0) {
      return "";
    }

    const lines = [
      pc.cyan("\n" + "=".repeat(66)),
      pc.bold(
        pc.cyan(
          `📱 CONTACT SOURCE REPORT: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})`,
        ),
      ),
      "=".repeat(66),
      pc.bold(pc.underline(`\nIDENTIFIED GROUPS (Room: ${roomFilter}):`)),
      ...roomGroups.map(
        (g, gIdx) =>
          `  ${pc.bold(`${gIdx + 1}.`)} ${formatProvenanceGroupItem(g)}`,
      ),
      "",
    ];
    return lines.join("\n");
  }

  if (
    provenance.groups.length === 0 &&
    provenance.rooms.length === 0 &&
    provenance.lists.length === 0
  ) {
    return pc.yellow(
      `\nNo provenance records found for contact: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})\n`,
    );
  }

  const lines = [
    pc.cyan("\n" + "=".repeat(66)),
    pc.bold(
      pc.cyan(
        `📱 CONTACT SOURCE REPORT: ${formatPhoneNumber(normalizedPhone)} (${normalizedPhone})`,
      ),
    ),
    "=".repeat(66),
    `${pc.bold("Total Groups Identified In:")} ${pc.magenta(provenance.totalGroupsCount.toString())}`,
  ];

  if (provenance.groups.length > 0) {
    lines.push(pc.bold(pc.underline("\nIDENTIFIED GROUPS:")));
    provenance.groups.forEach((g, gIdx) => {
      lines.push(
        `  ${pc.bold(`${gIdx + 1}.`)} ${formatProvenanceGroupItem(g)}`,
      );
    });
  }

  lines.push(pc.bold(pc.underline("\nROOMS:")));
  if (provenance.rooms.length > 0) {
    provenance.rooms.forEach((r) => {
      lines.push(`  • ${pc.green(r)}`);
      const matchingGroups = provenance.groups.filter((g) =>
        g.rooms?.includes(r),
      );
      if (matchingGroups.length > 0) {
        matchingGroups.forEach((g) => {
          const comm = g.communityName
            ? `${pc.cyan(`[🏛️ ${g.communityName}]`)} `
            : "";
          lines.push(`    • ${comm}${g.subject}`);
        });
      } else {
        lines.push(`    • ${pc.dim("(Present via list only)")}`);
      }
    });
  } else {
    lines.push(pc.dim("  (None)"));
  }

  if (provenance.lists.length > 0) {
    lines.push(pc.bold(pc.underline("\nPRESENT IN LISTS:")));
    provenance.lists.forEach((l) => {
      lines.push(`  • ${pc.green(l)}`);
    });
  }
  lines.push("\n" + "=".repeat(66) + "\n");
  return lines.join("\n");
}

export function printContactSourceReport(
  provenance: NonNullable<
    ReturnType<typeof import("../services/wape-store").getContactProvenance>
  >,
  normalizedPhone: string,
  options?: { roomId?: string },
): void {
  const report = formatContactSourceReport(
    provenance,
    normalizedPhone,
    options,
  );
  if (report) {
    console.log(report);
  }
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
  const isAnn = isAnnouncementGroupLike(group);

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
    const ranked = [...collapseCommunityGroups(groups)].sort((a, b) => {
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

  const displayGroups = collapseCommunityGroups(groups);

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(
      pc.cyan(
        `👥 ACTIVE WHATSAPP GROUPS${roomSuffix} (${displayGroups.length} total)`,
      ),
    ),
  );
  console.log("=".repeat(75) + "\n");

  const communityMap = new Map<string, GroupSummary[]>();
  const standaloneItems: GroupSummary[] = [];

  for (const g of displayGroups) {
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
        if (isAnnouncementGroupLike(g)) return 2;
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
      const isAnn = isAnnouncementGroupLike(item);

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

function formatGroupLookupContext(result: GroupLookupResult): string {
  if (result.isCommunity && !result.isAnnouncement) {
    return `${pc.magenta(pc.bold("[🏛️ Community]"))} • `;
  }
  if (result.communityName) {
    const announcement = result.isAnnouncement
      ? ` ${pc.yellow("[Announcement]")}`
      : "";
    return `${pc.cyan(`[🏛️  ${result.communityName}]`)}${announcement} • `;
  }
  if (result.isAnnouncement) {
    return `${pc.yellow("[Announcement]")} • `;
  }
  return `${pc.dim("[Standalone]")} • `;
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
    const community = formatGroupLookupContext(result);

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

    const entity = result.isCommunity ? "community" : "group";
    if (result.status === "still-in") {
      details.push(
        isAdhocChecked
          ? `${checkedOwnerSubject} is still in this ${entity}.`
          : `You're still in this ${entity}.`,
      );
    } else if (result.status === "left" && result.inCurrentBackup) {
      details.push(
        isAdhocChecked
          ? `${checkedOwnerSubject} left this ${entity}, but it is still in the checked backup.`
          : `You left this ${entity}, but it is still in your current backup.`,
      );
    } else if (result.status === "left") {
      details.push(
        `You were in this ${entity}, and it is no longer in your current backup.`,
      );
    } else if (result.status === "not-in-your-backup" && isAdhocChecked) {
      details.push(
        hasOwnEvidence
          ? `You were in this ${entity} in your own scan history, but it is not in the checked one-off backup.`
          : "It is not in the checked one-off backup either.",
      );
    } else if (
      result.status === "not-in-your-backup" &&
      !hasOwnEvidence &&
      result.hasOneoffHistory
    ) {
      details.push(
        `No record of you being in this ${entity}. It was only seen in one-off collections.`,
      );
    } else if (result.status === "unknown" && result.inCurrentBackup) {
      details.push(
        `This ${entity} is in the backup with no recorded participants, so membership cannot be told from the backup.`,
      );
    } else if (result.status === "unknown" && result.hasOwnHistory) {
      details.push(
        `You were in this ${entity}, but the current backup could not be checked.`,
      );
    } else if (result.status === "unknown" && result.hasOneoffHistory) {
      details.push(
        `This ${entity} was seen in a one-off scan, but the current backup could not be checked.`,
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
    const listName = getRoomTargetListName(r);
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

  const listName = getRoomTargetListName(room);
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
  const displayItems = collapseCommunityGroups(resolved.resolvedItems);

  if (displayItems.length === 0) {
    console.log(pc.yellow(`\nNo groups configured in room '${room.id}'.\n`));
    return;
  }

  console.log(
    pc.cyan(
      `\n📋 Groups in room '${pc.bold(room.id)}' (${displayItems.length} groups):\n`,
    ),
  );

  const communityMap = new Map<string, typeof displayItems>();
  const standaloneItems: typeof displayItems = [];

  for (const item of displayItems) {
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
        if (isAnnouncementGroupLike(g)) return 2;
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
      const isAnn = isAnnouncementGroupLike(item);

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

export const ROOM_RANK_SORT_FIELDS = [
  "acceptance-score",
  "strict-acceptance-score",
  "members",
  "nigerian-count",
  "nigerian-percent",
  "new-members",
  "join-rate",
  "new-nigerian-count",
  "new-nigerian-percent",
  "unique-invite-links",
  "novel-nigerian",
  "novel-invites",
  "messages-per-day",
] as const;

export type RoomRankSortField = (typeof ROOM_RANK_SORT_FIELDS)[number];

export type RoomRankScoreMode = "normal" | "strict" | "compare";

/** The score one rank row shows in a mode; compare displays both. */
export function getRankScore(
  rank: RoomGroupRank,
  mode: Exclude<RoomRankScoreMode, "compare">,
): number {
  return mode === "strict"
    ? (rank.strictAcceptanceScore ?? rank.acceptanceScore)
    : rank.acceptanceScore;
}

/** A group the backup says the owner has left or been removed from. */
export function isExitedRank(rank: RoomGroupRank): boolean {
  return rank.isExited === true;
}

export type AcceptanceScoreTier = "red" | "yellow" | "white" | "green";

export function getAcceptanceScoreTier(score: number): AcceptanceScoreTier {
  if (score >= 9) return "green";
  if (score >= 7) return "white";
  if (score >= 4) return "yellow";
  return "red";
}

/**
 * Phone coverage below which the Nigerian percentage is more guess than
 * measurement. This is display honesty only: the score itself is unchanged.
 */
export const MIN_TRUSTWORTHY_PHONE_COVERAGE = 0.25;

export function hasLowPhoneCoverage(rank: RoomGroupRank): boolean {
  if (rank.identifiableMembers === undefined) return false;
  if (rank.totalMembers <= 0) return false;
  return (
    rank.identifiableMembers / rank.totalMembers <
    MIN_TRUSTWORTHY_PHONE_COVERAGE
  );
}

export type ScoreDisplayColor = AcceptanceScoreTier | "dim";

/**
 * The colour a score is shown in. Provisional scores are dimmed whatever
 * their tier, matching the asterisked treatment in the rank table, and
 * everything that displays a score or a score derived position, such as
 * the phone picker numbers, takes its colour from here so they always
 * agree with the table.
 */
export function getScoreDisplayColor(
  score: number,
  options: { provisional?: boolean; exited?: boolean } = {},
): ScoreDisplayColor {
  // A group you are no longer in is never a keeper, whatever it scored.
  if (options.exited) return "red";
  return options.provisional ? "dim" : getAcceptanceScoreTier(score);
}

function colorizeScoreText(text: string, color: ScoreDisplayColor): string {
  switch (color) {
    case "green":
      return pc.bold(pc.green(text));
    case "white":
      return pc.bold(pc.white(text));
    case "yellow":
      return pc.bold(pc.yellow(text));
    case "red":
      return pc.bold(pc.redBright(text));
    case "dim":
      return pc.dim(text);
  }
}

function formatAcceptanceScore(
  score: number,
  options: {
    provisional?: boolean;
    lowCoverage?: boolean;
    exited?: boolean;
  } = {},
): string {
  // There is no score to judge: the group is already gone. The word takes the
  // red tier colour so the row reads as leave-tier at a glance.
  if (options.exited) {
    return colorizeScoreText("exit", "red");
  }
  const marks = `${options.provisional ? "*" : ""}${options.lowCoverage ? "?" : ""}`;
  return colorizeScoreText(
    `${score.toFixed(1)}${marks}`,
    getScoreDisplayColor(score, { provisional: options.provisional ?? false }),
  );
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

/**
 * The rank table and phone picker show a community's own rows (its root chat
 * and announcement group) in blue, and every other row in white. A plain
 * group that merely belongs to a community stays white, so blue marks what is
 * a community rather than what is inside one.
 */
function isCommunityRank(rank: RoomGroupRank): boolean {
  return rank.isCommunityRoot === true || rank.isAnnouncement === true;
}

function colorRankGroupName(name: string, isCommunity: boolean): string {
  return isCommunity ? pc.blue(name) : pc.white(name);
}

/**
 * The rank table and phone picker leave communities and provisional scores
 * out by default, since a community group is not a plain chat and a score
 * from under a week of observation is not settled. Each is brought back by
 * its own flag.
 */
export function filterRoomRanks(
  ranks: RoomGroupRank[],
  options: {
    days: number;
    includeCommunities?: boolean;
    includeProvisional?: boolean;
  },
): RoomGroupRank[] {
  return ranks.filter((rank) => {
    // An exit is always worth surfacing, whatever the default filters say:
    // it is a fact about membership, not an unsettled score or a community
    // detail. It is shown in the red tier instead of a score.
    if (isExitedRank(rank)) return true;
    if (!options.includeCommunities && rank.communityName != null) return false;
    if (!options.includeProvisional && isProvisionalRank(rank, options.days))
      return false;
    return true;
  });
}

/**
 * Splits ranked groups into the ones this room still ranks and the ones its
 * saved rank ignores hide. Ignores match on JID, so they survive a group
 * being renamed.
 */
export function partitionRoomRanksByIgnores(options: {
  ranks: RoomGroupRank[];
  ignoredGroupJids: Set<string>;
  jidStringByRowId: Map<number, string>;
}): { kept: RoomGroupRank[]; ignored: RoomGroupRank[] } {
  const { ranks, ignoredGroupJids, jidStringByRowId } = options;
  const kept: RoomGroupRank[] = [];
  const ignored: RoomGroupRank[] = [];
  for (const rank of ranks) {
    const jid = jidStringByRowId.get(rank.groupJidRowId)?.trim().toLowerCase();
    const isIgnored = jid !== undefined && ignoredGroupJids.has(jid);
    (isIgnored ? ignored : kept).push(rank);
  }
  return { kept, ignored };
}

/**
 * Explains an empty rank table when every ranked group was filtered out,
 * naming only the flags that were not already passed.
 */
export function formatAllRanksHiddenMessage(options: {
  roomId: string;
  rankedCount: number;
  includeCommunities?: boolean;
  includeProvisional?: boolean;
}): string {
  const hiddenBy = [
    options.includeCommunities ? null : "community groups",
    options.includeProvisional ? null : "provisional scores",
  ].filter((label): label is string => label !== null);
  const flags = [
    options.includeCommunities ? null : "--include-communities",
    options.includeProvisional ? null : "--include-provisional",
  ].filter((flag): flag is string => flag !== null);
  return `No groups to rank in room '${options.roomId}': all ${options.rankedCount} are hidden because ${hiddenBy.join(" and ")} are left out by default. Pass ${flags.join(" or ")} to include them.`;
}

export function getProvisionalThresholdDays(days: number): number {
  return Math.min(MINIMUM_OBSERVATION_DAYS, Math.max(1, days));
}

export function isProvisionalRank(rank: RoomGroupRank, days: number): boolean {
  // An exited group is a fact, not an estimate: there is nothing left to
  // observe, so it is never hidden or dimmed as provisional.
  if (isExitedRank(rank)) return false;
  return (
    rank.tenureDays !== null &&
    rank.tenureDays !== undefined &&
    rank.tenureDays < getProvisionalThresholdDays(days)
  );
}

const roomRankSortValues: Record<
  RoomRankSortField,
  (rank: RoomGroupRank) => number
> = {
  "acceptance-score": (rank) => rank.acceptanceScore,
  "strict-acceptance-score": (rank) =>
    rank.strictAcceptanceScore ?? rank.acceptanceScore,
  members: (rank) => rank.totalMembers,
  "nigerian-count": (rank) => rank.nigerianCount,
  "nigerian-percent": (rank) => rank.nigerianPercentage,
  "new-members": (rank) => rank.newMembers,
  "join-rate": (rank) => rank.joinRatePerDay,
  "new-nigerian-count": (rank) => rank.newNigerianCount,
  "new-nigerian-percent": (rank) => rank.newNigerianPercentage,
  "unique-invite-links": (rank) => rank.uniqueInviteLinks,
  "novel-nigerian": (rank) => rank.novelNigerianCount ?? rank.newNigerianCount,
  "novel-invites": (rank) => rank.novelInviteLinks ?? rank.uniqueInviteLinks,
  "messages-per-day": (rank) => rank.messagesPerDay,
};

/**
 * Sorts ranked groups by one field, the way the printed rank table and the
 * interactive phone picker order their rows.
 */
export function sortRoomRanks(
  ranks: RoomGroupRank[],
  sortBy: RoomRankSortField = "acceptance-score",
  sortOrder: "asc" | "desc" = "desc",
): RoomGroupRank[] {
  return [...ranks].sort((a, b) => {
    // Groups the owner is no longer in are not candidates, so they stay at
    // the bottom of every sort, whatever field or order is chosen, instead
    // of ranking on stats that no longer matter.
    const exitedA = isExitedRank(a);
    const exitedB = isExitedRank(b);
    if (exitedA !== exitedB) return exitedA ? 1 : -1;
    const difference =
      roomRankSortValues[sortBy](a) - roomRankSortValues[sortBy](b);
    if (difference !== 0) return sortOrder === "asc" ? difference : -difference;
    if (b.totalMembers !== a.totalMembers) {
      return b.totalMembers - a.totalMembers;
    }
    return a.subject.localeCompare(b.subject, undefined, {
      sensitivity: "base",
    });
  });
}

/**
 * The order of the printed rank table: the same field and direction the
 * table uses, including its default of the shown score descending, so
 * anything quoting a group's table row number agrees with the table.
 */
export function sortRanksForRankTable(
  ranks: RoomGroupRank[],
  options: {
    sortBy?: RoomRankSortField;
    sortOrder?: "asc" | "desc";
    scoreMode?: RoomRankScoreMode;
  } = {},
): RoomGroupRank[] {
  // The table follows the score it shows: the strict view sorts by the
  // strict score unless --sort-by asks for another field.
  const sortBy =
    options.sortBy ??
    (options.scoreMode === "strict"
      ? "strict-acceptance-score"
      : "acceptance-score");
  return sortRoomRanks(ranks, sortBy, options.sortOrder ?? "desc");
}

export function formatRankPosition(
  rank: RoomGroupRank,
  index: number,
  days: number,
  scoreMode: Exclude<RoomRankScoreMode, "compare"> = "normal",
): string {
  return colorizeScoreText(
    `#${index + 1}`,
    getScoreDisplayColor(getRankScore(rank, scoreMode), {
      provisional: isProvisionalRank(rank, days),
      exited: isExitedRank(rank),
    }),
  );
}

export function formatRankChoiceLabel(
  rank: RoomGroupRank,
  index: number,
  days: number,
  scoreMode: Exclude<RoomRankScoreMode, "compare"> = "normal",
): string {
  const scoreValue = getRankScore(rank, scoreMode);
  const exited = isExitedRank(rank);
  const provisional = isProvisionalRank(rank, days);
  const lowCoverage = hasLowPhoneCoverage(rank);
  const position = formatRankPosition(rank, index, days, scoreMode);
  const score = formatAcceptanceScore(scoreValue, {
    provisional,
    lowCoverage,
    exited,
  });
  const tier = getAcceptanceScoreTier(scoreValue);
  const tierWord = exited
    ? "exited"
    : tier === "green"
      ? "keeper"
      : tier === "white"
        ? "productive"
        : tier === "yellow"
          ? "probation"
          : "leave";
  const subject = colorRankGroupName(
    normalizeRankGroupName(rank.subject),
    isCommunityRank(rank),
  );
  const provisionalSuffix = provisional ? pc.yellow(" · * provisional") : "";
  const coverageSuffix = lowCoverage
    ? pc.yellow(" · ? low phone coverage")
    : "";
  const modeSuffix = scoreMode === "strict" ? pc.dim(" · strict") : "";
  return `${position} ${pc.dim(formatTenureDays(rank))} ${subject} ${pc.dim(`· score ${score} (${tierWord}) · ${rank.totalMembers.toLocaleString()} members · ${rank.nigerianPercentage.toFixed(1)}% Nigerian`)}${provisionalSuffix}${coverageSuffix}${modeSuffix}`;
}

export function printRoomRank(
  room: Room,
  ranks: RoomGroupRank[],
  days: number,
  options: {
    sortBy?: RoomRankSortField;
    sortOrder?: "asc" | "desc";
    scoreMode?: RoomRankScoreMode;
  } = {},
): void {
  if (ranks.length === 0) {
    console.log(pc.yellow(`\nNo active groups found in room '${room.id}'.\n`));
    return;
  }

  const scoreMode = options.scoreMode ?? "normal";
  const modeLabel =
    scoreMode === "compare"
      ? " · COMPARE (normal / strict)"
      : scoreMode === "strict"
        ? " · STRICT (saved contacts removed)"
        : "";
  console.log(
    pc.cyan(
      `\nROOM RANK: ${room.id.toUpperCase()} (${ranks.length} groups)${modeLabel}`,
    ),
  );
  const provisionalThresholdDays = getProvisionalThresholdDays(days);
  const isProvisional = (rank: RoomGroupRank) => isProvisionalRank(rank, days);
  const sortedRanks = sortRanksForRankTable(ranks, {
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    scoreMode,
  });
  const scoreColumns =
    scoreMode === "compare"
      ? ["Score", "Strict"]
      : [scoreMode === "strict" ? "Strict" : "Score"];
  const columns = [
    "Group",
    "In Group",
    "Members",
    "Nigerian",
    "New Nigerian",
    "Novel (N/L)",
    "Msgs/day",
    "Eff/day",
    "Spam",
    ...scoreColumns,
  ];
  const rows = sortedRanks.map((rank) => {
    const novelNums = rank.novelNigerianCount ?? rank.newNigerianCount;
    const novelLinks = rank.novelInviteLinks ?? rank.uniqueInviteLinks;
    // Only an explicit zero means nothing resolved; older rank data without
    // the field still prints the percentage it was computed from.
    const hasResolvedPhones = rank.identifiableMembers !== 0;
    const scoreOptions = {
      provisional: isProvisional(rank),
      lowCoverage: hasLowPhoneCoverage(rank),
      exited: isExitedRank(rank),
    };
    const normalScore = formatAcceptanceScore(
      rank.acceptanceScore,
      scoreOptions,
    );
    const strictScore = formatAcceptanceScore(
      getRankScore(rank, "strict"),
      scoreOptions,
    );
    const scoreCells =
      scoreMode === "compare"
        ? { Score: normalScore, Strict: strictScore }
        : scoreMode === "strict"
          ? { Strict: strictScore }
          : { Score: normalScore };
    return {
      rank,
      cells: {
        Group: normalizeRankGroupName(rank.subject),
        "In Group": formatTenureDays(rank),
        Members: rank.totalMembers,
        Nigerian: hasResolvedPhones
          ? `${rank.nigerianCount} (${rank.nigerianPercentage.toFixed(1)}%)`
          : "n/a",
        "New Nigerian": `${rank.newNigerianCount} (${rank.newNigerianPercentage.toFixed(1)}%)`,
        "Novel (N/L)": `${novelNums} / ${novelLinks}`,
        "Msgs/day": rank.messagesPerDay.toFixed(2),
        "Eff/day": rank.effectiveMessagesPerDay.toFixed(2),
        Spam: `${Math.round(rank.spamShare * 100)}%`,
        ...scoreCells,
      },
    };
  });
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
          ...rows.map(({ cells }) =>
            cellWidth(String(cells[column as keyof typeof cells] ?? "")),
          ),
        ),
      0,
    );
  const indexWidth = String(rows.length).length;
  const bordersAndPadding = 4 * (columns.length + 1) + 1;
  // Colour escape codes count towards console.table's raw cell width even
  // though they take no space on screen, so reserve the widest hidden width
  // of the colours used.
  const groupColorOverhead = Math.max(
    colorRankGroupName("", true).length,
    colorRankGroupName("", false).length,
  );
  const groupWidth = Math.max(
    8,
    width - fixedWidth - indexWidth - bordersAndPadding - groupColorOverhead,
  );
  const truncate = (name: string) => {
    const chars = Array.from(name);
    return chars.length <= groupWidth
      ? name
      : `${chars.slice(0, Math.max(1, groupWidth - 1)).join("")}…`;
  };

  // Keyed by row number instead of using the array index, so the table's
  // first column counts from 1 and matches the numbers the phone picker
  // quotes for the same groups.
  console.table(
    Object.fromEntries(
      rows.map(({ rank, cells }, index) => [
        index + 1,
        {
          ...cells,
          Group: colorRankGroupName(
            truncate(cells.Group),
            isCommunityRank(rank),
          ),
        },
      ]),
    ),
  );

  if (sortedRanks.some(isProvisional)) {
    console.log(
      pc.dim(
        `* Provisional (<${provisionalThresholdDays}d in group): score is dimmed until ${provisionalThresholdDays} days of observation.`,
      ),
    );
  }
  if (sortedRanks.some(hasLowPhoneCoverage)) {
    console.log(
      pc.dim(
        `? Low phone coverage (<${Math.round(MIN_TRUSTWORTHY_PHONE_COVERAGE * 100)}% of members identifiable): the Nigerian percentage and score are uncertain.`,
      ),
    );
  }
  if (sortedRanks.some(isExitedRank)) {
    console.log(
      pc.dim(
        "exit marks groups you are no longer in (left or removed): they are shown in the red tier and listed last whatever the sort.",
      ),
    );
  }
  if (scoreMode === "compare") {
    console.log(
      pc.dim(
        "Score is normal reach; Strict removes members already saved as contacts from audience reach.",
      ),
    );
  } else if (scoreMode === "strict") {
    console.log(
      pc.dim(
        "Strict removes members already saved as contacts from audience reach; the table follows the strict score unless --sort-by picks another field.",
      ),
    );
  }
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
        const ids = getRoomGroupIds(r);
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

  const currentIds = getRoomGroupIds(room);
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
        const ids = getRoomGroupIds(r);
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
        if (isAnnouncementGroupLike(g)) return 2;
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
