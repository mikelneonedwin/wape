#!/usr/bin/env bun

import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import pc from "picocolors";
import { getDatabase } from "../db";
import { ensureDecryptedDatabase } from "../services/decryptor";
import { copyToClipboard } from "../services/clipboard";
import {
  detectWhatsAppOwnerIdentity,
  extractNigerianNumbersWithGroupMapping,
  extractWhatsAppGroupLinks,
  extractWhatsAppGroupLinksWithSources,
  fetchAllGroups,
  fetchCommunities,
  getExitedGroupJids,
  rankRoomGroups,
  resolveCommunityRankGroups,
  resolveRoomGroups,
  type GroupSummary,
} from "../services/extractor";
import {
  countMessages,
  exportChatMessages,
  findMatchingChats,
  formatSenderPhone,
  resolveTargetChat,
  searchMessages,
  type ExportFilterOptions,
  type ResolvedChat,
} from "../services/chat-exporter";
import {
  getCommonContacts,
  getComparisonDiff,
  getGlobalInventory,
  getInventoryStats,
  mergeContactsIntoFile,
  readContactsFromFile,
  resolveTargetToList,
  unmergeContactsFromFile,
} from "../services/file-manager";
import {
  extractNigerianPhoneNumbersFromText,
  formatPhoneNumber,
  normalizeNigerianPhoneNumber,
} from "../services/phone";
import {
  addMonitoredContacts,
  checkMonitoredContacts,
  getMonitoredContacts,
  removeMonitoredContacts,
  type MonitorScannedGroup,
} from "../services/monitor";
import {
  addGroupsToRoomInteractive,
  createRoomInteractive,
  filterRoomRanks,
  formatAllRanksHiddenMessage,
  formatGroupLabel,
  formatProvenanceGroupItem,
  formatExtractedLinkGroups,
  joinLinesInChunks,
  partitionRoomRanksByIgnores,
  printContactSourceReport,
  printGroupLookupResults,
  printGroups,
  printRoomDetail,
  printRoomGroups,
  printRoomRank,
  printRoomsTable,
  removeGroupsFromRoomInteractive,
  ROOM_RANK_SORT_FIELDS,
  type RoomRankScoreMode,
} from "./room-manager";
import { runRankPhoneLocator } from "./phone-locator";
import { resolveAdbDevice } from "../services/phone-device";
import {
  ignoreGroupsInteractive,
  manageRoomRankIgnores,
  printIgnoredGroups,
  unignoreGroupsInteractive,
} from "./ignore-manager";
import {
  input,
  interactiveInputAvailable,
  searchCheckbox,
  select,
  sourcePicker,
} from "./prompt";

import {
  clearListContacts,
  clearRoomGroups,
  deleteRoom,
  findKnownOneoffLabel,
  getAllKnownLists,
  backfillGroupContributionsFromBackup,
  getAppConfig,
  getContactProvenance,
  getGroupNoveltyCounts,
  getIgnoredGroups,
  getIgnoredJidSet,
  getRoomById,
  getRoomRankIgnores,
  getRooms,
  getSavedContactPhones,
  getSavedLinks,
  getSavedLinksFile,
  getLastAdhocScanFile,
  getWapeConfigFile,
  isGroupContributionsBackfilled,
  isGroupInRoom,
  matchesGroupSearchTokens,
  moveContactsBetweenLists,
  normalizeGroupSearchText,
  normalizeListName,
  recordScanProvenance,
  renameRoomId,
  saveAppConfig,
  saveLinks,
  saveNotedComparison,
  searchGroupHistory,
  searchOneoffGroups,
  syncRoomsBatchToStore,
  type AppConfig,
  type BatchRoomScanItem,
  type BatchRoomScanProvenanceItem,
  type GroupNoveltyCounts,
  type RecordProvenanceGroupItem,
  type Room,
} from "../services/wape-store";
import {
  resolveGroupLookup,
  type CheckedBackupKind,
} from "../services/group-lookup";
import type { SyncReceivedCounts } from "../services/sync";

const collectRepeatable = (
  value: string,
  previous: string[] = [],
): string[] => [...previous, value];

/**
 * Joins a variadic name argument (every word typed after the command) into
 * one group name fragment with single spaces, preserving the typed case.
 * Matching itself is case-insensitive downstream.
 */
const joinNameParts = (parts?: string | string[] | null): string =>
  (Array.isArray(parts) ? parts.join(" ") : (parts ?? ""))
    .replace(/\s+/g, " ")
    .trim();

const toSaveLinkSources = (
  sources: { jid: string | null; firstSeenAtMs?: number | null }[],
): { groupJid: string | null; firstSeenAtMs?: number | null }[] =>
  sources
    .filter((s) => Boolean(s.jid))
    .map((s) => ({ groupJid: s.jid, firstSeenAtMs: s.firstSeenAtMs }));

const program = new Command();

program
  .name("wape")
  .description(
    "wape - WhatsApp Phone Number Extractor, Room Manager & List Aggregator",
  )
  .version("1.0.0");

async function loadDbAndGroups(backupPath?: string, backupKey?: string) {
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
async function loadDb(backupPath?: string, backupKey?: string) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath,
    backupKey,
  });
  return getDatabase(dbPath);
}

