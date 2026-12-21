import { writeFileSync } from "node:fs";
import pc from "picocolors";
import { getDatabase } from "../db";
import { ensureDecryptedDatabase } from "../services/decryptor";
import {
  detectWhatsAppOwnerIdentity,
  extractNigerianNumbersWithGroupMapping,
  fetchAllGroups,
  resolveRoomGroups,
  type GroupSummary,
} from "../services/extractor";
import { mergeContactsIntoFile } from "../services/file-manager";
import { formatPhoneNumber } from "../services/phone";
import {
  checkMonitoredContacts,
  type MonitorScannedGroup,
} from "../services/monitor";
import { formatGroupLabel } from "./room-manager";
import { input, select } from "./prompt";
import {
  findKnownOneoffLabel,
  getAllKnownLists,
  getLastAdhocScanFile,
  getRooms,
  normalizeListName,
  recordScanProvenance,
  searchOneoffGroups,
  syncRoomsBatchToStore,
  type BatchRoomScanItem,
  type BatchRoomScanProvenanceItem,
  type RecordProvenanceGroupItem,
  type Room,
} from "../services/wape-store";

export const collectRepeatable = (
  value: string,
  previous: string[] = [],
): string[] => [...previous, value];

/**
 * Joins a variadic name argument (every word typed after the command) into
 * one group name fragment with single spaces, preserving the typed case.
 * Matching itself is case-insensitive downstream.
 */
export const joinNameParts = (parts?: string | string[] | null): string =>
  (Array.isArray(parts) ? parts.join(" ") : (parts ?? ""))
    .replace(/\s+/g, " ")
    .trim();

export const toSaveLinkSources = (
  sources: { jid: string | null; firstSeenAtMs?: number | null }[],
): { groupJid: string | null; firstSeenAtMs?: number | null }[] =>
  sources
    .filter((s) => Boolean(s.jid))
    .map((s) => ({ groupJid: s.jid, firstSeenAtMs: s.firstSeenAtMs }));

export async function loadDbAndGroups(backupPath?: string, backupKey?: string) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath,
    backupKey,
  });
  const db = getDatabase(dbPath);
  const groups = await fetchAllGroups(db);
  return { db, groups };
}

// For commands that only read messages/links from the backup: resolving the
// full group + community graph first would be pure overhead.
export async function loadDb(backupPath?: string, backupKey?: string) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath,
    backupKey,
  });
  return getDatabase(dbPath);
}

export function findKnownLabelForIdentity(identity: {
  phone: string | null;
  lid: string | null;
}): string | null {
  if (!identity.phone && !identity.lid) return null;
  return findKnownOneoffLabel({
    ownerPhone: identity.phone,
    ownerLid: identity.lid,
  });
}

/**
 * Resolves the provenance label for a one-off backup from the owner identity
 * recorded inside the decrypted backup (owner phone and LID). The decryption
 * key is never part of the fingerprint, since it rotates with every backup.
 * An explicit label always wins. Otherwise, when an earlier scan recorded
 * this same owner, its label is reused so a later backup from the same
 * person is recognized without being asked again. Only a first-time owner
 * with no explicit label is prompted for, and only in an interactive
 * terminal. The returned identity is what gets stored on the source, which
 * is what makes the recognition possible next time.
 */
