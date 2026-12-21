import type { Command } from "commander";
import pc from "picocolors";
import { copyToClipboard } from "../../services/clipboard";
import {
  extractWhatsAppGroupLinks,
  extractWhatsAppGroupLinksWithSources,
} from "../../services/extractor";
import {
  getComparisonDiff,
  resolveTargetToList,
} from "../../services/file-manager";
import { formatPhoneNumber } from "../../services/phone";
import {
  formatExtractedLinkGroups,
  formatGroupLabel,
  joinLinesInChunks,
  printContactSourceReport,
} from "../room-manager";
import { searchCheckbox } from "../prompt";
import {
  getAppConfig,
  getContactProvenance,
  getRoomById,
  getRooms,
  getSavedLinks,
  getSavedLinksFile,
  normalizeListName,
  saveLinks,
  saveNotedComparison,
  type Room,
} from "../../services/wape-store";
import { handleChatExport, handleChatSearch } from "./chats";
import {
  collectRepeatable,
  executeGroupExport,
  handleOneoffGroupSearch,
  loadDb,
  loadDbAndGroups,
  resolveOneoffBackupLabel,
  scanSingleRoom,
  toSaveLinkSources,
} from "../shared";

export function registerOneoff(program: Command): void {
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
            const selectedLabels = selectedGroups.map((g) =>
              formatGroupLabel(g),
            );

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
            if (
              cfg.defaultCompareRooms &&
              cfg.defaultCompareRooms.length >= 2
            ) {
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
              parts.push(
                `${newContacts.length.toLocaleString()} new contact(s)`,
              );
            }
            if (newLinks.length > 0) {
              parts.push(
                `${newLinks.length.toLocaleString()} new group link(s)`,
              );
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
    .option(
      "-l, --limit <number>",
      "Limit the number of search results returned",
    )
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
    .option(
      "-l, --limit <number>",
      "Limit the number of search results returned",
    )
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
    .action(
      (query?: string[], options?: { limit?: string; rank?: boolean }) => {
        handleOneoffGroupSearch(query, options);
      },
    );

  oneoffGroupsCmd
    .command("search [query...]")
    .description(
      "Search for groups scanned from one-off backups by name or parent community",
    )
    .option(
      "-l, --limit <number>",
      "Limit the number of search results returned",
    )
    .option(
      "--rank",
      "Sort groups by member count descending instead of scan date",
    )
    .action(
      (query?: string[], options?: { limit?: string; rank?: boolean }) => {
        handleOneoffGroupSearch(query, options);
      },
    );

  oneoffCmd
    .command("groups-search [query...]", { hidden: true })
    .option(
      "-l, --limit <number>",
      "Limit the number of search results returned",
    )
    .option(
      "--rank",
      "Sort groups by member count descending instead of scan date",
    )
    .action(
      (query?: string[], options?: { limit?: string; rank?: boolean }) => {
        handleOneoffGroupSearch(query, options);
      },
    );
}