function findKnownLabelForIdentity(identity: {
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
async function resolveOneoffBackupLabel(options: {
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

interface ChatExportCommandOptions extends ExportFilterOptions {
  room?: string;
  groupSearch?: string;
  fuzzy?: boolean;
  backup?: string;
  key?: string;
  target?: string[];
  label?: string[];
}

interface ChatSearchCommandOptions extends ExportFilterOptions {
  limit?: string;
  count?: boolean;
  backup?: string;
  key?: string;
}

async function handleChatSearch(query: string, opts: ChatSearchCommandOptions) {
  try {
    const db = await loadDb(opts?.backup, opts?.key);

    if (opts.count) {
      const totalCount = await countMessages(db, query, opts);
      console.log(totalCount);
      return;
    }

    const limitNum = opts.limit ? parseInt(opts.limit, 10) : undefined;
    const results = await searchMessages(db, query, opts, limitNum);

    if (results.length === 0) {
      console.log(pc.yellow(`\nNo messages found matching '${query}'.\n`));
      return;
    }

    console.log(pc.cyan("\n" + "=".repeat(70)));
    console.log(
      pc.bold(
        pc.cyan(
          `🔍 SEARCH RESULTS FOR: "${query}" (${results.length} match${results.length === 1 ? "" : "es"})`,
        ),
      ),
    );
    console.log("=".repeat(70) + "\n");

    results.forEach((r, idx) => {
      const dateStr = new Date(r.timestamp).toLocaleString();
      console.log(
        `${pc.bold((idx + 1).toString().padStart(2, " "))}. ${pc.cyan(`[🏛️  ${r.groupName}]`)} • ${pc.yellow(r.senderDisplay)} • ${pc.dim(dateStr)}`,
      );
      console.log(
        `    ${pc.dim("Message:")} ${r.textData.replace(/\n/g, " ")}\n`,
      );
    });

    console.log("=".repeat(70) + "\n");
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

async function handleChatExport(
  target?: string,
  opts?: ChatExportCommandOptions,
) {
  try {
    const db = await loadDb(opts?.backup, opts?.key);

    // The full group list is only needed to scope by room/group-search or
    // to offer the interactive picker; explicit-target exports skip it.
    const hasExplicitTarget =
      (opts?.target ?? []).some((t) => t.trim()) || Boolean(target?.trim());
    const needsGroups =
      Boolean(opts?.room || opts?.groupSearch) || !hasExplicitTarget;
    let scopedGroups = needsGroups ? await fetchAllGroups(db) : [];
    let allowedJidRowIds: Set<number> | undefined;

    if (opts?.room) {
      const cleanRoomId = opts.room.trim().toLowerCase();
      const room = getRoomById(cleanRoomId);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${opts.room}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }
      const resolved = resolveRoomGroups(room, scopedGroups);
      const activeRowIds = new Set(resolved.activeJidRowIds);
      const activeJids = new Set(
        resolved.activeJidStrings.map((j) => j.toLowerCase()),
      );
      scopedGroups = scopedGroups.filter(
        (g) =>
          activeRowIds.has(g.jidRowId) ||
          activeJids.has(g.jidString.toLowerCase()),
      );
      allowedJidRowIds = new Set(scopedGroups.map((g) => g.jidRowId));
    }

    if (opts?.groupSearch) {
      const searchLower = opts.groupSearch.trim().toLowerCase();
      scopedGroups = scopedGroups.filter((g) =>
        g.subject.toLowerCase().includes(searchLower),
      );
      if (scopedGroups.length === 0) {
        console.log(
          pc.yellow(
            `\nNo groups found matching --group-search '${opts.groupSearch}'${opts.room ? ` in room '${opts.room}'` : ""}.\n`,
          ),
        );
        return;
      }
      allowedJidRowIds = new Set(scopedGroups.map((g) => g.jidRowId));
    }

    const explicitTargets = (opts?.target ?? [])
      .map((t) => t.trim())
      .filter(Boolean);
    const transcriptMode = explicitTargets.length > 0;
    const targets = transcriptMode
      ? explicitTargets
      : target && target.trim()
        ? [target.trim()]
        : [];

    const resolveOneTarget = async (
      cleanTarget: string,
    ): Promise<ResolvedChat | null> => {
      const matches = await findMatchingChats(db, cleanTarget, {
        fuzzy: opts?.fuzzy,
        allowedJidRowIds,
      });

      if (matches.length === 1) {
        return matches[0] ?? null;
      }
      if (matches.length > 1) {
        if (!process.stdout.isTTY) {
          return matches[0] ?? null;
        }
        const pickedChatId = await select<number>({
          message: `Multiple chats matched '${cleanTarget}'. Select chat to export:`,
          choices: matches.map((m) => ({
            name: `${m.subject || m.username || formatSenderPhone(m.phone) || "Unknown"} ${m.isGroup ? pc.dim("(Group)") : pc.dim("(Direct Chat)")}`,
            value: m.chatId,
          })),
        });
        return matches.find((m) => m.chatId === pickedChatId) ?? null;
      }

      console.error(
        pc.red(
          `\n❌ Error: Could not find chat or contact matching: '${cleanTarget}'${!opts?.fuzzy ? pc.dim(" (use --fuzzy to enable partial matching)") : ""}\n`,
        ),
      );
      process.exit(1);
    };

    if (targets.length > 0) {
      const labels = opts?.label ?? [];
      if (labels.length > targets.length) {
        console.error(
          pc.yellow(
            `\nWarning: received ${labels.length} label(s) for ${targets.length} target(s). Extra labels will be ignored.\n`,
          ),
        );
      }
      const sections: string[] = [];
      let totalMessages = 0;
      const exportedNames: string[] = [];

      for (let i = 0; i < targets.length; i++) {
        const cleanTarget = targets[i]!;
        const resolvedChat = await resolveOneTarget(cleanTarget);
        if (!resolvedChat) {
          console.error(pc.red("\n❌ Error: Could not resolve target chat.\n"));
          process.exit(1);
        }

        const { text, messageCount } = await exportChatMessages(
          db,
          resolvedChat,
          opts ?? {},
        );
        if (messageCount === 0) {
          console.error(
            pc.yellow(
              `\nNo messages found matching the specified criteria for chat '${resolvedChat.subject || resolvedChat.phone || cleanTarget}'.\n`,
            ),
          );
          continue;
        }

        const label =
          opts?.label?.[i]?.trim() ||
          resolvedChat.subject ||
          resolvedChat.username ||
          formatSenderPhone(resolvedChat.phone) ||
          cleanTarget;

        sections.push(transcriptMode ? `# ${label}\n\n${text}` : text);
        totalMessages += messageCount;
        exportedNames.push(label);
      }

      if (sections.length === 0) {
        return;
      }

      const output = sections.join("\n\n");
      if (!process.stdout.isTTY) {
        process.stdout.write(output + "\n");
        return;
      }

      const copied = await copyToClipboard(output);
      if (copied) {
        console.log(
          pc.green(
            `\n📋 Copied ${totalMessages.toLocaleString()} message(s) to clipboard from ${sections.length} chat(s): ${pc.bold(exportedNames.join(", "))}\n`,
          ),
        );
      } else {
        console.log(output);
      }
      return;
    }

    // No target provided: pick from scoped groups
    let resolvedChat: ResolvedChat | null = null;
    if (scopedGroups.length === 0) {
      console.log(pc.yellow("\nNo group chats available to export.\n"));
      return;
    }

    if (scopedGroups.length === 1 && opts?.groupSearch && scopedGroups[0]) {
      const singleGroup = scopedGroups[0];
      resolvedChat = await resolveTargetChat(db, singleGroup.subject, {
        allowedJidRowIds: new Set([singleGroup.jidRowId]),
      });
    } else {
      if (!process.stdout.isTTY) {
        console.error(
          pc.red(
            "\n❌ Error: Target chat/group or --group-search required when running non-interactively.\n",
          ),
        );
        process.exit(1);
      }

      const pickedJidRowId = await select<number>({
        message: "Select group chat to export transcript:",
        choices: scopedGroups.map((g) => ({
          name: formatGroupLabel(g),
          value: g.jidRowId,
        })),
        pageSize: 16,
      });

      const pickedGroup = scopedGroups.find(
        (g) => g.jidRowId === pickedJidRowId,
      );
      if (pickedGroup) {
        resolvedChat = await resolveTargetChat(db, pickedGroup.subject, {
          allowedJidRowIds: new Set([pickedGroup.jidRowId]),
        });
      }
    }

    if (!resolvedChat) {
      console.error(pc.red("\n❌ Error: Could not resolve target chat.\n"));
      process.exit(1);
    }

    const { text, messageCount } = await exportChatMessages(
      db,
      resolvedChat,
      opts ?? {},
    );

    if (messageCount === 0) {
      console.error(
        pc.yellow(
          `\nNo messages found matching the specified criteria for chat '${resolvedChat.subject || resolvedChat.phone || target || "Selected Chat"}'.\n`,
        ),
      );
      return;
    }

    if (!process.stdout.isTTY) {
      process.stdout.write(text + "\n");
      return;
    }

    const copied = await copyToClipboard(text);
    if (copied) {
      console.log(
        pc.green(
          `\n📋 Copied ${messageCount.toLocaleString()} message(s) to clipboard from chat: ${pc.bold(resolvedChat.subject || resolvedChat.phone || target || "Selected Group")}\n`,
        ),
      );
    } else {
      console.log(text);
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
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
async function executeGroupExport(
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

async function scanMultipleRooms(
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

async function scanSingleRoom(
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

/**
 * Scan Command
 */
program
  .command("scan [target]")
  .description(
    "Scan WhatsApp groups or a configured room and export unique Nigerian phone numbers",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "-l, --label <label>",
    "Label for ad-hoc or one-off backup provenance (e.g. Alice - Work Phone)",
  )
  .option(
    "-t, --to <nameOrPath>",
    "Direct output to a specific list file or name",
  )
  .option(
    "--target-list <nameOrPath>",
    "Direct output to a specific list file or name (alias for --to)",
  )
  .option("--main", "Force output to global main list")
  .option("--lock", "Force output to global lock list")
  .option("--include-ignored", "Include ignored groups in ad-hoc selection")
  .option("--adhoc", "Skip room selection and pick groups directly")
  .option(
    "--stdout",
    "Print extracted contacts to stdout without saving to any list or recording provenance",
  )
  .action(
    async (
      target?: string,
      options?: {
        backup?: string;
        key?: string;
        label?: string;
        to?: string;
        targetList?: string;
        main?: boolean;
        lock?: boolean;
        includeIgnored?: boolean;
        adhoc?: boolean;
        stdout?: boolean;
      },
    ) => {
      try {
        const out = options?.stdout ? console.error : console.log;
        out(pc.cyan("\n📱 wape - WhatsApp Group Contact Scanner\n"));
        out(pc.dim("Decrypting / preparing SQLite database..."));
        const { db, groups } = await loadDbAndGroups(
          options?.backup,
          options?.key,
        );

        if (groups.length === 0) {
          console.log(pc.yellow("No group chats found in the backup."));
          return;
        }

        const isOneoff = Boolean(options?.key || options?.label);
        let detectedOwner: string | null = null;
        let detectedOwnerLid: string | null = null;
        let backupLabel = "Primary Backup";
        if (isOneoff) {
          const resolved = await resolveOneoffBackupLabel({
            db,
            explicitLabel: options?.label,
            promptIfUnknown: !options?.stdout,
            log: (message) => out(message),
          });
          backupLabel = resolved.label;
          detectedOwner = resolved.ownerPhone;
          detectedOwnerLid = resolved.ownerLid;
        }
        const scanType = isOneoff ? "oneoff" : "primary";
        const targetListArg = options?.to ?? options?.targetList;

        const rooms = getRooms();
        let roomToScan: Room | null = null;

        if (target && !options?.adhoc) {
          roomToScan = getRoomById(target);
          if (!roomToScan) {
            console.error(
              pc.red(
                `Room with ID '${target}' not found. Use 'wape rooms list' to see rooms.`,
              ),
            );
            process.exit(1);
          }
        } else if (options?.adhoc) {
          roomToScan = null;
        } else if (rooms.length > 0) {
          const scanMode = await select<"room" | "adhoc">({
            message: "Choose scan method:",
            choices: [
              {
                name: `🏠 Scan from a configured Room (${rooms.length} rooms available)`,
                value: "room",
              },
              {
                name: `🔍 Select ad-hoc groups on the fly (${groups.length} groups)`,
                value: "adhoc",
              },
            ],
          });

          if (scanMode === "room") {
            const pickedRoomId = await select<string>({
              message: "Select room to scan:",
              choices: rooms.map((r) => {
                const count = (r.groupIds ?? r.groupJidRowIds ?? []).length;
                return {
                  name: `${r.id} ${pc.dim(`(${count} groups)`)}`,
                  value: r.id,
                };
              }),
            });
            roomToScan = getRoomById(pickedRoomId);
          }
        }

        if (roomToScan) {
          await scanSingleRoom(db, groups, roomToScan, {
            main: options?.main,
            lock: options?.lock,
            targetList: targetListArg,
            scanType,
            sourceLabel: backupLabel,
            ownerPhone: detectedOwner,
            ownerLid: detectedOwnerLid,
            stdout: options?.stdout,
          });
        } else {
          const ignoredJids = getIgnoredJidSet();
          const availableGroups = options?.includeIgnored
            ? groups
            : groups.filter((g) => !ignoredJids.has(g.jidString.toLowerCase()));

          if (availableGroups.length === 0) {
            console.log(
              pc.yellow(
                "\nNo available groups found to scan. (All groups are marked as ignored; use --include-ignored to include them).\n",
              ),
            );
            return;
          }

          const targetJids = await searchCheckbox({
            message:
              "Select group chats (Type to filter, Space to check, Enter to submit):",
            pageSize: 16,
            required: true,
            choices: availableGroups.map((g) => ({
              name: formatGroupLabel(g),
              value: g.jidRowId,
              category: g.communityName ?? "Standalone Groups",
            })),
          });

          const selectedGroups = groups.filter((g) =>
            targetJids.includes(g.jidRowId),
          );
          const selectedLabels = selectedGroups.map((g) => formatGroupLabel(g));

          let forcedList: string | undefined;
          if (targetListArg) {
            forcedList = normalizeListName(targetListArg);
          } else if (options?.main) {
            forcedList = "main";
          } else if (options?.lock) {
            forcedList = "lock";
          }

          await executeGroupExport(db, targetJids, selectedLabels, {
            forcedTargetList: forcedList,
            scanType,
            sourceLabel: backupLabel,
            ownerPhone: detectedOwner,
            ownerLid: detectedOwnerLid,
            allGroups: groups,
            stdout: options?.stdout,
          });
        }
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

/**
 * One-off Command Group (Deprecated: preserved for backwards compatibility)
 */
const oneoffCmd = program
  .command("oneoff", { hidden: true })
  .description(
    "Scan a one-off WhatsApp backup database (legacy alias: prefer passing -k and -b directly to root commands)",
  )
  .action(() => {
    oneoffCmd.outputHelp();
  });

oneoffCmd
  .command("scan [target]")
  .description(
    "Scan groups from a one-off WhatsApp backup and export Nigerian contacts",
  )
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "-l, --label <label>",
    "Label for this one-off backup (e.g. Alice - Work Phone)",
  )
  .option(
    "-t, --target-list <nameOrPath>",
    "Direct output to a specific list file or name",
  )
  .option("--main", "Force output to global main list")
  .option("--lock", "Force output to global lock list")
  .option(
    "--stdout",
    "Print extracted contacts to stdout without saving to any list or recording provenance",
  )
  .action(
    async (
      target?: string,
      options?: {
        key: string;
        backup?: string;
        label?: string;
        targetList?: string;
        main?: boolean;
        lock?: boolean;
        stdout?: boolean;
      },
    ) => {
      try {
        const out = options?.stdout ? console.error : console.log;
        out(pc.cyan("\n📱 wape - One-Off WhatsApp Backup Contact Scanner\n"));
        out(pc.dim("Decrypting / preparing one-off SQLite database..."));
        const { db, groups } = await loadDbAndGroups(
          options?.backup,
          options?.key,
        );

        if (groups.length === 0) {
          console.log(pc.yellow("No group chats found in the backup."));
          return;
        }

        const resolved = await resolveOneoffBackupLabel({
          db,
          explicitLabel: options?.label,
          promptIfUnknown: !options?.stdout,
          log: (message) => out(message),
        });
        const backupLabel = resolved.label;
        const detectedOwner = resolved.ownerPhone;
        const detectedOwnerLid = resolved.ownerLid;

        let forcedList: string | undefined;
        if (options?.targetList) {
          forcedList = normalizeListName(options.targetList);
        } else if (options?.main) {
          forcedList = "main";
        } else if (options?.lock) {
          forcedList = "lock";
        }

        let roomToScan: Room | null = null;

        if (target) {
          roomToScan = getRoomById(target);
          if (!roomToScan) {
            console.error(
              pc.red(
                `Room with ID '${target}' not found. Use 'wape rooms list' to see rooms.`,
              ),
            );
            process.exit(1);
          }
        }

        if (roomToScan) {
          await scanSingleRoom(db, groups, roomToScan, {
            main: options?.main,
            lock: options?.lock,
            targetList: options?.targetList,
            scanType: "oneoff",
            sourceLabel: backupLabel.trim(),
            ownerPhone: detectedOwner,
            ownerLid: detectedOwnerLid,
            stdout: options?.stdout,
          });
        } else {
          const targetJids = await searchCheckbox({
            message:
              "Select group chats (Type to filter, Space to check, Enter to submit):",
            pageSize: 16,
            required: true,
            choices: groups.map((g) => ({
              name: formatGroupLabel(g),
              value: g.jidRowId,
              category: g.communityName ?? "Standalone Groups",
            })),
          });

          const selectedGroups = groups.filter((g) =>
            targetJids.includes(g.jidRowId),
          );
          const selectedLabels = selectedGroups.map((g) => formatGroupLabel(g));

          await executeGroupExport(db, targetJids, selectedLabels, {
            forcedTargetList: forcedList,
            scanType: "oneoff",
            sourceLabel: backupLabel.trim(),
            ownerPhone: detectedOwner,
            ownerLid: detectedOwnerLid,
            allGroups: groups,
            stdout: options?.stdout,
          });
        }
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

oneoffCmd
  .command("links")
  .description(
    `Extract all newly found WhatsApp group invite links from a one-off backup, record them to ${getSavedLinksFile()}, print, and copy them`,
  )
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .action(async (options: { key: string; backup?: string }) => {
    try {
      const db = await loadDb(options.backup, options.key);
      const allExtractedLinks = await extractWhatsAppGroupLinks(db);

      if (allExtractedLinks.length === 0) {
        console.log(
          pc.yellow("\nNo WhatsApp group invite links found in backup.\n"),
        );
        return;
      }

      const recordedLinks = new Set(getSavedLinks());
      const newLinks = allExtractedLinks.filter(
        (link) => !recordedLinks.has(link),
      );

      if (newLinks.length === 0) {
        console.log(
          pc.green(
            `\nAll ${allExtractedLinks.length} WhatsApp group invite links found in backup are already recorded in ${getSavedLinksFile()}.\n`,
          ),
        );
        return;
      }

      saveLinks(newLinks);

      const clipboardText = joinLinesInChunks(newLinks);
      const copied = await copyToClipboard(clipboardText);

      console.log(clipboardText);

      if (copied) {
        console.log(
          pc.dim(
            `\n📋 Copied ${newLinks.length.toLocaleString()} newly found link(s) to clipboard.\n`,
          ),
        );
      }
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

oneoffCmd
  .command("bundle [targets...]")
  .description(
    "Scan groups from a one-off WhatsApp backup into a list/room, run comparison across default rooms, extract newly found group invite links, and copy both to clipboard",
  )
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "-l, --label <label>",
    "Label for this one-off backup (e.g. Alice - Work Phone)",
  )
  .option(
    "-t, --target-list <nameOrPath>",
    "Direct output to a specific list file or name",
  )
  .option("--main", "Force output to global main list")
  .option("--lock", "Force output to global lock list")
  .action(
    async (
      targets?: string[],
      options?: {
        key: string;
        backup?: string;
        label?: string;
        targetList?: string;
        main?: boolean;
        lock?: boolean;
      },
    ) => {
      try {
        console.log(pc.cyan("\n📱 wape - One-Off WhatsApp Backup Bundle\n"));
        console.log(
          pc.dim("Decrypting / preparing one-off SQLite database..."),
        );
        const { db, groups } = await loadDbAndGroups(
          options?.backup,
          options?.key,
        );

        if (groups.length === 0) {
          console.log(pc.yellow("No group chats found in the backup."));
          return;
        }

        const resolved = await resolveOneoffBackupLabel({
          db,
          explicitLabel: options?.label,
          promptIfUnknown: true,
          log: (message) => console.log(message),
        });
        const backupLabel = resolved.label;
        const detectedOwner = resolved.ownerPhone;
        const detectedOwnerLid = resolved.ownerLid;

        let forcedList: string | undefined;
        if (options?.targetList) {
          forcedList = normalizeListName(options.targetList);
        } else if (options?.main) {
          forcedList = "main";
        } else if (options?.lock) {
          forcedList = "lock";
        }

        const targetJids = await searchCheckbox({
          message:
            "Select group chats (Type to filter, Space to check, Enter to submit):",
          pageSize: 16,
          required: true,
          choices: groups.map((g) => ({
            name: formatGroupLabel(g),
            value: g.jidRowId,
            category: g.communityName ?? "Standalone Groups",
          })),
        });

        const selectedGroups = groups.filter((g) =>
          targetJids.includes(g.jidRowId),
        );
        const selectedLabels = selectedGroups.map((g) => formatGroupLabel(g));

        await executeGroupExport(db, targetJids, selectedLabels, {
          forcedTargetList: forcedList,
          scanType: "oneoff",
          sourceLabel: backupLabel.trim(),
          ownerPhone: detectedOwner,
          ownerLid: detectedOwnerLid,
          allGroups: groups,
        });

        // Resolve targets for comparison
        let resolvedTargets: { label: string; filePath: string }[] = [];
        if (!targets || targets.length === 0) {
          const cfg = getAppConfig();
          if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
            resolvedTargets = cfg.defaultCompareRooms.map((t) =>
              resolveTargetToList(t),
            );
          } else {
            const allRooms = getRooms();
            if (allRooms.length >= 2) {
              resolvedTargets = allRooms.map((r) => {
                const listName = r.targetList
                  ? normalizeListName(r.targetList)
                  : r.id;
                return {
                  label: `Room '${r.id}'`,
                  filePath: listName,
                };
              });
            } else {
              resolvedTargets = [
                {
                  label: "Main List",
                  filePath: "main",
                },
                {
                  label: "Lock List",
                  filePath: "lock",
                },
              ];
            }
          }
        } else if (targets.length === 1) {
          console.error(
            pc.red(
              `\n❌ Error: Please provide at least two targets to compare.\n`,
            ),
          );
          process.exit(1);
        } else {
          resolvedTargets = targets.map((t) => resolveTargetToList(t));
        }

        console.log(
          pc.cyan(
            `\n🔍 Running comparison across: ${resolvedTargets.map((t) => t.label).join(", ")}...\n`,
          ),
        );

        // 1. Calculate comparison diff across targets
        const filePaths = resolvedTargets.map((t) => t.filePath);
        const diff = getComparisonDiff(filePaths);
        const newContacts = diff.newContacts;

        // 2. Extract new group invite links from one-off backup database
        const extractedLinksWithSources =
          await extractWhatsAppGroupLinksWithSources(db);
        const recordedLinks = new Set(getSavedLinks());
        const newLinksWithSources = extractedLinksWithSources.filter(
          (item) => !recordedLinks.has(item.link),
        );
        const newLinks = newLinksWithSources.map((item) => item.link);

        const formattedNewContacts = newContacts.map(
          (contact) => `${formatPhoneNumber(contact)}  [NEW]`,
        );

        for (const contact of newContacts) {
          console.log(
            `${formatPhoneNumber(contact)}  ${pc.bold(pc.green("[NEW]"))}`,
          );
          const provenance = getContactProvenance(contact);
          if (provenance) {
            printContactSourceReport(provenance, contact);
          }
        }

        const allRoomsForLinks = getRooms();
        const formattedLinkSections = formatExtractedLinkGroups(
          newLinksWithSources,
          allRoomsForLinks,
        );

        if (formattedLinkSections.length > 0) {
          if (newContacts.length > 0) {
            console.log("");
          }
          console.log(formattedLinkSections.join("\n\n"));
        }

        const clipboardItems = [
          ...formattedNewContacts,
          ...(formattedLinkSections.length > 0 ? formattedLinkSections : []),
        ];
        let copied = false;
        if (clipboardItems.length > 0) {
          copied = await copyToClipboard(clipboardItems.join("\n\n"));
        }

        saveNotedComparison(filePaths, diff.currentCommon);
        if (newLinks.length > 0) {
          saveLinks(
            newLinksWithSources.map((item) => ({
              url: item.link,
              groupJid: item.sources[0]?.jid,
              groupName: item.sources[0]?.subject,
              firstSeenAtMs: item.sources[0]?.firstSeenAtMs,
              sources: toSaveLinkSources(item.sources),
            })),
          );
        }

        if (clipboardItems.length === 0) {
          console.log(
            pc.yellow(
              "\nNo new common contacts or new WhatsApp group invite links found.\n",
            ),
          );
        } else if (copied) {
          const parts: string[] = [];
          if (newContacts.length > 0) {
            parts.push(`${newContacts.length.toLocaleString()} new contact(s)`);
          }
          if (newLinks.length > 0) {
            parts.push(`${newLinks.length.toLocaleString()} new group link(s)`);
          }
          console.log(
            pc.dim(`\n📋 Copied ${parts.join(" and ")} to clipboard.\n`),
          );
        }
        process.exit(0);
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

/**
 * One-off Chats Command Group
 */
const oneoffChatsCmd = oneoffCmd
  .command("chats")
  .alias("chat")
  .description("Export and manage WhatsApp chats from a one-off backup")
  .action(() => {
    oneoffChatsCmd.outputHelp();
  });

oneoffChatsCmd
  .command("export [target]")
  .description(
    "Export formatted WhatsApp chat transcript from a one-off backup",
  )
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("--room <id>", "Filter groups to only those in the specified room")
  .option(
    "--group-search <query>",
    "Filter groups matching the search query by name",
  )
  .option(
    "--fuzzy",
    "Enable fuzzy/partial matching on target name or phone number",
  )
  .option(
    "--target <target>",
    "Chat target to include in a transcript export (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .option(
    "--label <label>",
    "Label for the matching --target in transcript mode (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .action(handleChatExport);

oneoffChatsCmd
  .command("search <query>")
  .description(
    "Search for messages across WhatsApp groups and chats from a one-off backup",
  )
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("-l, --limit <number>", "Limit the number of search results returned")
  .option(
    "-c, --count",
    "Print the total count of matching messages rather than printing the results",
  )
  .action(handleChatSearch);

oneoffCmd
  .command("chats-export [target]", { hidden: true })
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("--room <id>", "Filter groups to only those in the specified room")
  .option(
    "--group-search <query>",
    "Filter groups matching the search query by name",
  )
  .option(
    "--fuzzy",
    "Enable fuzzy/partial matching on target name or phone number",
  )
  .option(
    "--target <target>",
    "Chat target to include in a transcript export (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .option(
    "--label <label>",
    "Label for the matching --target in transcript mode (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .action(handleChatExport);

oneoffCmd
  .command("chats-search <query>", { hidden: true })
  .requiredOption(
    "-k, --key <key>",
    "Decryption key for the one-off backup (required)",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (optional, auto-discovers if omitted)",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("-l, --limit <number>", "Limit the number of search results returned")
  .option(
    "-c, --count",
    "Print the total count of matching messages rather than printing the results",
  )
  .action(handleChatSearch);

/**
 * One-off Groups Command Group
 */
const oneoffGroupsCmd = oneoffCmd
  .command("groups [query...]")
  .alias("group")
  .description("List and search WhatsApp groups scanned from one-off backups")
  .option("-l, --limit <number>", "Limit the number of results returned")
  .option(
    "--rank",
    "Sort groups by member count descending instead of scan date",
  )
  .action((query?: string[], options?: { limit?: string; rank?: boolean }) => {
    handleOneoffGroupSearch(query, options);
  });

function handleOneoffGroupSearch(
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

oneoffGroupsCmd
  .command("search [query...]")
  .description(
    "Search for groups scanned from one-off backups by name or parent community",
  )
  .option("-l, --limit <number>", "Limit the number of search results returned")
  .option(
    "--rank",
    "Sort groups by member count descending instead of scan date",
  )
  .action((query?: string[], options?: { limit?: string; rank?: boolean }) => {
    handleOneoffGroupSearch(query, options);
  });

oneoffCmd
  .command("groups-search [query...]", { hidden: true })
  .option("-l, --limit <number>", "Limit the number of search results returned")
  .option(
    "--rank",
    "Sort groups by member count descending instead of scan date",
  )
  .action((query?: string[], options?: { limit?: string; rank?: boolean }) => {
    handleOneoffGroupSearch(query, options);
  });

/**
 * Room Management Commands
 */
const roomCmd = program
  .command("rooms")
  .alias("room")
  .description("Manage wape rooms (collections of WhatsApp groups)");

roomCmd
  .command("list", { isDefault: true })
  .alias("ls")
  .description("List all configured rooms")
  .action(() => {
    printRoomsTable(getRooms());
    process.exit(0);
  });

roomCmd
  .command("show [id]")
  .alias("info")
  .description(
    "Show details of a room, including all groups and contact count in its list",
  )
  .action(async (id?: string) => {
    try {
      const rooms = getRooms();
      if (rooms.length === 0) {
        console.log(
          pc.yellow(
            "\nNo rooms found. Use 'wape rooms new <id>' to create one.\n",
          ),
        );
        return;
      }

      let room: Room | null = null;
      if (id) {
        room = getRoomById(id);
        if (!room) {
          console.error(
            pc.red(
              `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
            ),
          );
          process.exit(1);
        }
      } else {
        const pickedRoomId = await select<string>({
          message: "Select room to inspect:",
          choices: rooms.map((r) => {
            const count = (r.groupIds ?? r.groupJidRowIds ?? []).length;
            return {
              name: `${r.id} ${pc.dim(`(${count} groups)`)}`,
              value: r.id,
            };
          }),
        });
        room = getRoomById(pickedRoomId);
      }

      if (!room) return;

      printRoomDetail(room, undefined);
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("groups [id]", { hidden: true })
  .description("Print out the WhatsApp groups configured in a room")
  .action(async (id?: string) => {
    try {
      const rooms = getRooms();
      if (rooms.length === 0) {
        console.log(
          pc.yellow(
            "\nNo rooms found. Use 'wape rooms new <id>' to create one.\n",
          ),
        );
        return;
      }

      let room: Room | null = null;
      if (id) {
        room = getRoomById(id);
        if (!room) {
          console.error(
            pc.red(
              `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
            ),
          );
          process.exit(1);
        }
      } else {
        const pickedRoomId = await select<string>({
          message: "Select room to view groups:",
          choices: rooms.map((r) => {
            const count = (r.groupIds ?? r.groupJidRowIds ?? []).length;
            return {
              name: `${r.id} ${pc.dim(`(${count} groups)`)}`,
              value: r.id,
            };
          }),
        });
        room = getRoomById(pickedRoomId);
      }

      if (!room) return;

      printRoomGroups(room, undefined);
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("rank [id]")
  .description(
    "Rank a room's groups by acceptance score, Nigerian demographics, join growth, and activity",
  )
  .option(
    "-d, --days <number>",
    "Count joins and messages within this many recent days (default: 30)",
    "30",
  )
  .option(
    "-s, --sort-by <field>",
    "Sort by acceptance-score, strict-acceptance-score, members, nigerian-count, nigerian-percent, new-members, join-rate, new-nigerian-count, new-nigerian-percent, unique-invite-links, or messages-per-day (default: acceptance-score, or strict-acceptance-score with --strict)",
  )
  .option(
    "-o, --sort-order <order>",
    "Sort ascending or descending (default: desc)",
    "desc",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "--locate",
    "Interactively check ranked groups and sweep the connected phone (adb) once, highlighting each checked group as it appears on screen",
  )
  .option(
    "--no-locate",
    "Only print the rank table, without the interactive phone picker",
  )
  .option(
    "--serial <serial>",
    "Android device serial to scroll when more than one device is connected",
  )
  .option(
    "--include-communities",
    "Include groups that belong to a community (left out of the rank table and picker by default)",
  )
  .option(
    "--include-provisional",
    "Include groups with a provisional score (tenure under 7 days, or under --days when --days is smaller; left out by default)",
  )
  .option(
    "--strict",
    "Treat members already saved as contacts as no reach at all, so only people I do not know yet count toward audience. Off by default",
  )
  .option(
    "--compare",
    "Show the normal score and the strict score side by side, each in its own colour. Implies the strict view",
  )
  .option(
    "--ignore",
    "Interactively pick groups to leave out of this room's rank table and phone picker (current ignores are pre-checked, so unchecking restores them)",
  )
  .option(
    "--relocate",
    "After each sweep, return to the picker to check more groups instead of exiting. Groups already located on the phone are disabled in later pickers",
  )
  .action(
    async (
      id?: string,
      options?: {
        days?: string;
        sortBy?: string;
        sortOrder?: string;
        backup?: string;
        key?: string;
        locate?: boolean;
        serial?: string;
        relocate?: boolean;
        includeCommunities?: boolean;
        includeProvisional?: boolean;
        ignore?: boolean;
        strict?: boolean;
        compare?: boolean;
      },
    ) => {
      try {
        const rooms = getRooms();
        if (rooms.length === 0) {
          console.log(
            pc.yellow(
              "\nNo rooms found. Use 'wape rooms new <id>' to create one.\n",
            ),
          );
          return;
        }

        let room: Room | null = null;
        if (id) {
          room = getRoomById(id);
          if (!room) {
            console.error(
              pc.red(
                `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
              ),
            );
            process.exit(1);
          }
        } else {
          const pickedRoomId = await select<string>({
            message: "Select room to rank:",
            choices: rooms.map((item) => {
              const count = (item.groupIds ?? item.groupJidRowIds ?? []).length;
              return {
                name: `${item.id} ${pc.dim(`(${count} groups)`)}`,
                value: item.id,
              };
            }),
          });
          room = getRoomById(pickedRoomId);
        }

        if (!room) return;

        const days = options?.days !== undefined ? Number(options.days) : 30;
        if (!Number.isInteger(days) || days <= 0) {
          console.error(
            pc.red("\n❌ Error: --days must be a positive integer.\n"),
          );
          process.exit(1);
        }

        const requestedSortBy = options?.sortBy;
        const sortBy =
          requestedSortBy === undefined
            ? undefined
            : ROOM_RANK_SORT_FIELDS.find((field) => field === requestedSortBy);
        if (requestedSortBy !== undefined && !sortBy) {
          console.error(
            pc.red(
              `\n❌ Error: --sort-by must be one of: ${ROOM_RANK_SORT_FIELDS.join(", ")}.\n`,
            ),
          );
          process.exit(1);
        }

        const requestedSortOrder = options?.sortOrder ?? "desc";
        if (requestedSortOrder !== "asc" && requestedSortOrder !== "desc") {
          console.error(
            pc.red("\n❌ Error: --sort-order must be 'asc' or 'desc'.\n"),
          );
          process.exit(1);
        }
        const sortOrder: "asc" | "desc" = requestedSortOrder;
        // --compare wins over --strict: it shows both scores anyway.
        const scoreMode: RoomRankScoreMode = options?.compare
          ? "compare"
          : options?.strict
            ? "strict"
            : "normal";

        const interactiveTerminal =
          Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);
        if (options?.ignore && !interactiveTerminal) {
          console.error(
            pc.red(
              "\n❌ Error: --ignore needs an interactive terminal so you can pick what to ignore.\n",
            ),
          );
          process.exit(1);
        }

        const { db, groups } = await loadDbAndGroups(
          options?.backup,
          options?.key,
        );
        const resolved = resolveRoomGroups(room, groups);
        const activeJids = new Set(
          resolved.resolvedItems
            .filter((item) => !item.isMissing && item.resolvedJidRowId !== null)
            .map((item) => item.resolvedJidRowId!),
        );
        const roomGroups = groups.filter((group) =>
          activeJids.has(group.jidRowId),
        );
        const groupByJidRowId = new Map(
          groups.map((group) => [group.jidRowId, group]),
        );
        const rankGroups = resolveCommunityRankGroups(roomGroups, groups);
        if (!isGroupContributionsBackfilled()) {
          console.log(
            pc.dim(
              "\nBackfilling contribution ledger from backup history (one-time)...",
            ),
          );
          backfillGroupContributionsFromBackup(db.$client);
        }
        const nowMs = Date.now();
        const cutoffMs = nowMs - Math.max(1, days) * 24 * 60 * 60 * 1000;
        const noveltyJids = Array.from(
          new Set(
            rankGroups.flatMap((group) => {
              const statsGroup =
                groupByJidRowId.get(group.statsJidRowId ?? group.jidRowId) ??
                group;
              return [group.jidString, statsGroup.jidString];
            }),
          ),
        );
        const noveltyByJid = getGroupNoveltyCounts(
          noveltyJids,
          cutoffMs,
          nowMs,
        );
        const noveltyByGroup = new Map<number, GroupNoveltyCounts>();
        for (const group of rankGroups) {
          const statsJidRowId = group.statsJidRowId ?? group.jidRowId;
          const statsGroup = groupByJidRowId.get(statsJidRowId) ?? group;
          noveltyByGroup.set(
            statsJidRowId,
            noveltyByJid.get(statsGroup.jidString) ?? {
              novelPhones: 0,
              novelLinks: 0,
            },
          );
        }
        const ranks = await rankRoomGroups(db, rankGroups, days, nowMs, {
          noveltyByGroup,
          savedPhones: getSavedContactPhones(),
        });
        if (options?.ignore) {
          const saved = await manageRoomRankIgnores({
            room,
            groups: roomGroups,
            ranks,
          });
          if (!saved) return;
        }
        const roomRankIgnores = getRoomRankIgnores(room.id);
        const { kept: ranksAfterIgnores, ignored: ignoredRanks } =
          partitionRoomRanksByIgnores({
            ranks,
            ignoredGroupJids: new Set(
              roomRankIgnores.map((entry) => entry.jid),
            ),
            jidStringByRowId: new Map(
              roomGroups.map((group) => [group.jidRowId, group.jidString]),
            ),
          });
        const formatIgnoredNote = (count: number): string =>
          `${count} group${count === 1 ? "" : "s"} hidden by this room's rank ignores. Run --ignore to change them.`;
        const visibleRanks = filterRoomRanks(ranksAfterIgnores, {
          days,
          includeCommunities: options?.includeCommunities,
          includeProvisional: options?.includeProvisional,
        });
        if (visibleRanks.length === 0 && ranks.length > 0) {
          if (ranksAfterIgnores.length === 0) {
            console.log(
              pc.yellow(
                `\nNo groups to rank in room '${room.id}': all ${ranks.length} ranked group${ranks.length === 1 ? " is" : "s are"} ignored for this room. Run --ignore to restore them.\n`,
              ),
            );
          } else {
            if (ignoredRanks.length > 0) {
              console.log(
                pc.dim(`\n${formatIgnoredNote(ignoredRanks.length)}`),
              );
            }
            console.log(
              pc.yellow(
                `\n${formatAllRanksHiddenMessage({
                  roomId: room.id,
                  rankedCount: ranksAfterIgnores.length,
                  includeCommunities: options?.includeCommunities,
                  includeProvisional: options?.includeProvisional,
                })}\n`,
              ),
            );
          }
          return;
        }
        if (ignoredRanks.length > 0 && ranksAfterIgnores.length > 0) {
          console.log(pc.dim(`\n${formatIgnoredNote(ignoredRanks.length)}`));
        }
        printRoomRank(room, visibleRanks, days, {
          sortBy,
          sortOrder,
          scoreMode,
        });

        const locateRequested =
          options?.locate === true || options?.relocate === true;
        const locateDisabled = options?.locate === false;
        const wanted =
          !locateDisabled && visibleRanks.length > 0 && locateRequested;

        if (wanted) {
          if (!interactiveTerminal) {
            console.error(
              pc.red(
                "\n❌ Error: --locate or --relocate needs an interactive terminal so you can pick groups.\n",
              ),
            );
            process.exit(1);
          }

          const { driver, serial } = await resolveAdbDevice({
            serial: options?.serial,
          });
          console.log(
            pc.dim(
              `Phone locating on device ${serial}. Keep WhatsApp open on the Chats tab while wape scrolls.`,
            ),
          );
          await runRankPhoneLocator({
            room,
            ranks: visibleRanks,
            days,
            driver,
            relocate: options?.relocate ?? false,
            scoreMode,
            sortBy,
            sortOrder,
          });
        }
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

roomCmd
  .command("new <id>")
  .alias("create")
  .description("Create a new room with the specified ID interactively")
  .action(async (id: string) => {
    try {
      const { groups } = await loadDbAndGroups();
      await createRoomInteractive(groups, id);
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("add [id]")
  .description("Add new groups to an existing room")
  .action(async (id?: string) => {
    try {
      const { groups } = await loadDbAndGroups();
      await addGroupsToRoomInteractive(groups, id);
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("remove [id]")
  .alias("rm")
  .description("Remove groups from an existing room")
  .action(async (id?: string) => {
    try {
      const { groups } = await loadDbAndGroups();
      await removeGroupsFromRoomInteractive(groups, id);
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("rename <oldId> <newId>")
  .alias("reid")
  .alias("mv")
  .description("Assign a new ID to a room")
  .action((oldId: string, newId: string) => {
    const res = renameRoomId(oldId, newId);
    if (!res.success) {
      console.error(pc.red(`\n❌ Error: ${res.error}\n`));
      process.exit(1);
    }

    console.log(
      pc.green(`\n✅ Room '${oldId}' renamed to '${newId}' successfully.\n`),
    );
  });

roomCmd
  .command("delete <id> [ids...]")
  .description("Delete one or more rooms by ID")
  .action(async (id: string, extraIds?: string[]) => {
    const allIds = [id, ...(extraIds ?? [])];
    for (const targetId of allIds) {
      const success = deleteRoom(targetId);
      if (success) {
        console.log(pc.green(`\n🗑️ Room '${targetId}' deleted successfully.`));
      } else {
        console.log(pc.yellow(`\nRoom '${targetId}' not found.`));
      }
    }
    console.log("");
  });

roomCmd
  .command("reset [ids...]", { hidden: true })
  .description("Clear groups and/or contact list from one or more rooms")
  .option("-y, --yes", "Skip confirmation prompt")
  .action(async (ids?: string[], _options?: { yes?: boolean }) => {
    const rooms = getRooms();
    if (rooms.length === 0) {
      console.log(pc.yellow("\nNo rooms found to reset.\n"));
      return;
    }

    let targetIds: string[] = ids ?? [];
    if (targetIds.length === 0) {
      if (!process.stdout.isTTY) {
        console.error(
          pc.red("\n❌ Error: Please specify at least one room ID to reset.\n"),
        );
        process.exit(1);
      }
      const picked = await select<string>({
        message: "Select room to reset:",
        choices: rooms.map((r) => {
          const count = (r.groupIds ?? r.groupJidRowIds ?? []).length;
          return {
            name: `${pc.bold(r.id)} (${count} groups, list: ${r.targetList ?? r.id})`,
            value: r.id,
          };
        }),
      });
      targetIds = [picked];
    }

    for (const rid of targetIds) {
      const room = getRoomById(rid);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${rid}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        continue;
      }

      const listName = room.targetList
        ? normalizeListName(room.targetList)
        : room.id;
      const groupRes = clearRoomGroups(room.id);
      const listRes = clearListContacts(listName);

      console.log(
        pc.green(
          `\n🧹 Reset room '${room.id}': cleared ${groupRes.clearedGroupsCount} groups and ${listRes.clearedCount.toLocaleString()} contacts from '${listName}'.`,
        ),
      );
    }
    console.log("");
  });

roomCmd
  .command("path <id>")
  .description("Get the contact list name for a room")
  .action((id: string) => {
    const room = getRoomById(id);
    if (!room) {
      console.error(
        pc.red(
          `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
        ),
      );
      process.exit(1);
    }
    const listName = room.targetList
      ? normalizeListName(room.targetList)
      : room.id;
    console.log(listName);
  });

roomCmd
  .command("patch <id> <files...>", { hidden: true })
  .description(
    "Import and merge contacts from external text/vCard (.vcf) file(s) into a room's list",
  )
  .action((id: string, files: string[]) => {
    try {
      const room = getRoomById(id);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }

      const targetListName = room.targetList
        ? normalizeListName(room.targetList)
        : room.id;
      const allNewContacts = new Set<string>();

      for (const f of files) {
        const resolvedPath = resolve(f);
        if (!existsSync(resolvedPath)) {
          console.error(
            pc.red(`\n❌ Error: File '${f}' not found at ${resolvedPath}\n`),
          );
          process.exit(1);
        }
        const contacts = readContactsFromFile(resolvedPath);
        for (const c of contacts) allNewContacts.add(c);
      }

      if (allNewContacts.size === 0) {
        console.log(
          pc.yellow(
            `\nNo valid Nigerian phone numbers found in the provided file(s).\n`,
          ),
        );
        return;
      }

      const mergeResult = mergeContactsIntoFile(targetListName, allNewContacts);

      console.log(pc.green("\n" + "=".repeat(58)));
      console.log(pc.bold(pc.green(`        PATCH REPORT: Room '${room.id}'`)));
      console.log("=".repeat(58));
      console.log(
        `${pc.bold("Target List:")}             ${pc.cyan(targetListName)}`,
      );
      console.log(`${pc.bold("Source File(s):")}          ${files.join(", ")}`);
      console.log(
        `${pc.bold("Valid Extracts Found:")}    ${pc.yellow(mergeResult.uniqueExtractsCount.toLocaleString())}`,
      );
      console.log(
        `${pc.bold("New Contacts Added:")}      ${pc.green("+" + mergeResult.addedCount.toLocaleString())}`,
      );
      console.log(
        `${pc.bold("Total Contacts in Room:")}  ${pc.magenta(mergeResult.totalCount.toLocaleString())}`,
      );
      console.log("=".repeat(58) + "\n");
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("unpatch <id> <files...>", { hidden: true })
  .description(
    "Remove contacts present in external text/vCard (.vcf) file(s) from a room's list",
  )
  .action((id: string, files: string[]) => {
    try {
      const room = getRoomById(id);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }

      const targetListName = room.targetList
        ? normalizeListName(room.targetList)
        : room.id;
      const allRemoveContacts = new Set<string>();

      for (const f of files) {
        const resolvedPath = resolve(f);
        if (!existsSync(resolvedPath)) {
          console.error(
            pc.red(`\n❌ Error: File '${f}' not found at ${resolvedPath}\n`),
          );
          process.exit(1);
        }
        const contacts = readContactsFromFile(resolvedPath);
        for (const c of contacts) allRemoveContacts.add(c);
      }

      if (allRemoveContacts.size === 0) {
        console.log(
          pc.yellow(
            `\nNo valid Nigerian phone numbers found in the provided file(s) to unpatch.\n`,
          ),
        );
        return;
      }

      const unmergeResult = unmergeContactsFromFile(
        targetListName,
        allRemoveContacts,
      );

      console.log(pc.yellow("\n" + "=".repeat(58)));
      console.log(
        pc.bold(pc.yellow(`       UNPATCH REPORT: Room '${room.id}'`)),
      );
      console.log("=".repeat(58));
      console.log(
        `${pc.bold("Target List:")}             ${pc.cyan(targetListName)}`,
      );
      console.log(`${pc.bold("Source File(s):")}          ${files.join(", ")}`);
      console.log(
        `${pc.bold("Valid Extracts Found:")}    ${pc.yellow(unmergeResult.uniqueExtractsCount.toLocaleString())}`,
      );
      console.log(
        `${pc.bold("Contacts Removed:")}        ${pc.red("-" + unmergeResult.removedCount.toLocaleString())}`,
      );
      console.log(
        `${pc.bold("Total Contacts in Room:")}  ${pc.magenta(unmergeResult.totalCount.toLocaleString())}`,
      );
      console.log("=".repeat(58) + "\n");
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

roomCmd
  .command("scan [ids...]", { hidden: true })
  .description("Scan all configured rooms, or specific rooms by ID")
  .option("--main", "Force export to global main list")
  .option("--lock", "Force export to global lock list")
  .action(async (ids?: string[], opts?: { main?: boolean; lock?: boolean }) => {
    const allRooms = getRooms();
    if (allRooms.length === 0) {
      console.log(
        pc.yellow("\nNo rooms configured. Use 'wape rooms new <id>' first.\n"),
      );
      return;
    }

    const { db, groups } = await loadDbAndGroups();

    if (!ids || ids.length === 0) {
      console.log(
        pc.cyan(`\n🏠 Scanning all ${allRooms.length} configured room(s)...\n`),
      );
      if (opts?.main || opts?.lock) {
        for (const room of allRooms) {
          await scanSingleRoom(db, groups, room, opts);
        }
      } else {
        await scanMultipleRooms(db, groups, allRooms);
      }
      return;
    }

    for (const id of ids) {
      const room = getRoomById(id);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        continue;
      }
      await scanSingleRoom(db, groups, room, opts);
    }
  });

interface ExecuteCompareOptions {
  targets: { label: string; filePath: string; room?: Room | null }[];
  title?: string;
  source?: boolean;
  all?: boolean;
  interactive?: boolean;
}

function renderContactSourceDetail(
  normalized: string,
  options?: { roomId?: string },
): string {
  const provenance = getContactProvenance(normalized);
  const roomFilter = options?.roomId?.trim().toLowerCase();
  if (!provenance) {
    return pc.yellow(
      `No provenance records found for contact: ${formatPhoneNumber(normalized)} (${normalized})`,
    );
  }

  const groups = roomFilter
    ? provenance.groups.filter((g) =>
        g.rooms?.some((r) => r.toLowerCase() === roomFilter),
      )
    : provenance.groups;
  const rooms = roomFilter
    ? provenance.rooms.filter((r) => r.toLowerCase() === roomFilter)
    : provenance.rooms;

  if (
    groups.length === 0 &&
    rooms.length === 0 &&
    provenance.lists.length === 0
  ) {
    return pc.yellow(
      `No provenance records found for contact: ${formatPhoneNumber(normalized)} (${normalized})`,
    );
  }

  const lines = [
    pc.bold(pc.cyan(`📱 ${formatPhoneNumber(normalized)} (${normalized})`)),
    pc.dim(`Groups identified in: ${provenance.totalGroupsCount}`),
  ];

  if (groups.length > 0) {
    lines.push("", pc.bold(pc.underline("IDENTIFIED GROUPS:")));
    groups.forEach((g, gIdx) => {
      lines.push(
        `  ${pc.bold(`${gIdx + 1}.`)} ${formatProvenanceGroupItem(g)}`,
      );
    });
  }

  if (rooms.length > 0) {
    lines.push("", `${pc.bold("ROOMS:")} ${pc.green(rooms.join(", "))}`);
  }
  if (provenance.lists.length > 0) {
    lines.push(`${pc.bold("LISTS:")} ${pc.green(provenance.lists.join(", "))}`);
  }

  return lines.join("\n");
}

async function browseContactSourcesInteractively(
  contacts: string[],
  options?: { message?: string; roomId?: string },
): Promise<void> {
  if (contacts.length === 0) return;
  if (!interactiveInputAvailable()) {
    console.log(
      pc.dim("\n(Interactive mode unavailable: no terminal detected)\n"),
    );
    return;
  }
  const details = new Map<string, string>();
  for (const contact of contacts) {
    details.set(contact, renderContactSourceDetail(contact, options));
  }
  await sourcePicker({
    message: options?.message ?? "Browse contact sources",
    pageSize: 12,
    items: contacts.map((contact) => ({
      name: formatPhoneNumber(contact),
      value: contact,
    })),
    renderDetail: (item) => details.get(item.value) ?? "",
  });
}

async function executeCompare({
  targets,
  title = "Common Contacts Intersection Analysis",
  source,
  all,
  interactive,
}: ExecuteCompareOptions) {
  const filePaths = targets.map((t) => t.filePath);
  const diff = getComparisonDiff(filePaths);
  const newSet = new Set(diff.newContacts);

  console.log(pc.cyan(`\n🔍 ${title}`));
  targets.forEach((t, idx) => {
    console.log(pc.dim(`Target ${idx + 1}: ${t.label}`));
  });

  const newBadgeSummary =
    diff.newContacts.length > 0
      ? pc.green(` (${diff.newContacts.length.toLocaleString()} new)`)
      : "";

  const headerSummary = all
    ? `Found ${diff.currentCommon.length.toLocaleString()} common contact(s) across all targets${newBadgeSummary}:`
    : `Found ${diff.newContacts.length.toLocaleString()} new common contact(s) across all targets:`;

  console.log(pc.bold(pc.yellow(`\n${headerSummary}\n`)));

  const targetRooms = targets
    .map((t) => t.room)
    .filter((r): r is Room => Boolean(r));

  const printGroupList = (
    groups: NonNullable<ReturnType<typeof getContactProvenance>>["groups"],
    options?: { showRooms?: boolean },
  ) => {
    groups.forEach((group) => {
      console.log(`    • ${formatProvenanceGroupItem(group, options)}`);
    });
  };

  const displayedContacts = all ? diff.currentCommon : diff.newContacts;

  for (const contact of displayedContacts) {
    const isNew = newSet.has(contact);
    const badge = isNew ? `  ${pc.bold(pc.green("[NEW]"))}` : "";
    console.log(`${formatPhoneNumber(contact)}${badge}`);

    if (source && !interactive) {
      const provenance = getContactProvenance(contact);

      if (targetRooms.length > 0) {
        const matchedGroups = new Set<string>();

        for (const room of targetRooms) {
          console.log(`  ${pc.cyan(`Room '${room.id}':`)}`);
          const roomGroups =
            provenance?.groups.filter((group) => {
              const inRoom = isGroupInRoom(group, room);
              if (inRoom) matchedGroups.add(group.jid);
              return inRoom;
            }) ?? [];

          if (roomGroups.length > 0) {
            printGroupList(roomGroups, { showRooms: false });
          } else {
            console.log(`    • ${pc.dim("(No identified group source)")}`);
          }
        }

        const otherGroups =
          provenance?.groups.filter((group) => !matchedGroups.has(group.jid)) ??
          [];
        if (otherGroups.length > 0) {
          console.log(`  ${pc.dim("Other Groups:")}`);
          printGroupList(otherGroups);
        }
      } else {
        if (provenance && provenance.groups.length > 0) {
          printGroupList(provenance.groups);
        } else {
          console.log(`    • ${pc.dim("(No identified group source)")}`);
        }
      }
    }
  }

  const totalSummary = all
    ? diff.newContacts.length > 0
      ? `Total Common Contacts: ${diff.currentCommon.length.toLocaleString()} (+${diff.newContacts.length.toLocaleString()} new)`
      : `Total Common Contacts: ${diff.currentCommon.length.toLocaleString()}`
    : `Total New Common Contacts: ${diff.newContacts.length.toLocaleString()}`;

  console.log(pc.bold(pc.green(`\n${totalSummary}\n`)));

  // Automatically copy new contacts with [NEW] tag to clipboard, each on its own line
  if (diff.newContacts.length > 0) {
    const clipboardText = diff.newContacts
      .map((contact) => `${formatPhoneNumber(contact)}  [NEW]`)
      .join("\n");
    const copied = await copyToClipboard(clipboardText);
    if (copied) {
      console.log(
        pc.dim(
          `📋 Copied ${diff.newContacts.length.toLocaleString()} new contact(s) with [NEW] tag to clipboard.\n`,
        ),
      );
    }
  }

  // Automatically record / update the comparison record for future runs
  saveNotedComparison(filePaths, diff.currentCommon);

  if (interactive) {
    await browseContactSourcesInteractively(displayedContacts, {
      message: "Browse sources for common contacts",
    });
  }
}

async function executeBundle(
  targets: { label: string; filePath: string }[],
  options?: {
    backup?: string;
    key?: string;
    label?: string;
  },
) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath: options?.backup,
    backupKey: options?.key,
  });
  const db = getDatabase(dbPath);

  // Fetch groups and links concurrently from the SQLite database
  const [groups, extractedLinksWithSources] = await Promise.all([
    fetchAllGroups(db),
    extractWhatsAppGroupLinksWithSources(db),
  ]);

  // 1. General room scan (scan all configured rooms in batch to update their lists)
  const allRooms = getRooms();
  if (allRooms.length > 0) {
    // An ad-hoc backup records its room scan under its owner's one-off label
    // (reused from an earlier scan of the same account when known) instead of
    // silently landing in the primary source. Resolving inside this block
    // keeps a bundle with no rooms from prompting for a label that would
    // never be stored.
    const isOneoff = Boolean(options?.key || options?.label);
    const oneoffIdentity = isOneoff
      ? await resolveOneoffBackupLabel({
          db,
          explicitLabel: options?.label,
          promptIfUnknown: true,
          log: (message) => console.log(message),
        })
      : null;
    console.log(
      pc.cyan(`\n🏠 Scanning all ${allRooms.length} configured room(s)...\n`),
    );
    await scanMultipleRooms(
      db,
      groups,
      allRooms,
      oneoffIdentity
        ? {
            scanType: "oneoff",
            sourceLabel: oneoffIdentity.label,
            ownerPhone: oneoffIdentity.ownerPhone,
            ownerLid: oneoffIdentity.ownerLid,
          }
        : undefined,
    );
  }

  // 2. Calculate comparison diff (reads freshly updated room list files)
  const filePaths = targets.map((t) => t.filePath);
  const diff = getComparisonDiff(filePaths);
  const newContacts = diff.newContacts;

  // 3. Extract new group invite links from backup database
  const recordedLinks = new Set(getSavedLinks());
  const newLinksWithSources = extractedLinksWithSources.filter(
    (item) => !recordedLinks.has(item.link),
  );
  const newLinks = newLinksWithSources.map((item) => item.link);

  const formattedNewContacts = newContacts.map(
    (contact) => `${formatPhoneNumber(contact)}  [NEW]`,
  );

  for (const contact of newContacts) {
    console.log(`${formatPhoneNumber(contact)}  ${pc.bold(pc.green("[NEW]"))}`);
    const provenance = getContactProvenance(contact);
    if (provenance) {
      printContactSourceReport(provenance, contact);
    }
  }

  const formattedLinkSections = formatExtractedLinkGroups(
    newLinksWithSources,
    allRooms,
  );

  if (formattedLinkSections.length > 0) {
    if (newContacts.length > 0) {
      console.log("");
    }
    console.log(formattedLinkSections.join("\n\n"));
  }

  const clipboardItems = [
    ...formattedNewContacts,
    ...(formattedLinkSections.length > 0 ? formattedLinkSections : []),
  ];
  let copied = false;
  if (clipboardItems.length > 0) {
    copied = await copyToClipboard(clipboardItems.join("\n\n"));
  }

  saveNotedComparison(filePaths, diff.currentCommon);
  if (newLinks.length > 0) {
    saveLinks(
      newLinksWithSources.map((item) => ({
        url: item.link,
        groupJid: item.sources[0]?.jid,
        groupName: item.sources[0]?.subject,
        firstSeenAtMs: item.sources[0]?.firstSeenAtMs,
        sources: toSaveLinkSources(item.sources),
      })),
    );
  }

  if (clipboardItems.length === 0) {
    console.log(
      pc.yellow(
        "\nNo new common contacts or new WhatsApp group invite links found.\n",
      ),
    );
  } else if (copied) {
    const parts: string[] = [];
    if (newContacts.length > 0) {
      parts.push(`${newContacts.length.toLocaleString()} new contact(s)`);
    }
    if (newLinks.length > 0) {
      parts.push(`${newLinks.length.toLocaleString()} new group link(s)`);
    }
    console.log(pc.dim(`\n📋 Copied ${parts.join(" and ")} to clipboard.\n`));
  }
  process.exit(0);
}

roomCmd
  .command("compare [rooms...]", { hidden: true })
  .description(
    "Find and list common contacts across rooms in XXXX XXX XXXX format",
  )
  .option(
    "-s, --source",
    "Display identified sources alongside each common contact",
  )
  .option("--all", "Show all common contacts, not just new ones")
  .option(
    "-i, --interactive",
    "Browse contact sources interactively with arrow keys instead of printing them all",
  )
  .action(
    async (
      roomIds?: string[],
      options?: { source?: boolean; all?: boolean; interactive?: boolean },
    ) => {
      try {
        const allRooms = getRooms();
        let targetRooms: Room[] = [];

        if (!roomIds || roomIds.length === 0) {
          const cfg = getAppConfig();
          if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
            for (const id of cfg.defaultCompareRooms) {
              const r = getRoomById(id);
              if (r) targetRooms.push(r);
            }
          }
          if (targetRooms.length < 2) {
            if (allRooms.length < 2) {
              console.error(
                pc.red(
                  `\n❌ Error: Please provide at least two rooms to compare (or configure at least 2 rooms).\n`,
                ),
              );
              process.exit(1);
            }
            targetRooms = allRooms;
          }
        } else if (roomIds.length === 1) {
          console.error(
            pc.red(
              `\n❌ Error: Please provide at least two rooms to compare.\n`,
            ),
          );
          process.exit(1);
        } else {
          for (const id of roomIds) {
            const r = getRoomById(id);
            if (!r) {
              console.error(
                pc.red(
                  `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
                ),
              );
              process.exit(1);
            }
            targetRooms.push(r);
          }
        }

        const resolvedTargets = targetRooms.map((r) => {
          const listName = r.targetList
            ? normalizeListName(r.targetList)
            : r.id;
          return {
            label: `Room '${r.id}'`,
            filePath: listName,
            room: r,
          };
        });

        await executeCompare({
          targets: resolvedTargets,
          title: "Rooms Common Contacts Intersection Analysis",
          all: options?.all ?? false,
          source: options?.source ?? !options?.all,
          interactive: options?.interactive,
        });
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

roomCmd
  .command("bundle [rooms...]", { hidden: true })
  .description(
    "Compare rooms to extract only new common contacts alongside new WhatsApp group invite links, and copy both to clipboard",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(
    async (roomIds?: string[], options?: { backup?: string; key?: string }) => {
      try {
        const allRooms = getRooms();
        let targetRooms: Room[] = [];

        if (!roomIds || roomIds.length === 0) {
          const cfg = getAppConfig();
          if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
            for (const id of cfg.defaultCompareRooms) {
              const r = getRoomById(id);
              if (r) targetRooms.push(r);
            }
          }
          if (targetRooms.length < 2) {
            if (allRooms.length < 2) {
              console.error(
                pc.red(
                  `\n❌ Error: Please provide at least two rooms to bundle (or configure at least 2 rooms).\n`,
                ),
              );
              process.exit(1);
            }
            targetRooms = allRooms;
          }
        } else if (roomIds.length === 1) {
          console.error(
            pc.red(
              `\n❌ Error: Please provide at least two rooms to bundle.\n`,
            ),
          );
          process.exit(1);
        } else {
          for (const id of roomIds) {
            const r = getRoomById(id);
            if (!r) {
              console.error(
                pc.red(
                  `\n❌ Error: Room '${id}' not found. Use 'wape rooms list' to see all rooms.\n`,
                ),
              );
              process.exit(1);
            }
            targetRooms.push(r);
          }
        }

        const resolvedTargets = targetRooms.map((r) => {
          const listName = r.targetList
            ? normalizeListName(r.targetList)
            : r.id;
          return {
            label: `Room '${r.id}'`,
            filePath: listName,
          };
        });

        await executeBundle(resolvedTargets, options);
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

// Default `wape rooms` without subcommands shows help
roomCmd.action(() => {
  roomCmd.outputHelp();
});

/**
 * Compare Contacts (Intersection) Command
 */
program
  .command("compare [targets...]")
  .description(
    "Find and list common contacts across multiple lists or rooms in XXXX XXX XXXX format",
  )
  .option(
    "-s, --source",
    "Display identified sources alongside each common contact",
  )
  .option(
    "-i, --interactive",
    "Browse contact sources interactively with arrow keys instead of printing them all",
  )
  .action(
    async (
      targets?: string[],
      options?: { source?: boolean; interactive?: boolean },
    ) => {
      try {
        let resolvedTargets: {
          label: string;
          filePath: string;
          room?: Room | null;
        }[] = [];

        if (!targets || targets.length === 0) {
          const cfg = getAppConfig();
          if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
            resolvedTargets = cfg.defaultCompareRooms.map((t) =>
              resolveTargetToList(t),
            );
          } else {
            resolvedTargets = [
              { label: "Main List", filePath: "main" },
              { label: "Lock List", filePath: "lock" },
            ];
          }
        } else if (targets.length === 1) {
          console.error(
            pc.red(
              `\n❌ Error: Please provide at least two targets to compare.\n`,
            ),
          );
          process.exit(1);
        } else {
          resolvedTargets = targets.map((t) => resolveTargetToList(t));
        }

        await executeCompare({
          targets: resolvedTargets,
          title: "Common Contacts Intersection Analysis",
          source: options?.source,
          all: true,
          interactive: options?.interactive,
        });
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

/**
 * Bundle Command
 */
program
  .command("bundle [targets...]")
  .description(
    "Compare rooms or lists to extract only new common contacts alongside new WhatsApp group invite links, and copy both to clipboard",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "-l, --label <label>",
    "Label for ad-hoc or one-off backup provenance (e.g. Alice - Work Phone)",
  )
  .option(
    "-t, --to <nameOrPath>",
    "Direct output to a specific list file or name",
  )
  .action(
    async (
      targets?: string[],
      options?: {
        backup?: string;
        key?: string;
        label?: string;
        to?: string;
      },
    ) => {
      try {
        let resolvedTargets: { label: string; filePath: string }[] = [];

        if (!targets || targets.length === 0) {
          const cfg = getAppConfig();
          if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
            resolvedTargets = cfg.defaultCompareRooms.map((t) =>
              resolveTargetToList(t),
            );
          } else {
            const allRooms = getRooms();
            if (allRooms.length >= 2) {
              resolvedTargets = allRooms.map((r) => {
                const listName = r.targetList
                  ? normalizeListName(r.targetList)
                  : r.id;
                return {
                  label: `Room '${r.id}'`,
                  filePath: listName,
                };
              });
            } else {
              resolvedTargets = [
                {
                  label: "Main List",
                  filePath: "main",
                },
                {
                  label: "Lock List",
                  filePath: "lock",
                },
              ];
            }
          }
        } else if (targets.length === 1) {
          console.error(
            pc.red(
              `\n❌ Error: Please provide at least two targets to bundle.\n`,
            ),
          );
          process.exit(1);
        } else {
          resolvedTargets = targets.map((t) => resolveTargetToList(t));
        }

        await executeBundle(resolvedTargets, options);
      } catch (error) {
        console.error(
          pc.red(
            `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    },
  );

/**
 * Stats Handler & Command
 */
function handleStats(targets?: string[]) {
  try {
    if (!targets || targets.length === 0) {
      // Global inventory across all lists
      const globalSummary = getGlobalInventory();

      console.log(pc.cyan(`\n📊 wape Lists Stats Summary\n`));
      console.log("=".repeat(65));
      console.log(
        `${pc.bold("List Name".padEnd(35))} ${pc.bold("Contacts Count")}`,
      );
      console.log("-".repeat(65));

      globalSummary.lists.forEach((list) => {
        console.log(
          `${pc.white(list.name.padEnd(35))} ${pc.yellow(list.count.toLocaleString().padStart(12))}`,
        );
      });

      console.log("=".repeat(65));
      console.log(
        `${pc.bold(pc.green("Grand Unique Total (All Lists Combined):"))} ${pc.bold(pc.green(globalSummary.grandUniqueTotal.toLocaleString()))}`,
      );
      console.log("=".repeat(65) + "\n");
      return;
    }

    if (targets.length === 1 && targets[0]) {
      // Stats for a single list
      const target = resolveTargetToList(targets[0]);
      const contacts = readContactsFromFile(target.filePath);

      console.log(pc.cyan("\n" + "=".repeat(65)));
      console.log(pc.bold(pc.cyan(`📊 STATS: ${target.label.toUpperCase()}`)));
      console.log("=".repeat(65));
      console.log(
        `${pc.bold("Target:")}               ${pc.green(target.label)}`,
      );
      console.log(
        `${pc.bold("Total Unique Contacts:")} ${pc.magenta(contacts.size.toLocaleString())}`,
      );
      console.log("=".repeat(65) + "\n");
      return;
    }

    // Comparison across multiple targets
    const filePaths = targets.map((t) => resolveTargetToList(t).filePath);
    const labels = targets.map((t) => resolveTargetToList(t).label);

    if (filePaths.length === 2 && filePaths[0] && filePaths[1]) {
      const stats = getInventoryStats(filePaths[0], filePaths[1]);
      const [labelA, labelB] = labels;

      console.log(pc.cyan("\n" + "=".repeat(65)));
      console.log(pc.bold(pc.cyan("📊 TWO-WAY LIST COMPARISON")));
      console.log("=".repeat(65));
      console.log(
        `  ${pc.bold(labelA?.padEnd(28) ?? "Target A")}: ${pc.yellow(stats.countA.toLocaleString().padStart(8))} contacts`,
      );
      console.log(
        `  ${pc.bold(labelB?.padEnd(28) ?? "Target B")}: ${pc.yellow(stats.countB.toLocaleString().padStart(8))} contacts`,
      );
      console.log("-".repeat(65));
      console.log(
        `  ${pc.bold(pc.green("Common to Both (Intersection):"))}  ${pc.bold(pc.green(stats.commonCount.toLocaleString().padStart(8)))} contacts`,
      );
      console.log(
        `  ${pc.bold(pc.magenta("Total Unique Combined (Union):"))}  ${pc.bold(pc.magenta(stats.unionCount.toLocaleString().padStart(8)))} contacts`,
      );
      console.log("=".repeat(65) + "\n");
      return;
    }

    // Multi-way comparison (3+ lists). Each target's contacts are read once
    // and reused for both the union and the per-list counts below.
    const common = getCommonContacts(filePaths);
    const contactsByPath = new Map<string, Set<string>>();
    for (const f of filePaths) {
      if (!contactsByPath.has(f)) {
        contactsByPath.set(f, readContactsFromFile(f));
      }
    }
    const allUnique = new Set<string>();
    for (const contacts of contactsByPath.values()) {
      contacts.forEach((c) => allUnique.add(c));
    }

    console.log(pc.cyan("\n" + "=".repeat(65)));
    console.log(
      pc.bold(pc.cyan(`📊 MULTI-LIST COMPARISON (${filePaths.length} lists)`)),
    );
    console.log("=".repeat(65));
    filePaths.forEach((f, idx) => {
      const contacts = contactsByPath.get(f) ?? readContactsFromFile(f);
      console.log(
        `  ${pc.bold((labels[idx] ?? "").padEnd(28))}: ${pc.yellow(contacts.size.toLocaleString().padStart(8))} contacts`,
      );
    });
    console.log("-".repeat(65));
    console.log(
      `  ${pc.bold(pc.green("Common to ALL Selected Lists:"))}    ${pc.bold(pc.green(common.length.toLocaleString().padStart(8)))} contacts`,
    );
    console.log(
      `  ${pc.bold(pc.magenta("Total Unique Combined (Union):"))}  ${pc.bold(pc.magenta(allUnique.size.toLocaleString().padStart(8)))} contacts`,
    );
    console.log("=".repeat(65) + "\n");
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

program
  .command("stats [targets...]")
  .description(
    "Display stats: global overview or detailed comparison across targets",
  )
  .action(handleStats);

/**
 * Patch / Import Handler
 */
function handlePatch(
  args: string[] = [],
  opts: { main?: boolean; lock?: boolean } = {},
) {
  try {
    let targetLabel = "";
    let targetListPath = "";
    let fileArgs: string[] = [];

    if (opts.main && opts.lock) {
      console.error(
        pc.red(
          "\n❌ Error: Cannot specify both --main and --lock simultaneously.\n",
        ),
      );
      process.exit(1);
    }

    if (opts.main) {
      targetLabel = "Global Main List";
      targetListPath = "main";
      fileArgs = args;
    } else if (opts.lock) {
      targetLabel = "Global Lock List";
      targetListPath = "lock";
      fileArgs = args;
    } else {
      if (args.length < 2) {
        console.error(
          pc.red(
            "\n❌ Error: Please specify a target list/room and at least one source file.\n" +
              "   Usage: wape lists import <target> <file1.txt> [file2.txt...]\n" +
              "          wape patch <target> <file1.txt> [file2.txt...]\n",
          ),
        );
        process.exit(1);
      }
      const [targetArg, ...restFiles] = args;
      if (!targetArg) {
        console.error(
          pc.red("\n❌ Error: Please specify a target list or room.\n"),
        );
        process.exit(1);
      }
      const resolved = resolveTargetToList(targetArg);
      targetLabel = resolved.label;
      targetListPath = resolved.filePath;
      fileArgs = restFiles;
    }

    if (fileArgs.length === 0) {
      console.error(
        pc.red(
          "\n❌ Error: At least one source text or vCard file must be specified.\n",
        ),
      );
      process.exit(1);
    }

    const allNewContacts = new Set<string>();

    for (const f of fileArgs) {
      const resolvedPath = resolve(f);
      if (!existsSync(resolvedPath)) {
        console.error(
          pc.red(`\n❌ Error: File '${f}' not found at ${resolvedPath}\n`),
        );
        process.exit(1);
      }
      const contacts = readContactsFromFile(resolvedPath);
      for (const c of contacts) allNewContacts.add(c);
    }

    if (allNewContacts.size === 0) {
      console.log(
        pc.yellow(
          "\nNo valid Nigerian phone numbers found in the provided file(s).\n",
        ),
      );
      return;
    }

    const mergeResult = mergeContactsIntoFile(targetListPath, allNewContacts);

    console.log(pc.green("\n" + "=".repeat(58)));
    console.log(pc.bold(pc.green(`        PATCH REPORT: ${targetLabel}`)));
    console.log("=".repeat(58));
    console.log(
      `${pc.bold("Target List:")}             ${pc.cyan(targetListPath)}`,
    );
    console.log(
      `${pc.bold("Source File(s):")}          ${fileArgs.join(", ")}`,
    );
    console.log(
      `${pc.bold("Valid Extracts Found:")}    ${pc.yellow(mergeResult.uniqueExtractsCount.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("New Contacts Added:")}      ${pc.green("+" + mergeResult.addedCount.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("Total Contacts in List:")}  ${pc.magenta(mergeResult.totalCount.toLocaleString())}`,
    );
    console.log("=".repeat(58) + "\n");
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

/**
 * Unpatch / Remove Handler
 */
function handleUnpatch(
  args: string[] = [],
  opts: { main?: boolean; lock?: boolean } = {},
) {
  try {
    let targetLabel = "";
    let targetListPath = "";
    let fileArgs: string[] = [];

    if (opts.main && opts.lock) {
      console.error(
        pc.red(
          "\n❌ Error: Cannot specify both --main and --lock simultaneously.\n",
        ),
      );
      process.exit(1);
    }

    if (opts.main) {
      targetLabel = "Global Main List";
      targetListPath = "main";
      fileArgs = args;
    } else if (opts.lock) {
      targetLabel = "Global Lock List";
      targetListPath = "lock";
      fileArgs = args;
    } else {
      if (args.length < 2) {
        console.error(
          pc.red(
            "\n❌ Error: Please specify a target list/room and at least one source file to unpatch.\n" +
              "   Usage: wape lists remove <target> <file1.vcf> [file2.vcf...]\n" +
              "          wape unpatch <target> <file1.vcf> [file2.vcf...]\n",
          ),
        );
        process.exit(1);
      }
      const [targetArg, ...restFiles] = args;
      if (!targetArg) {
        console.error(
          pc.red("\n❌ Error: Please specify a target list or room.\n"),
        );
        process.exit(1);
      }
      const resolved = resolveTargetToList(targetArg);
      targetLabel = resolved.label;
      targetListPath = resolved.filePath;
      fileArgs = restFiles;
    }

    if (fileArgs.length === 0) {
      console.error(
        pc.red(
          "\n❌ Error: At least one source file must be specified to unpatch.\n",
        ),
      );
      process.exit(1);
    }

    const allRemoveContacts = new Set<string>();

    for (const f of fileArgs) {
      const resolvedPath = resolve(f);
      if (!existsSync(resolvedPath)) {
        console.error(
          pc.red(`\n❌ Error: File '${f}' not found at ${resolvedPath}\n`),
        );
        process.exit(1);
      }
      const contacts = readContactsFromFile(resolvedPath);
      for (const c of contacts) allRemoveContacts.add(c);
    }

    if (allRemoveContacts.size === 0) {
      console.log(
        pc.yellow(
          "\nNo valid Nigerian phone numbers found in the provided file(s) to unpatch.\n",
        ),
      );
      return;
    }

    const unmergeResult = unmergeContactsFromFile(
      targetListPath,
      allRemoveContacts,
    );

    console.log(pc.yellow("\n" + "=".repeat(58)));
    console.log(pc.bold(pc.yellow(`       UNPATCH REPORT: ${targetLabel}`)));
    console.log("=".repeat(58));
    console.log(
      `${pc.bold("Target List:")}             ${pc.cyan(targetListPath)}`,
    );
    console.log(
      `${pc.bold("Source File(s):")}          ${fileArgs.join(", ")}`,
    );
    console.log(
      `${pc.bold("Valid Extracts Found:")}    ${pc.yellow(unmergeResult.uniqueExtractsCount.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("Contacts Removed:")}        ${pc.red("-" + unmergeResult.removedCount.toLocaleString())}`,
    );
    console.log(
      `${pc.bold("Total Contacts in List:")}  ${pc.magenta(unmergeResult.totalCount.toLocaleString())}`,
    );
    console.log("=".repeat(58) + "\n");
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

/**
 * Print Contacts Handler & Command
 */
function handlePrint(target: string) {
  try {
    const resolved = resolveTargetToList(target);
    const contacts = readContactsFromFile(resolved.filePath);

    if (contacts.size === 0) {
      console.log(pc.yellow(`\nNo contacts found in ${resolved.label}.\n`));
      return;
    }

    for (const contact of contacts) {
      console.log(formatPhoneNumber(contact));
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

program
  .command("print <target>")
  .description(
    "Print all phone numbers in a room or list in XXXX XXX XXXX format",
  )
  .action(handlePrint);

program
  .command("move <from> <to>")
  .description(
    "Move all contacts from one list or room to another, emptying the source",
  )
  .action(handleMove);

/**
 * WhatsApp Group Invite Links Handlers & Command
 */
async function handleExtractLinks(
  roomId?: string,
  options?: {
    backup?: string;
    key?: string;
    room?: string;
    group?: string;
    copy?: boolean;
  },
) {
  try {
    const effectiveRoomId = options?.room ?? roomId;
    const groupQuery = options?.group?.trim().toLowerCase();

    if (effectiveRoomId) {
      const room = getRoomById(effectiveRoomId);
      if (!room) {
        console.error(
          pc.red(`\n❌ Error: Room '${effectiveRoomId}' not found.\n`),
        );
        process.exit(1);
      }

      const { db, groups } = await loadDbAndGroups(
        options?.backup,
        options?.key,
      );
      const resolved = resolveRoomGroups(room, groups);
      const activeJidSet = new Set(resolved.activeJidStrings);
      const activeRowIdSet = new Set(resolved.activeJidRowIds);

      if (activeJidSet.size === 0 && activeRowIdSet.size === 0) {
        console.log(
          pc.yellow(
            `\nNo available groups found in room '${room.id}' in the current backup.\n`,
          ),
        );
        return;
      }

      const extractedLinksWithSources =
        await extractWhatsAppGroupLinksWithSources(db);
      const roomLinks = extractedLinksWithSources
        .filter((item) =>
          item.sources.some(
            (s) =>
              ((s.jid && activeJidSet.has(s.jid)) ||
                activeRowIdSet.has(s.chatRowId)) &&
              (!groupQuery ||
                (s.subject ?? "").toLowerCase().includes(groupQuery)),
          ),
        )
        .map((item) => item.link);

      if (roomLinks.length === 0) {
        console.log(
          pc.yellow(
            `\nNo WhatsApp group invite links found in room '${room.id}'.\n`,
          ),
        );
        return;
      }

      const recordedLinks = new Set(getSavedLinks());
      const newRoomLinkItems = extractedLinksWithSources.filter(
        (item) =>
          !recordedLinks.has(item.link) &&
          item.sources.some(
            (s) =>
              (s.jid && activeJidSet.has(s.jid)) ||
              activeRowIdSet.has(s.chatRowId),
          ),
      );
      const newLinks = roomLinks.filter((link) => !recordedLinks.has(link));
      const oldLinks = roomLinks.filter((link) => recordedLinks.has(link));
      if (newRoomLinkItems.length > 0) {
        saveLinks(
          newRoomLinkItems.map((item) => {
            const matchedSource =
              item.sources.find(
                (s) =>
                  (s.jid && activeJidSet.has(s.jid)) ||
                  activeRowIdSet.has(s.chatRowId),
              ) ?? item.sources[0];
            return {
              url: item.link,
              groupJid: matchedSource?.jid,
              groupName: matchedSource?.subject,
              firstSeenAtMs: matchedSource?.firstSeenAtMs,
              sources: toSaveLinkSources(item.sources),
            };
          }),
        );
      }

      const sections: string[] = [];
      if (newLinks.length > 0) {
        sections.push(`[new]\n${joinLinesInChunks(newLinks)}`);
      }
      if (oldLinks.length > 0) {
        sections.push(`[old]\n${joinLinesInChunks(oldLinks)}`);
      }

      const outputText = sections.join("\n\n");
      const copied = await copyToClipboard(outputText);

      console.log(outputText);

      if (copied) {
        const savedNote =
          newLinks.length > 0
            ? ` (${newLinks.length.toLocaleString()} new saved)`
            : "";
        console.log(
          pc.dim(
            `\n📋 Copied ${roomLinks.length.toLocaleString()} link(s) from room '${room.id}' to clipboard.${savedNote}\n`,
          ),
        );
      }
      return;
    }

    const db = await loadDb(options?.backup, options?.key);
    const rawExtractedLinksWithSources =
      await extractWhatsAppGroupLinksWithSources(db);
    const extractedLinksWithSources = groupQuery
      ? rawExtractedLinksWithSources.filter((item) =>
          item.sources.some((s) =>
            (s.subject ?? "").toLowerCase().includes(groupQuery),
          ),
        )
      : rawExtractedLinksWithSources;

    if (extractedLinksWithSources.length === 0) {
      console.log(
        pc.yellow("\nNo WhatsApp group invite links found in backup.\n"),
      );
      return;
    }

    const recordedLinks = new Set(getSavedLinks());
    const newLinksWithSources = extractedLinksWithSources.filter(
      (item) => !recordedLinks.has(item.link),
    );
    const newLinks = newLinksWithSources.map((item) => item.link);

    if (newLinks.length === 0) {
      console.log(
        pc.green(
          `\nAll ${extractedLinksWithSources.length} WhatsApp group invite links found in backup are already recorded in ${getSavedLinksFile()}.\n`,
        ),
      );
      return;
    }

    saveLinks(
      newLinksWithSources.map((item) => ({
        url: item.link,
        groupJid: item.sources[0]?.jid,
        groupName: item.sources[0]?.subject,
        firstSeenAtMs: item.sources[0]?.firstSeenAtMs,
        sources: toSaveLinkSources(item.sources),
      })),
    );

    const allRooms = getRooms();
    const formattedLinkSections = formatExtractedLinkGroups(
      newLinksWithSources,
      allRooms,
    );

    const outputText = formattedLinkSections.join("\n\n");
    const copied = await copyToClipboard(outputText);

    console.log(outputText);

    if (copied) {
      console.log(
        pc.dim(
          `\n📋 Copied ${newLinks.length.toLocaleString()} newly found link(s) to clipboard.\n`,
        ),
      );
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

async function handleSavedLinks(
  opts: ExportFilterOptions & {
    copy?: boolean;
    room?: string;
    group?: string;
  },
) {
  try {
    const links = getSavedLinks(opts);

    if (links.length === 0) {
      if (process.stdout.isTTY) {
        console.log(
          pc.yellow(
            "\nNo WhatsApp group invite links found matching the specified criteria.\n",
          ),
        );
      }
      return;
    }

    if (!process.stdout.isTTY) {
      if (opts.copy) {
        await copyToClipboard(links.join("\n"));
      }
      for (const link of links) {
        process.stdout.write(link + "\n");
      }
      return;
    }

    if (opts.copy) {
      const copied = await copyToClipboard(links.join("\n"));
      if (copied) {
        console.log(
          pc.green(`\n📋 Copied ${links.length} link(s) to clipboard.\n`),
        );
      } else {
        console.log(pc.yellow("\n⚠️  Failed to copy links to clipboard.\n"));
      }
    }

    for (const link of links) {
      console.log(link);
    }

    const copied = await copyToClipboard(links.join("\n"));
    if (copied) {
      console.log(
        pc.dim(
          `\n📋 Copied ${links.length.toLocaleString()} link(s) to clipboard.\n`,
        ),
      );
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

const linksCmd = program
  .command("links")
  .alias("link")
  .description(
    "Extract new WhatsApp group invite links from backups or search saved link history",
  );

linksCmd
  .command("extract [roomId]", { isDefault: true })
  .description(
    `Extract WhatsApp group invite links from backup (or all links from a specific room), record new ones to ${getSavedLinksFile()}, print, and copy them`,
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "--room <id>",
    "Filter links to only those from groups in the specified room",
  )
  .option(
    "-g, --group <query>",
    "Filter links to only those from groups matching <query> (case-insensitive)",
  )
  .option("-c, --copy", "Copy the matching links to the clipboard")
  .action(handleExtractLinks);

linksCmd
  .command("history")
  .alias("search")
  .alias("list")
  .description(
    "Filter through and print WhatsApp group invite links from storage",
  )
  .option(
    "--since <duration>",
    "Filter links saved since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter links saved starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter links saved up to date (YYYY-MM-DD)")
  .option("--last-month", "Filter links saved during last month")
  .option(
    "--last <number>",
    "Limit to the last N most recently saved links (e.g. --last 20, --last 40)",
  )
  .option(
    "--room <id>",
    "Filter links to only those from groups in the specified room",
  )
  .option(
    "-g, --group <query>",
    "Filter links to only those from groups matching <query> (case-insensitive)",
  )
  .option("-c, --copy", "Copy the matching links to the clipboard")
  .action(handleSavedLinks);

/**
 * Ignore Handlers
 */
async function handleIgnore(
  action?: string,
  options?: {
    backup?: string;
    key?: string;
  },
) {
  try {
    if (action?.toLowerCase() === "list") {
      let groups: GroupSummary[] | undefined;
      try {
        const res = await loadDbAndGroups(options?.backup, options?.key);
        groups = res.groups;
      } catch {
        // Fallback
      }
      printIgnoredGroups(groups);
      return;
    }

    console.log(pc.cyan("\n📱 wape - WhatsApp Group Ignore Manager\n"));
    console.log(pc.dim("Decrypting / preparing SQLite database..."));
    const { groups } = await loadDbAndGroups(options?.backup, options?.key);

    if (groups.length === 0) {
      console.log(pc.yellow("No group chats found in the backup."));
      return;
    }

    await ignoreGroupsInteractive(groups);
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

async function handleIgnored(options?: { backup?: string; key?: string }) {
  try {
    let groups: GroupSummary[] | undefined;
    try {
      const res = await loadDbAndGroups(options?.backup, options?.key);
      groups = res.groups;
    } catch {
      // Fallback
    }
    printIgnoredGroups(groups);
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

async function handleUnignore(options?: { backup?: string; key?: string }) {
  try {
    let groups: GroupSummary[] | undefined;
    try {
      const res = await loadDbAndGroups(options?.backup, options?.key);
      groups = res.groups;
    } catch {
      // Fallback
    }
    await unignoreGroupsInteractive(groups);
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

/**
 * Group Lookup Handler
 *
 * Answers, for every group whose name contains the query: am I still in it,
 * did I leave it, or is there no such group in my backup or scan history?
 * The backup being checked decides still-in versus left when it can be read:
 * your own primary backup by default, or a one-off collection passed with
 * -k or --label, in which case the verdicts describe that backup's owner
 * and your own history is reported separately. When no backup can be read,
 * past scans (including every one-off collection), rooms, and ignored
 * groups still answer from saved history, and the output says the current
 * backup was not checked.
 */
async function handleGroupLookup(
  queryParts?: string[],
  options?: { backup?: string; key?: string; label?: string; limit?: string },
) {
  try {
    // Every positional argument is part of the group name, so it can be
    // typed unquoted. Matching is case-insensitive downstream.
    let query = joinNameParts(queryParts);

    if (!query) {
      if (!process.stdout.isTTY) {
        console.error(
          pc.red(
            `\n❌ Error: Please provide a group name or part of one, for example: wape lookup Alpha Tech\n`,
          ),
        );
        process.exit(1);
      }
      query = joinNameParts(
        await input({
          message: "Group name (or part of it):",
          validate: (val) =>
            val.trim() ? true : "Group name cannot be empty.",
        }),
      );
    }

    let currentGroups: GroupSummary[] | undefined;
    let exitedJidRowIds: Set<number> | undefined;
    let backupError: string | undefined;
    let checkedBackupLabel: string | undefined;

    const checkedBackupKind: CheckedBackupKind =
      options?.key || options?.label ? "adhoc" : "own";

    try {
      const dbPath = await ensureDecryptedDatabase({
        backupPath: options?.backup,
        backupKey: options?.key,
      });
      const db = getDatabase(dbPath);
      currentGroups = await fetchAllGroups(db, {
        includeZeroParticipants: true,
      });
      exitedJidRowIds = getExitedGroupJids(
        db,
        currentGroups.map((g) => g.jidRowId),
      );

      if (checkedBackupKind === "adhoc") {
        const identity = await detectWhatsAppOwnerIdentity(db);
        checkedBackupLabel =
          options?.label?.trim() ||
          findKnownLabelForIdentity(identity) ||
          (identity.phone
            ? formatPhoneNumber(identity.phone)
            : identity.lid
              ? `LID ${identity.lid}`
              : undefined);
      }
    } catch (error) {
      if (options?.backup || options?.key) throw error;
      backupError = error instanceof Error ? error.message : String(error);
    }

    const results = resolveGroupLookup({
      query,
      currentGroups,
      exitedJidRowIds,
      history: searchGroupHistory(query),
      rooms: getRooms(),
      ignoredGroups: getIgnoredGroups(),
      checkedBackupKind,
    });

    if (results.length === 0) {
      if (backupError) {
        console.log(
          pc.yellow(
            `\nNo group matching "${query}" found in saved wape history (past scans of your own and one-off backups, rooms, and ignored groups). The current backup could not be checked, so this does not rule out a group with that name in it.\n`,
          ),
        );
        console.log(
          pc.dim(
            `Backup error: ${backupError}. Based on saved history only.\n`,
          ),
        );
      } else {
        const noMatchScope =
          checkedBackupKind === "adhoc" && currentGroups !== undefined
            ? "the checked one-off backup or wape history"
            : "your current backup or wape history";
        console.log(
          pc.yellow(
            `\nNo group matching "${query}" found in ${noMatchScope}. There is no such group among the groups you are in, have left, or have scanned before.\n`,
          ),
        );
      }
      return;
    }

    const limitNum = options?.limit ? parseInt(options.limit, 10) : undefined;
    const shown =
      limitNum && limitNum > 0 ? results.slice(0, limitNum) : results;

    printGroupLookupResults({
      results: shown,
      query,
      totalMatches: results.length,
      backupError,
      checkedBackupKind:
        currentGroups !== undefined ? checkedBackupKind : undefined,
      checkedBackupLabel,
    });

    if (shown.length < results.length) {
      console.log(
        pc.dim(
          `Showing first ${shown.length} of ${results.length} matches. Use --limit <number> to see more.\n`,
        ),
      );
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

/**
 * Groups Handler & Command
 */
async function handleCommunities(options?: {
  backup?: string;
  key?: string;
  members?: boolean;
}) {
  try {
    const dbPath = await ensureDecryptedDatabase({
      backupPath: options?.backup,
      backupKey: options?.key,
    });
    const db = getDatabase(dbPath);
    const communities = await fetchCommunities(db);
    const exitedCommunities = getExitedGroupJids(
      db,
      communities.map((community) => community.jidRowId),
    );
    const activeCommunities = communities.filter(
      (community) => !exitedCommunities.has(community.jidRowId),
    );

    if (activeCommunities.length === 0) {
      console.log(pc.yellow("\nNo communities found in the backup.\n"));
      return;
    }

    const groupsByCommunity = new Map<string, GroupSummary[]>();
    if (options?.members) {
      const groups = await fetchAllGroups(db);
      const exited = getExitedGroupJids(
        db,
        groups.map((group) => group.jidRowId),
      );
      for (const group of groups) {
        if (!group.communityName || !group.isSubgroup) continue;
        if (exited.has(group.jidRowId)) continue;
        const list = groupsByCommunity.get(group.communityName) ?? [];
        list.push(group);
        groupsByCommunity.set(group.communityName, list);
      }
      for (const list of groupsByCommunity.values()) {
        list.sort(
          (a, b) =>
            b.participantCount - a.participantCount ||
            a.subject.localeCompare(b.subject),
        );
      }
    }

    console.log(
      pc.cyan(
        `\n🏘️  Communities you are part of (${activeCommunities.length} total):\n`,
      ),
    );

    const maxCountWidth = Math.max(
      ...activeCommunities.map(
        (community) => community.memberCount.toLocaleString().length,
      ),
      1,
    );

    activeCommunities.forEach((community, index) => {
      const num = pc.dim(`${(index + 1).toString().padStart(2, " ")}.`);
      const count = pc.yellow(
        community.memberCount.toLocaleString().padStart(maxCountWidth, " "),
      );
      console.log(
        `  ${num} ${count} ${pc.dim("members")}  ${pc.bold(community.subject)}`,
      );

      if (options?.members) {
        const memberGroups = groupsByCommunity.get(community.subject) ?? [];
        if (memberGroups.length === 0) {
          console.log(
            pc.dim(
              "        - No member groups you are part of found in this backup",
            ),
          );
        } else {
          for (const group of memberGroups) {
            console.log(
              `        ${pc.dim("-")} ${pc.bold(group.subject)} ${pc.dim(
                `(${group.participantCount.toLocaleString()} members)`,
              )}`,
            );
          }
        }
        console.log();
      }
    });

    if (!options?.members) {
      console.log();
    }
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

async function handleGroups(
  queryInput?: string | string[],
  options?: {
    backup?: string;
    key?: string;
    rank?: boolean;
    room?: string;
    limit?: string;
    history?: boolean;
  },
) {
  const query = joinNameParts(queryInput) || undefined;

  if (options?.history) {
    handleOneoffGroupSearch(query, {
      limit: options?.limit,
      rank: options?.rank,
    });
    return;
  }

  try {
    const { groups } = await loadDbAndGroups(options?.backup, options?.key);

    if (groups.length === 0) {
      console.log(pc.yellow("\nNo group chats found in the backup.\n"));
      return;
    }

    let displayGroups = groups;
    let roomId: string | undefined;

    if (options?.room) {
      const cleanRoomId = options.room.trim().toLowerCase();
      const room = getRoomById(cleanRoomId);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${options.room}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }
      roomId = room.id;
      const resolved = resolveRoomGroups(room, groups);
      const activeRowIds = new Set(resolved.activeJidRowIds);
      const activeJids = new Set(
        resolved.activeJidStrings.map((j) => j.toLowerCase()),
      );
      displayGroups = groups.filter(
        (g) =>
          activeRowIds.has(g.jidRowId) ||
          activeJids.has(g.jidString.toLowerCase()),
      );
    }

    if (query && query.trim()) {
      const normalizedQuery = normalizeGroupSearchText(query);
      displayGroups = displayGroups.filter((g) =>
        matchesGroupSearchTokens([g.subject, g.communityName], normalizedQuery),
      );
      if (displayGroups.length === 0) {
        console.log(
          pc.yellow(
            `\nNo active groups found matching '${query}' in backup. Searching one-off historical groups...\n`,
          ),
        );
        handleOneoffGroupSearch(query, {
          limit: options?.limit,
          rank: options?.rank,
        });
        return;
      }
    }

    const limitNum = options?.limit ? parseInt(options.limit, 10) : undefined;
    if (limitNum && limitNum > 0 && displayGroups.length > limitNum) {
      displayGroups = displayGroups.slice(0, limitNum);
    }

    printGroups(displayGroups, { rank: options?.rank, roomId });
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

const groupsCmd = program
  .command("groups")
  .alias("group")
  .description("List, rank, or ignore WhatsApp group chats");

groupsCmd
  .command("list [query...]", { isDefault: true })
  .description(
    "List active WhatsApp groups with optional member count ranking or provenance search",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option("--rank", "Sort and rank groups from highest to lowest member count")
  .option("--room <id>", "Filter groups to only those in the specified room")
  .option("-l, --limit <number>", "Limit number of search results returned")
  .option("--history", "Search historical groups scanned from one-off backups")
  .action(handleGroups);

groupsCmd
  .command("communities")
  .description(
    "List communities you are part of with the member count from each community's announcement group record",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "-m, --members",
    "Show the community groups you are a part of under each community, with their member counts",
    false,
  )
  .action(handleCommunities);

groupsCmd
  .command("lookup [query...]")
  .alias("search")
  .description(
    "Look up groups by name or part of a name (case-insensitive, quotes not needed): still in, left, or no such group, with member counts",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "--label <name>",
    "Label for a one-off backup being checked, so still-in and left describe that backup's owner",
  )
  .option("-l, --limit <number>", "Limit number of matching results returned")
  .action(handleGroupLookup);

groupsCmd
  .command("ignore")
  .description("Interactively mark WhatsApp groups as ignored")
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleIgnore);

groupsCmd
  .command("unignore")
  .description("Interactively restore previously ignored groups")
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleUnignore);

groupsCmd
  .command("ignored")
  .description("List all WhatsApp groups currently marked as ignored")
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleIgnored);

program
  .command("lookup [query...]")
  .description(
    "Look up groups by name or part of a name (case-insensitive, quotes not needed): still in, left, or no such group, with member counts (alias for 'wape groups lookup')",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .option(
    "--label <name>",
    "Label for a one-off backup being checked, so still-in and left describe that backup's owner",
  )
  .option("-l, --limit <number>", "Limit number of matching results returned")
  .action(handleGroupLookup);

/**
 * Lists Handler & Command
 */
function handleListsOverview() {
  const knownLists = getAllKnownLists();
  console.log(pc.cyan(`\n📁 wape Contact Lists\n`));
  console.log("=".repeat(50));
  knownLists.forEach((l) => {
    console.log(
      `  ${pc.bold(l.name.padEnd(25))} ${pc.yellow(l.count.toLocaleString().padStart(8))} contacts`,
    );
  });
  console.log("=".repeat(50) + "\n");
}

async function handleReset(
  targets?: string[],
  options?: { room?: boolean; list?: boolean },
) {
  const inputs = targets ? [...targets] : [];

  if (inputs.length === 0) {
    if (!process.stdout.isTTY) {
      console.error(
        pc.red(
          "\n❌ Error: Please specify at least one list or room name to reset.\n",
        ),
      );
      process.exit(1);
    }

    const allLists = getAllKnownLists();
    const allRooms = getRooms();

    type TargetChoice = {
      type: "list" | "room";
      name: string;
      label: string;
    };
    const choices: { name: string; value: TargetChoice }[] = [];

    allLists.forEach((l) => {
      choices.push({
        name: `📋 List: ${l.name} (${l.count.toLocaleString()} contacts)`,
        value: {
          type: "list",
          name: l.isGlobal ? l.name.replace(/ \(Global\)$/, "") : l.name,
          label: l.name,
        },
      });
    });

    allRooms.forEach((r) => {
      const count = (r.groupIds ?? r.groupJidRowIds ?? []).length;
      choices.push({
        name: `🏠 Room: ${r.id} (${count} groups, list: ${r.targetList ?? r.id})`,
        value: { type: "room", name: r.id, label: r.id },
      });
    });

    if (choices.length === 0) {
      console.log(pc.yellow("\nNo lists or rooms found to reset.\n"));
      return;
    }

    const selected = await select<TargetChoice>({
      message: "Select what to reset:",
      choices,
    });

    const isRoom = selected.type === "room";
    const name = selected.name;

    const confirmAnswer = await input({
      message: `Are you sure you want to completely empty ${isRoom ? `room '${name}' (groups + contacts)` : `list '${name}'`}? (yes/no):`,
      validate: (val) => {
        const v = val.trim().toLowerCase();
        if (v === "yes" || v === "y" || v === "no" || v === "n") return true;
        return "Please enter 'yes' (or 'y') to proceed, or 'no' (or 'n') to cancel.";
      },
    });

    if (!["yes", "y"].includes(confirmAnswer.trim().toLowerCase())) {
      console.log(pc.yellow("Reset cancelled."));
      return;
    }

    if (isRoom) {
      const room = getRoomById(name);
      const listName = room?.targetList
        ? normalizeListName(room.targetList)
        : name;
      const groupRes = clearRoomGroups(name);
      const listRes = clearListContacts(listName);
      console.log(
        pc.green(
          `\n🧹 Reset room '${name}': cleared ${groupRes.clearedGroupsCount} groups and ${listRes.clearedCount.toLocaleString()} contacts from '${listName}'.\n`,
        ),
      );
    } else {
      const listRes = clearListContacts(name);
      console.log(
        pc.green(
          `\n🧹 Reset list '${name}': cleared ${listRes.clearedCount.toLocaleString()} contacts.\n`,
        ),
      );
    }
    return;
  }

  for (const raw of inputs) {
    const clean = raw.trim().toLowerCase();
    const isExplicitRoom = options?.room;
    const isExplicitList = options?.list;

    if (isExplicitRoom) {
      const room = getRoomById(clean);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${clean}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        continue;
      }
      const listName = room.targetList
        ? normalizeListName(room.targetList)
        : room.id;
      const groupRes = clearRoomGroups(room.id);
      const listRes = clearListContacts(listName);
      console.log(
        pc.green(
          `\n🧹 Reset room '${room.id}': cleared ${groupRes.clearedGroupsCount} groups and ${listRes.clearedCount.toLocaleString()} contacts from '${listName}'.`,
        ),
      );
      continue;
    }

    if (isExplicitList) {
      const listRes = clearListContacts(clean);
      if (listRes.success) {
        console.log(
          pc.green(
            `\n🧹 Reset list '${clean}': cleared ${listRes.clearedCount.toLocaleString()} contacts.`,
          ),
        );
      } else {
        console.error(
          pc.red(
            `\n❌ Error: List '${clean}' not found. Use 'wape lists' to see existing lists.\n`,
          ),
        );
      }
      continue;
    }

    const room = getRoomById(clean);
    if (room) {
      const listName = room.targetList
        ? normalizeListName(room.targetList)
        : room.id;
      const groupRes = clearRoomGroups(room.id);
      const listRes = clearListContacts(listName);
      console.log(
        pc.green(
          `\n🧹 Reset room '${room.id}': cleared ${groupRes.clearedGroupsCount} groups and ${listRes.clearedCount.toLocaleString()} contacts from '${listName}'.`,
        ),
      );
      continue;
    }

    const listRes = clearListContacts(clean);
    if (listRes.success) {
      console.log(
        pc.green(
          `\n🧹 Reset list '${clean}': cleared ${listRes.clearedCount.toLocaleString()} contacts.`,
        ),
      );
    } else {
      console.error(
        pc.red(
          `\n❌ Error: No room or list found matching '${clean}'. Use 'wape rooms list' or 'wape lists'.\n`,
        ),
      );
    }
  }
  console.log("");
}

function handleMove(from: string, to: string) {
  try {
    const source = resolveTargetToList(from);
    const target = resolveTargetToList(to);
    const result = moveContactsBetweenLists(source.filePath, target.filePath);
    if (!result.success) {
      console.error(pc.red(`\n❌ Error: ${result.error}\n`));
      process.exit(1);
    }
    console.log(
      pc.green(
        `\n✅ Moved ${result.movedCount.toLocaleString()} contact(s) from ${pc.bold(source.label)} to ${pc.bold(target.label)} (${result.targetTotalCount.toLocaleString()} total in target).\n`,
      ),
    );
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

const listsCmd = program
  .command("lists")
  .alias("list")
  .description(
    "Manage contact lists, inspect stats, print, import, or clear contacts",
  );

listsCmd
  .command("overview", { isDefault: true })
  .description("List all contact lists and their current contact counts")
  .action(handleListsOverview);

listsCmd
  .command("print <target>")
  .description(
    "Print all phone numbers in a specific room or list, strictly one per line",
  )
  .action(handlePrint);

listsCmd
  .command("import <target> <files...>")
  .alias("patch")
  .description(
    "Import contacts from external text or vCard (.vcf) files into a list or room",
  )
  .action((target: string, files: string[]) => handlePatch([target, ...files]));

listsCmd
  .command("remove <target> <files...>")
  .alias("unpatch")
  .description(
    "Remove contacts present in external text or vCard (.vcf) files from a list or room",
  )
  .action((target: string, files: string[]) =>
    handleUnpatch([target, ...files]),
  );

listsCmd
  .command("clear <target>")
  .alias("reset")
  .description("Empty contacts from a specific list")
  .action((target: string) => handleReset([target], { list: true }));

listsCmd
  .command("move <from> <to>")
  .description(
    "Move all contacts from one list or room to another, emptying the source",
  )
  .action(handleMove);

listsCmd
  .command("stats [targets...]")
  .description(
    "Compute contact count, overlap, and union statistics across lists and rooms",
  )
  .action(handleStats);

/**
 * Chats Command Group
 */
const chatsCmd = program
  .command("chats")
  .alias("chat")
  .description("Export formatted WhatsApp chat transcripts or search messages");

chatsCmd
  .command("export [target]")
  .description(
    "Export formatted WhatsApp chat transcript for a contact phone number, group, or username",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("--room <id>", "Filter groups to only those in the specified room")
  .option(
    "--group-search <query>",
    "Filter groups matching the search query by name",
  )
  .option(
    "--fuzzy",
    "Enable fuzzy/partial matching on target name or phone number",
  )
  .option(
    "--target <target>",
    "Chat target to include in a transcript export (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .option(
    "--label <label>",
    "Label for the matching --target in transcript mode (repeatable)",
    collectRepeatable,
    [] as string[],
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleChatExport);

chatsCmd
  .command("links")
  .description("Alias for 'wape links history'")
  .option(
    "--since <duration>",
    "Filter links saved since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter links saved starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter links saved up to date (YYYY-MM-DD)")
  .option("--last-month", "Filter links saved during last month")
  .option(
    "--last <number>",
    "Limit to the last N most recently saved links (e.g. --last 20, --last 40)",
  )
  .option(
    "--room <id>",
    "Filter links to only those from groups in the specified room",
  )
  .option(
    "-g, --group <query>",
    "Filter links to only those from groups matching <query> (case-insensitive)",
  )
  .option("-c, --copy", "Copy the matching links to the clipboard")
  .action(handleSavedLinks);

chatsCmd
  .command("search <query>")
  .description(
    "Search for messages across WhatsApp groups and chats (e.g. finding group invite links or keywords)",
  )
  .option(
    "--since <duration>",
    "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
  )
  .option(
    "--from <dates...>",
    "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
  )
  .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
  .option(
    "--last-month",
    "Filter messages to only those sent during last month",
  )
  .option("-l, --limit <number>", "Limit the number of search results returned")
  .option(
    "-c, --count",
    "Print the total count of matching messages rather than printing the results",
  )
  .option(
    "-b, --backup <path>",
    "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
  )
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleChatSearch);

chatsCmd.action(() => {
  chatsCmd.outputHelp();
});

/**
 * Contact Source / Provenance Command
 */
const sourceCmd = program
  .command("source [numbers...]")
  .description(
    "Display all groups, communities, backup sources, and lists one or more contacts have been identified in",
  )
  .option(
    "-g, --group <query>",
    "Filter to contacts whose identified groups include a case-insensitive match for <query>",
  )
  .option("-r, --room <roomId>", "Only print groups from the specified room ID")
  .option(
    "--adhoc",
    "Read contacts from the last ad-hoc scan saved by 'wape scan --adhoc --stdout'",
  )
  .option("-c, --copy", "Copy the matched contacts to the clipboard")
  .option(
    "-i, --interactive",
    "Browse contact sources interactively with arrow keys instead of printing them all",
  )
  .action(
    async (
      numbers?: string[],
      options?: {
        group?: string;
        room?: string;
        copy?: boolean;
        adhoc?: boolean;
        interactive?: boolean;
      },
    ) => {
      let inputs = numbers ? [...numbers] : [];
      let fromStdin = false;

      if (options?.adhoc && inputs.length === 0) {
        const adhocFile = getLastAdhocScanFile();
        if (!existsSync(adhocFile)) {
          console.error(
            pc.red(
              `\n❌ Error: No saved ad-hoc scan found at ${adhocFile}. Run 'wape scan --adhoc --stdout' first.\n`,
            ),
          );
          process.exit(1);
        }
        const adhocData = readFileSync(adhocFile, "utf-8");
        try {
          unlinkSync(adhocFile);
        } catch {
          // Best effort: temp pickup file may already be gone.
        }
        inputs = extractNigerianPhoneNumbersFromText(adhocData);
        fromStdin = true;
      }

      if (inputs.length === 0 && !process.stdin.isTTY) {
        try {
          const stdinData = readFileSync(0, "utf-8");
          inputs = extractNigerianPhoneNumbersFromText(stdinData);
          fromStdin = true;
        } catch {
          // Fall back gracefully if reading stdin fails
        }
      }

      if (inputs.length === 0) {
        if (fromStdin) {
          console.log(
            pc.yellow("\nNo valid Nigerian phone numbers found in stdin.\n"),
          );
        } else {
          console.log(sourceCmd.helpInformation());
        }
        return;
      }

      const validEntries: { raw: string; normalized: string }[] = [];
      for (const num of inputs) {
        const clean = num.trim();
        if (!clean) continue;
        const normalized = normalizeNigerianPhoneNumber(clean);
        if (!normalized) {
          console.error(
            pc.red(`\n❌ Error: Invalid Nigerian phone number: '${num}'\n`),
          );
          process.exit(1);
        }
        validEntries.push({ raw: num, normalized });
      }

      if (validEntries.length === 0) {
        console.log(sourceCmd.helpInformation());
        return;
      }

      const groupQuery = options?.group?.trim().toLowerCase() ?? "";
      const roomFilter = options?.room?.trim().toLowerCase() ?? "";
      const matchedContacts: string[] = [];
      const browsableContacts: string[] = [];
      const useInteractive =
        Boolean(options?.interactive) && interactiveInputAvailable();

      for (let i = 0; i < validEntries.length; i++) {
        const entry = validEntries[i]!;
        const normalized = entry.normalized;
        const provenance = getContactProvenance(normalized);

        if (!provenance) {
          if (!groupQuery && !roomFilter) {
            if (useInteractive) {
              browsableContacts.push(normalized);
            } else {
              console.log(
                pc.yellow(
                  `\nNo provenance records found for contact: ${formatPhoneNumber(normalized)} (${normalized})\n`,
                ),
              );
            }
          }
          continue;
        }

        const candidateGroups = roomFilter
          ? provenance.groups.filter((g) =>
              g.rooms?.some((r) => r.toLowerCase() === roomFilter),
            )
          : provenance.groups;

        if (roomFilter && candidateGroups.length === 0) {
          continue;
        }

        if (groupQuery) {
          const hasMatchingGroup = candidateGroups.some((g) =>
            g.subject.toLowerCase().includes(groupQuery),
          );
          if (!hasMatchingGroup) {
            continue;
          }
        }

        matchedContacts.push(normalized);
        if (useInteractive) {
          browsableContacts.push(normalized);
        } else {
          printContactSourceReport(
            provenance,
            normalized,
            roomFilter ? { roomId: roomFilter } : undefined,
          );
        }
      }

      if ((groupQuery || roomFilter) && matchedContacts.length === 0) {
        const filters: string[] = [];
        if (roomFilter) filters.push(`room '${options?.room?.trim()}'`);
        if (groupQuery)
          filters.push(`group matching '${options?.group?.trim()}'`);
        console.log(
          pc.yellow(`\nNo contacts found with ${filters.join(" and ")}.\n`),
        );
      }

      if (useInteractive) {
        await browseContactSourcesInteractively(browsableContacts, {
          message: "Browse contact sources",
          roomId: roomFilter || undefined,
        });
      }

      if (options?.copy && matchedContacts.length > 0) {
        const clipboardText = matchedContacts
          .map((p) => formatPhoneNumber(p))
          .join("\n");
        const copied = await copyToClipboard(clipboardText);
        if (copied) {
          console.log(
            pc.green(
              `\n📋 Copied ${matchedContacts.length} contact(s) to clipboard.\n`,
            ),
          );
        } else {
          console.log(
            pc.yellow("\n⚠️  Could not copy contacts to clipboard.\n"),
          );
        }
      }
    },
  );

/**
 * Monitored Contacts
 */
function handleMonitorAdd(numbers: string[]): void {
  const result = addMonitoredContacts(numbers);
  for (const raw of result.invalid) {
    console.error(pc.red(`\n❌ Invalid Nigerian phone number: '${raw}'`));
  }
  for (const phone of result.added) {
    const known = result.baselineCounts.get(phone) ?? 0;
    console.log(
      pc.green(
        `\n📌 Now monitoring ${pc.bold(formatPhoneNumber(phone))} (${known.toLocaleString()} known group${known === 1 ? "" : "s"} baselined).`,
      ),
    );
  }
  for (const phone of result.alreadyMonitored) {
    const known = result.baselineCounts.get(phone) ?? 0;
    console.log(
      pc.dim(
        `\n📌 Already monitoring ${formatPhoneNumber(phone)} (${known.toLocaleString()} known group${known === 1 ? "" : "s"}).`,
      ),
    );
  }
  if (result.added.length === 0 && result.alreadyMonitored.length === 0) {
    process.exit(1);
  }
}

function handleMonitorRemove(numbers: string[]): void {
  const result = removeMonitoredContacts(numbers);
  for (const raw of result.invalid) {
    console.error(pc.red(`\n❌ Invalid Nigerian phone number: '${raw}'`));
  }
  for (const phone of result.removed) {
    console.log(
      pc.green(`\n📌 Stopped monitoring ${pc.bold(formatPhoneNumber(phone))}.`),
    );
  }
  for (const phone of result.notMonitored) {
    console.log(
      pc.dim(`\n📌 ${formatPhoneNumber(phone)} was not being monitored.`),
    );
  }
  if (result.removed.length === 0 && result.notMonitored.length === 0) {
    process.exit(1);
  }
}

function handleMonitorList(): void {
  const monitors = getMonitoredContacts();
  if (monitors.length === 0) {
    console.log(pc.yellow("\n📌 No monitored contacts yet."));
    console.log(pc.dim("   Add one with: wape monitor add 08012345678\n"));
    return;
  }

  console.log(pc.cyan(`\n📌 MONITORED CONTACTS (${monitors.length})\n`));
  console.log(
    pc.bold(`${"Phone".padEnd(16)} ${"Known Groups".padEnd(14)} Last Seen`),
  );
  console.log("-".repeat(64));
  for (const monitor of monitors) {
    const phone = formatPhoneNumber(monitor.phone);
    const lastSeen = monitor.lastSeenAt
      ? new Date(monitor.lastSeenAt).toLocaleString()
      : pc.dim("never");
    console.log(
      `${pc.bold(phone.padEnd(16))} ${String(monitor.knownGroupCount.toLocaleString()).padEnd(14)} ${lastSeen}`,
    );
  }
  console.log(
    pc.dim(
      "\nScans report a monitored contact once when they appear in a group wape has not seen them in before.\n",
    ),
  );
}

const monitorCmd = program
  .command("monitor")
  .description(
    "Watch contacts and get alerted when a scan finds them in a new group",
  );

monitorCmd
  .command("add <numbers...>")
  .description("Start monitoring one or more contacts by phone number")
  .action((numbers: string[]) => handleMonitorAdd(numbers));

monitorCmd
  .command("remove <numbers...>")
  .description("Stop monitoring one or more contacts")
  .action((numbers: string[]) => handleMonitorRemove(numbers));

monitorCmd
  .command("list", { isDefault: true })
  .description("Show monitored contacts and the groups known for each")
  .action(() => handleMonitorList());

monitorCmd.action(() => {
  monitorCmd.outputHelp();
});

/**
 * Backward-Compatibility Root Command Aliases (Hidden from help)
 */
program
  .command("ignore [action]", { hidden: true })
  .description("Legacy alias for 'wape groups ignore'")
  .option("-b, --backup <path>", "Path to WhatsApp backup file")
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleIgnore);

program
  .command("ignored", { hidden: true })
  .description("Legacy alias for 'wape groups ignored'")
  .option("-b, --backup <path>", "Path to WhatsApp backup file")
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleIgnored);

program
  .command("unignore", { hidden: true })
  .description("Legacy alias for 'wape groups unignore'")
  .option("-b, --backup <path>", "Path to WhatsApp backup file")
  .option("-k, --key <key>", "Decryption key for encrypted backups")
  .action(handleUnignore);

program
  .command("patch [args...]", { hidden: true })
  .description("Legacy alias for 'wape lists import'")
  .option("--main", "Patch into global main list")
  .option("--lock", "Patch into global lock list")
  .action(handlePatch);

program
  .command("unpatch [args...]", { hidden: true })
  .description("Legacy alias for 'wape lists remove'")
  .option("--main", "Unpatch from global main list")
  .option("--lock", "Unpatch from global lock list")
  .action(handleUnpatch);

program
  .command("reset [targets...]", { hidden: true })
  .description("Legacy alias for 'wape lists clear'")
  .option("--room", "Target a room instead of a list")
  .option("--list", "Target a list instead of a room")
  .action(handleReset);

function printSyncReceivedCounts(
  received: SyncReceivedCounts,
  title: string,
): void {
  const rows: [keyof SyncReceivedCounts, string][] = [
    ["contacts", "Contacts"],
    ["listContacts", "List memberships"],
    ["lists", "Lists"],
    ["sources", "Sources"],
    ["groups", "Groups"],
    ["contactGroupSources", "Group contact links"],
    ["monitoredContacts", "Monitored contacts"],
    ["monitorSightings", "Monitor sightings"],
    ["rooms", "Rooms"],
    ["roomGroups", "Room groups"],
    ["savedLinks", "Saved links"],
    ["ignoredGroups", "Ignored groups"],
    ["roomRankIgnores", "Room rank ignores"],
    ["notedComparisons", "Noted comparisons"],
    ["notedComparisonContacts", "Comparison contacts"],
    ["configFields", "Config fields"],
  ];

  console.log(pc.bold(title));
  let printed = false;
  for (const [key, label] of rows) {
    const count = received[key];
    if (count > 0) {
      console.log(`  ${label}: ${pc.green("+" + count.toLocaleString())}`);
      printed = true;
    }
  }
  if (!printed) {
    console.log(`  ${pc.dim("No new records")}`);
  }
}

program
  .command("sync <sync-id>")
  .description(
    "Sync this device's wape database and config with another device on the same network",
  )
  .option(
    "--timeout <seconds>",
    "Seconds to wait for a matching device (default: 60)",
    "60",
  )
  .action(async (syncId: string, opts?: { timeout?: string }) => {
    try {
      const timeoutSeconds = opts?.timeout ? Number(opts.timeout) : 60;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
        console.error(
          pc.red("\n❌ Error: --timeout must be a positive number.\n"),
        );
        process.exit(1);
      }
      if (!syncId.trim()) {
        console.error(pc.red("\n❌ Error: sync ID cannot be empty.\n"));
        process.exit(1);
      }

      const { runWapeSync } = await import("../services/sync");
      const result = await runWapeSync({
        syncId,
        timeoutMs: Math.floor(timeoutSeconds * 1000),
        onStatus: (message) => console.log(pc.dim(message)),
      });

      const peerName = result.peer.hostname ?? result.peer.address;
      console.log(pc.cyan("\n" + "=".repeat(68)));
      console.log(
        pc.bold(
          pc.green(
            `                 SYNC COMPLETE (${result.role === "initiator" ? "initiator" : "responder"})`,
          ),
        ),
      );
      console.log("=".repeat(68));
      console.log(
        `${pc.bold("Sync ID:")}              ${pc.cyan(syncId.trim())}`,
      );
      console.log(`${pc.bold("Peer:")}                  ${peerName}`);
      console.log(
        `${pc.bold("Duration:")}              ${pc.dim((result.durationMs / 1000).toFixed(1) + "s")}`,
      );
      console.log("");
      printSyncReceivedCounts(result.received, "Received on this device:");
      if (result.peerTotalReceived !== undefined) {
        console.log("");
        console.log(
          pc.dim(
            `Peer reports receiving ${result.peerTotalReceived.toLocaleString()} record(s).`,
          ),
        );
      }
      console.log("\n" + "=".repeat(68) + "\n");
    } catch (error) {
      console.error(
        pc.red(
          `\n❌ Sync failed: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
      );
      process.exit(1);
    }
  });

/**
 * Configuration Command
 */
const configCmd = program
  .command("config")
  .description(`View or update ${getWapeConfigFile()} settings`);

configCmd
  .command("get [setting]")
  .description(`View current ${getWapeConfigFile()} configuration`)
  .action((setting?: string) => {
    const cfg = getAppConfig();
    if (setting) {
      const cleanKey = setting.trim().toLowerCase();
      if (cleanKey === "key") {
        console.log(cfg.key ?? "(not set)");
      } else if (cleanKey === "backup" || cleanKey === "backuppath") {
        console.log(cfg.backupPath ?? "(not set)");
      } else if (
        cleanKey === "default-compare" ||
        cleanKey === "defaultcomparerooms"
      ) {
        console.log(cfg.defaultCompareRooms?.join(", ") ?? "(not set)");
      } else {
        console.log(pc.yellow(`Unknown setting '${setting}'.`));
      }
      return;
    }
    console.log(pc.cyan(`\n⚙️  wape Configuration (${getWapeConfigFile()})\n`));
    console.log("=".repeat(65));
    console.log(
      `${pc.bold("Key:")}                   ${cfg.key ? pc.yellow(cfg.key.slice(0, 12) + "..." + cfg.key.slice(-6)) : pc.dim("(not set)")}`,
    );
    console.log(
      `${pc.bold("Backup Path:")}           ${cfg.backupPath ? pc.green(cfg.backupPath) : pc.dim("(auto-discovery)")}`,
    );
    console.log(
      `${pc.bold("Default Compare Rooms:")} ${cfg.defaultCompareRooms && cfg.defaultCompareRooms.length > 0 ? pc.cyan(cfg.defaultCompareRooms.join(", ")) : pc.dim("(not set)")}`,
    );
    console.log("=".repeat(65) + "\n");
  });

configCmd
  .command("set")
  .description("Set configuration values")
  .option("-k, --key <key>", "Decryption key (64 hex characters or base64)")
  .option("-b, --backup <path>", "Path to WhatsApp backup file")
  .option(
    "-d, --default-compare <rooms...>",
    "Default rooms to use for compare and bundle operations (e.g. -d room1 room2)",
  )
  .option(
    "--clear-default-compare",
    "Clear configured default rooms for compare and bundle operations",
  )
  .action(
    (opts: {
      key?: string;
      backup?: string;
      defaultCompare?: string[];
      clearDefaultCompare?: boolean;
    }) => {
      if (
        !opts.key &&
        !opts.backup &&
        !opts.defaultCompare &&
        !opts.clearDefaultCompare
      ) {
        console.log(
          pc.yellow(
            "Please provide --key <key>, --backup <path>, --default-compare <rooms...>, or --clear-default-compare to update config.",
          ),
        );
        return;
      }
      const update: AppConfig & { clearDefaultCompare?: boolean } = {};
      if (opts.key) update.key = opts.key.trim();
      if (opts.backup) update.backupPath = opts.backup.trim();
      if (opts.clearDefaultCompare) {
        update.clearDefaultCompare = true;
      }
      if (opts.defaultCompare) {
        if (opts.defaultCompare.length < 2) {
          console.error(
            pc.red(
              "\n❌ Error: Please provide at least two rooms for default-compare (e.g. --default-compare room1 room2)\n",
            ),
          );
          process.exit(1);
        }
        update.defaultCompareRooms = [
          opts.defaultCompare[0]!.trim().toLowerCase(),
          opts.defaultCompare[1]!.trim().toLowerCase(),
        ];
      }
      saveAppConfig(update);
      console.log(
        pc.green(`\n✅ Configuration updated in ${getWapeConfigFile()}\n`),
      );
    },
  );

configCmd.action(() => {
  configCmd.outputHelp();
});

program
  .command("find <room> <query...>")
  .description(
    "Case-insensitive search for groups matching <query> in both one-off scans and <room>",
  )
  .action((roomId: string, queryParts: string[]) => {
    const query = joinNameParts(queryParts);
    const room = getRoomById(roomId);
    if (!room) {
      console.error(
        pc.red(
          `\n❌ Error: Room '${roomId}' not found. Use 'wape rooms list' to see all rooms.\n`,
        ),
      );
      process.exit(1);
    }

    const normalizedQuery = normalizeGroupSearchText(query);
    const oneoffMatches = searchOneoffGroups(query);
    const roomMatches = resolveRoomGroups(room, undefined).resolvedItems.filter(
      (item) => matchesGroupSearchTokens([item.subject], normalizedQuery),
    );

    if (oneoffMatches.length === 0 && roomMatches.length === 0) {
      console.log(
        pc.yellow(
          `\nNo groups matching '${query}' found in one-off scans or room '${room.id}'.\n`,
        ),
      );
      return;
    }

    if (oneoffMatches.length > 0) {
      handleOneoffGroupSearch(query);
    }

    if (roomMatches.length > 0) {
      console.log(pc.cyan("\n" + "=".repeat(75)));
      console.log(
        pc.bold(
          pc.cyan(
            `🏠 ROOM '${room.id.toUpperCase()}' MATCHES: "${query}" (${roomMatches.length} group${roomMatches.length === 1 ? "" : "s"})`,
          ),
        ),
      );
      console.log("=".repeat(75));
      roomMatches.forEach((item, idx) => {
        const num = pc.dim((idx + 1).toString().padStart(2, " ") + ".");
        console.log(
          `  ${num} ${formatGroupLabel(item)} ${pc.dim(`(ID: ${item.id})`)}`,
        );
      });
      console.log("=".repeat(75) + "\n");
    }
  });

if (process.argv.length <= 2) {
  program.outputHelp();
  process.exit(0);
} else {
  program
    .parseAsync(process.argv)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