export async function resolveOneoffBackupLabel(options: {
  db: ReturnType<typeof getDatabase>;
  explicitLabel?: string;
  promptIfUnknown?: boolean;
  log?: (message: string) => void;
}): Promise<{
  label: string;
  ownerPhone: string | null;
  ownerLid: string | null;
}> {
  const identity = await detectWhatsAppOwnerIdentity(options.db);
  const explicitLabel = options.explicitLabel?.trim();
  if (explicitLabel) {
    return {
      label: explicitLabel,
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  const knownLabel = findKnownLabelForIdentity(identity);
  if (knownLabel) {
    const ownerText = identity.phone
      ? formatPhoneNumber(identity.phone)
      : `LID ${identity.lid}`;
    options.log?.(
      pc.dim(
        `Identified this one-off backup as "${knownLabel}" (owner ${ownerText}) from a previous scan. Reusing that label.`,
      ),
    );
    return {
      label: knownLabel,
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  if (options.promptIfUnknown && process.stdout.isTTY) {
    const ownerPromptText = identity.phone
      ? ` (detected owner: ${formatPhoneNumber(identity.phone)})`
      : identity.lid
        ? ` (detected owner LID: ${identity.lid})`
        : "";
    const entered = await input({
      message: `Enter a label for this one-off backup${ownerPromptText}:`,
      validate: (val) => (val.trim() ? true : "Backup label cannot be empty."),
    });
    return {
      label: entered.trim(),
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  return {
    label: "One-off Backup",
    ownerPhone: identity.phone,
    ownerLid: identity.lid,
  };
}

/**
 * Shapes a scan's extracted members into the group records the monitor check
 * reads, falling back to the row ID when a group's metadata is unavailable.
 */
function toMonitorGroups(
  jidRowIds: number[],
  groupPhonesMap: Map<number, Set<string>>,
  groupsByJidRowId?: Map<number, GroupSummary>,
): MonitorScannedGroup[] {
  return jidRowIds.map((jidRowId) => {
    const meta = groupsByJidRowId?.get(jidRowId);
    return {
      jid: meta?.jidString ?? String(jidRowId),
      subject: meta?.subject ?? `Group ${jidRowId}`,
      phones: groupPhonesMap.get(jidRowId) ?? [],
    };
  });
}

/**
 * Prints a one-time alert for every monitored contact found in a group a
 * scan just covered that wape had not seen them in before.
 */
function printMonitorAlerts(
  groups: MonitorScannedGroup[],
  log: (message: string) => void = console.log,
): void {
  let alerts: ReturnType<typeof checkMonitoredContacts>;
  try {
    alerts = checkMonitoredContacts(groups);
  } catch (error) {
    // Monitoring is a side channel: never let it break a scan.
    log(
      pc.dim(
        `Monitor check skipped: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return;
  }
  if (alerts.length === 0) return;
  log("");
  log(
    pc.bold(
      pc.yellow(
        `🔔 Monitored contact${alerts.length === 1 ? "" : "s"} in new group${alerts.length === 1 ? "" : "s"}:`,
      ),
    ),
  );
  for (const alert of alerts) {
    log(
      `   ${pc.bold(formatPhoneNumber(alert.phone))} just joined ${pc.cyan(`"${alert.groupSubject}"`)}`,
    );
  }
  log("");
}

/**
 * Execute scan and export on an array of group JID row IDs
 */
export async function executeGroupExport(
  db: ReturnType<typeof getDatabase>,
  targetGroupJids: number[],
  selectedGroupLabels: string[],
  options?: {
    forcedTargetList?: string;
    roomContext?: Room | null;
    scanType?: "primary" | "oneoff";
    sourceLabel?: string;
    ownerPhone?: string | null;
    ownerLid?: string | null;
    allGroups?: GroupSummary[];
    stdout?: boolean;
  },
) {
  if (targetGroupJids.length === 0) {
    console.log(pc.yellow("No groups selected for scanning."));
    return;
  }

  const groupsByJidRowId = options?.allGroups
    ? new Map(options.allGroups.map((g) => [g.jidRowId, g]))
    : undefined;

  // Confirmation view - only show for ad-hoc group selections, skip for room scans to keep output concise
  if (!options?.roomContext && !options?.stdout) {
    console.log(pc.cyan("\n" + "=".repeat(68)));
    console.log(
      pc.bold(
        pc.cyan(
          `📋 SELECTED GROUPS FOR EXPORT (${targetGroupJids.length} total):`,
        ),
      ),
    );
    console.log("=".repeat(68));
    selectedGroupLabels.forEach((label, idx) => {
      console.log(
        `  ${pc.bold((idx + 1).toString().padStart(2, " "))}. ${label}`,
      );
    });
    console.log("=".repeat(68) + "\n");

    const proceedAnswer = await input({
      message: `Proceed with extracting Nigerian contacts from these ${pc.bold(targetGroupJids.length)} group(s)? (yes/no):`,
      validate: (val) => {
        const v = val.trim().toLowerCase();
        if (v === "yes" || v === "y" || v === "no" || v === "n") return true;
        return "Please enter 'yes' (or 'y') to proceed, or 'no' (or 'n') to cancel.";
      },
    });

    if (!["yes", "y"].includes(proceedAnswer.trim().toLowerCase())) {
      console.log(pc.yellow("Operation cancelled."));
      return;
    }
  }

  if (options?.stdout) {
    console.error(
      pc.dim("\nExtracting and sieving unique Nigerian phone numbers..."),
    );
    const { uniqueNigerianNumbers: uniqueExtracts, groupCurrentPhonesMap } =
      await extractNigerianNumbersWithGroupMapping(db, targetGroupJids);
    printMonitorAlerts(
      toMonitorGroups(targetGroupJids, groupCurrentPhonesMap, groupsByJidRowId),
      console.error,
    );
    const sorted = Array.from(uniqueExtracts).sort();
    const adhocFile = getLastAdhocScanFile();
    writeFileSync(
      adhocFile,
      sorted.join("\n") + (sorted.length > 0 ? "\n" : ""),
      "utf-8",
    );
    for (const phone of sorted) {
      console.log(phone);
    }
    console.error(
      pc.dim(
        `\nSaved ${sorted.length.toLocaleString()} contact(s) to ${adhocFile}`,
      ),
    );
    return;
  }

  let targetListName: string;

  if (options?.forcedTargetList) {
    targetListName = normalizeListName(options.forcedTargetList);
  } else if (options?.roomContext) {
    targetListName = options.roomContext.targetList
      ? normalizeListName(options.roomContext.targetList)
      : options.roomContext.id;
  } else {
    const knownLists = getAllKnownLists();
    const listChoices = [
      {
        name: `Main List (${pc.bold("main")})`,
        value: "main",
        description: "Primary global contacts list",
      },
      {
        name: `Lock List (${pc.bold("lock")})`,
        value: "lock",
        description: "Secondary/lock global contacts list",
      },
      ...knownLists
        .filter((l) => !l.isGlobal)
        .map((l) => {
          return {
            name: `${pc.bold(l.name)} ${pc.yellow(`(${l.count.toLocaleString()} contacts)`)}`,
            value: l.name,
            description: `List: ${l.name}`,
          };
        }),
      {
        name: "Custom List (enter list name)",
        value: "__custom__",
        description: "Create or append to a custom list in database",
      },
    ];

    console.log("");
    const choice = await select<string>({
      message: "Select destination list:",
      choices: listChoices,
    });

    if (choice === "__custom__") {
      const customName = await input({
        message: "Enter custom list name (e.g. leads):",
        validate: (val) => (val.trim() ? true : "List name cannot be empty."),
      });
      targetListName = normalizeListName(customName.trim());
    } else {
      targetListName = choice;
    }
  }

  console.log(
    pc.dim("\nExtracting and sieving unique Nigerian phone numbers..."),
  );
  const {
    uniqueNigerianNumbers: uniqueExtracts,
    groupPhonesMap,
    groupCurrentPhonesMap,
    groupPhoneFirstSeenMs,
  } = await extractNigerianNumbersWithGroupMapping(db, targetGroupJids);
  printMonitorAlerts(
    toMonitorGroups(targetGroupJids, groupCurrentPhonesMap, groupsByJidRowId),
  );
  const sortedExtracts = Array.from(uniqueExtracts).sort();
  writeFileSync(
    getLastAdhocScanFile(),
    sortedExtracts.join("\n") + (sortedExtracts.length > 0 ? "\n" : ""),
    "utf-8",
  );

  const mergeResult = mergeContactsIntoFile(targetListName, uniqueExtracts);

  // Record provenance in SQLite
  try {
    const provenanceGroups: RecordProvenanceGroupItem[] = targetGroupJids.map(
      (jidRowId) => {
        const gMeta = groupsByJidRowId?.get(jidRowId);
        const phones = Array.from(groupPhonesMap.get(jidRowId) ?? []);
        return {
          jid: gMeta?.jidString ?? String(jidRowId),
          subject: gMeta?.subject ?? `Group ${jidRowId}`,
          communityName: gMeta?.communityName ?? null,
          phones,
          participantCount: gMeta?.participantCount ?? null,
          phoneFirstSeenMs: groupPhoneFirstSeenMs.get(jidRowId),
        };
      },
    );

    recordScanProvenance({
      type: options?.scanType ?? "primary",
      label:
        options?.sourceLabel ??
        (options?.scanType === "oneoff" ? "One-off Backup" : "Primary Backup"),
      ownerPhone: options?.ownerPhone ?? null,
      ownerLid: options?.ownerLid ?? null,
      groups: provenanceGroups,
    });
  } catch (_err) {
    // Graceful fallback if provenance record encounters any issue
  }

  console.log(pc.green("\n" + "=".repeat(52)));
  console.log(pc.bold(pc.green("                 EXPORT REPORT")));
  console.log("=".repeat(52));
  console.log(
    `${pc.bold("Target List:")}             ${pc.cyan(targetListName)}`,
  );
  console.log(
    `${pc.bold("Selected Groups:")}         ${targetGroupJids.length}`,
  );
  console.log(
    `${pc.bold("Unique Extracts Made:")}    ${pc.yellow(mergeResult.uniqueExtractsCount.toLocaleString())}`,
  );
  console.log(
    `${pc.bold("New Contacts Added:")}      ${pc.green("+" + mergeResult.addedCount.toLocaleString())}`,
  );
  console.log(
    `${pc.bold("Total Contacts in List:")}  ${pc.magenta(mergeResult.totalCount.toLocaleString())}`,
  );
  console.log("=".repeat(52) + "\n");
}

export async function scanMultipleRooms(
  db: ReturnType<typeof getDatabase>,
  groups: Awaited<ReturnType<typeof fetchAllGroups>>,
  rooms: Room[],
  opts?: {
    scanType?: "primary" | "oneoff";
    sourceLabel?: string;
    ownerPhone?: string | null;
    ownerLid?: string | null;
  },
) {
  if (rooms.length === 0) return;

  const roomItems: BatchRoomScanItem[] = [];
  const allActiveJidSet = new Set<number>();
  const roomResolvedMap = new Map<
    string,
    ReturnType<typeof resolveRoomGroups>
  >();

  for (const room of rooms) {
    const resolved = resolveRoomGroups(room, groups);
    roomResolvedMap.set(room.id, resolved);
    const activeJids = resolved.activeJidRowIds;
    for (const jid of activeJids) {
      allActiveJidSet.add(jid);
    }
    const targetListName = room.targetList
      ? normalizeListName(room.targetList)
      : room.id;
    roomItems.push({
      roomId: room.id,
      targetListName,
      activeJidRowIds: activeJids,
    });
  }

  // Single batch extraction of contacts from WhatsApp database for all rooms
  const allActiveJids = Array.from(allActiveJidSet);
  const extraction = await extractNigerianNumbersWithGroupMapping(
    db,
    allActiveJids,
  );

  const groupsByJidRowId = new Map(groups.map((g) => [g.jidRowId, g]));
  printMonitorAlerts(
    toMonitorGroups(
      allActiveJids,
      extraction.groupCurrentPhonesMap,
      groupsByJidRowId,
    ),
  );

  const provenanceGroups: BatchRoomScanProvenanceItem[] = allActiveJids.map(
    (jidRowId) => {
      const gMeta = groupsByJidRowId.get(jidRowId);
      const phones = Array.from(extraction.groupPhonesMap.get(jidRowId) ?? []);
      return {
        jidRowId,
        jid: gMeta?.jidString ?? String(jidRowId),
        subject: gMeta?.subject ?? `Group ${jidRowId}`,
        communityName: gMeta?.communityName ?? null,
        phones,
        participantCount: gMeta?.participantCount ?? null,
        phoneFirstSeenMs: extraction.groupPhoneFirstSeenMs.get(jidRowId),
      };
    },
  );

  const syncResults = syncRoomsBatchToStore({
    scanType: opts?.scanType ?? "primary",
    sourceLabel:
      opts?.sourceLabel ??
      (opts?.scanType === "oneoff" ? "One-off Backup" : "Primary Backup"),
    ownerPhone: opts?.ownerPhone ?? null,
    ownerLid: opts?.ownerLid ?? null,
    rooms: roomItems,
    provenanceGroups,
  });

  // Print concise report per room
  for (const room of rooms) {
    const resolved = roomResolvedMap.get(room.id);
    const activeJids = resolved?.activeJidRowIds ?? [];
    const missingNames = (resolved?.resolvedItems ?? [])
      .filter((i) => i.isMissing)
      .map((i) => i.subject);

    const missingBadge =
      missingNames.length > 0
        ? ` • ${pc.yellow(`${missingNames.length} missing/exited skipped`)}`
        : "";

    console.log(
      pc.cyan(
        `\n🏠 Scanning Room '${pc.bold(room.id)}' (${activeJids.length} active groups${missingBadge})...\n`,
      ),
    );

    if (activeJids.length === 0) {
      console.log(
        pc.yellow(`No active groups to scan in room '${room.id}'.\n`),
      );
      continue;
    }

    const roomUniqueExtracts = new Set<string>();
    for (const jid of activeJids) {
      const phones = extraction.groupPhonesMap.get(jid);
      if (phones) {
        for (const p of phones) roomUniqueExtracts.add(p);
      }
    }

    const roomRes = syncResults.get(room.id) ?? {
      addedCount: 0,
      totalCount: 0,
    };
    const targetListName = room.targetList
      ? normalizeListName(room.targetList)
      : room.id;

    console.log(pc.green("=".repeat(52)));
    console.log(pc.bold(pc.green("                 EXPORT REPORT")));
    console.log("=".repeat(52));
    console.log(
      `${pc.bold("Target List:")}             ${pc.cyan(targetListName)}`,
    );
    console.log(`${pc.bold("Selected Groups:")}         ${activeJids.length}`);
    console.log(
      `${pc.bold("Unique Extracts Made:")}    ${pc.yellow(roomUniqueExtracts.size.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("New Contacts Added:")}      ${pc.green("+" + roomRes.addedCount.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("Total Contacts in List:")}  ${pc.magenta(roomRes.totalCount.toLocaleString())}`,
    );
    console.log("=".repeat(52) + "\n");
  }
}

export async function scanSingleRoom(
  db: ReturnType<typeof getDatabase>,
  groups: Awaited<ReturnType<typeof fetchAllGroups>>,
  room: Room,
  opts?: {
    main?: boolean;
    lock?: boolean;
    targetList?: string;
    scanType?: "primary" | "oneoff";
    sourceLabel?: string;
    ownerPhone?: string | null;
    ownerLid?: string | null;
    stdout?: boolean;
  },
) {
  const resolved = resolveRoomGroups(room, groups);
  const activeJids = resolved.activeJidRowIds;
  const labels = resolved.resolvedItems
    .filter((i) => !i.isMissing)
    .map((i) => formatGroupLabel(i));
  const missingNames = resolved.resolvedItems
    .filter((i) => i.isMissing)
    .map((i) => i.subject);

  const missingBadge =
    missingNames.length > 0
      ? ` • ${pc.yellow(`${missingNames.length} missing/exited skipped`)}`
      : "";

  const log = opts?.stdout ? console.error : console.log;
  log(
    pc.cyan(
      `\n🏠 Scanning Room '${pc.bold(room.id)}' (${activeJids.length} active groups${missingBadge})...`,
    ),
  );

  if (activeJids.length === 0) {
    log(pc.yellow(`No active groups to scan in room '${room.id}'.\n`));
    return;
  }

  let forcedList: string | undefined;
  if (opts?.targetList) forcedList = normalizeListName(opts.targetList);
  else if (opts?.main) forcedList = "main";
  else if (opts?.lock) forcedList = "lock";

  await executeGroupExport(db, activeJids, labels, {
    forcedTargetList: forcedList,
    roomContext: room,
    scanType: opts?.scanType ?? "primary",
    sourceLabel:
      opts?.sourceLabel ??
      (opts?.scanType === "oneoff" ? "One-off Backup" : "Primary Backup"),
    ownerPhone: opts?.ownerPhone ?? null,
    ownerLid: opts?.ownerLid ?? null,
    allGroups: groups,
    stdout: opts?.stdout,
  });
}

export function handleOneoffGroupSearch(
  queryInput?: string | string[],
  options?: { limit?: string; rank?: boolean },
) {
  const query = joinNameParts(queryInput) || undefined;
  const limitNum = options?.limit ? parseInt(options.limit, 10) : undefined;
  const results = searchOneoffGroups(query, {
    limit: limitNum,
    rank: options?.rank,
  });

  if (results.length === 0) {
    console.log(
      pc.yellow(
        `\nNo one-off groups found${query ? ` matching '${query}'` : ""}.\n`,
      ),
    );
    return;
  }

  const allRooms = getRooms();
  const roomByJid = new Map<string, string[]>();

  for (const room of allRooms) {
    const rName = room.id;

    for (const rawId of room.groupIds ?? room.groupJidRowIds ?? []) {
      const idStr = String(rawId).toLowerCase();
      const list = roomByJid.get(idStr) ?? [];
      if (!list.includes(rName)) list.push(rName);
      roomByJid.set(idStr, list);

      if (!idStr.includes("@")) {
        const gUs = `${idStr}@g.us`;
        const l1 = roomByJid.get(gUs) ?? [];
        if (!l1.includes(rName)) l1.push(rName);
        roomByJid.set(gUs, l1);
      }
    }
  }

  console.log(pc.cyan("\n" + "=".repeat(75)));
  console.log(
    pc.bold(
      pc.cyan(
        `🔍 ONE-OFF GROUPS${query ? `: "${query}"` : ""}${options?.rank ? " (RANKED)" : ""} (${results.length} group${results.length === 1 ? "" : "s"})`,
      ),
    ),
  );
  console.log("=".repeat(75) + "\n");

  results.forEach((row, idx) => {
    const num = pc.dim((idx + 1).toString().padStart(3, " ") + ".");

    const comm = row.communityName
      ? `${pc.cyan(`[🏛️ ${row.communityName}]`)} └─ `
      : `${pc.dim("[Standalone]")} • `;

    const memberInfo =
      row.memberCount > 0
        ? ` ${pc.dim(`(${row.memberCount.toLocaleString()} members)`)}`
        : "";

    const ownerStr = row.ownerPhone
      ? ` • Owner: ${formatPhoneNumber(row.ownerPhone)}`
      : "";
    const labelsStr = row.labels.length > 0 ? row.labels.join(", ") : "Unknown";
    const sourceInfo = ` ${pc.magenta(`(One-off: ${labelsStr}${ownerStr})`)}`;

    const jidKey = row.jid.toLowerCase();
    const matchedRooms = roomByJid.get(jidKey);

    const roomInfo =
      matchedRooms && matchedRooms.length > 0
        ? ` ${pc.green(`[${matchedRooms.length === 1 ? `Room: ${matchedRooms[0]}` : `Rooms: ${matchedRooms.join(", ")}`}]`)}`
        : ` ${pc.dim("[No Room]")}`;

    console.log(
      `  ${num} ${comm}${row.subject}${memberInfo}${sourceInfo}${roomInfo}`,
    );
  });

  console.log("\n" + "=".repeat(75) + "\n");
}
