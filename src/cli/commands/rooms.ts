import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import {
  rankRoomGroups,
  resolveCommunityRankGroups,
  resolveRoomGroups,
} from "../../services/extractor";
import {
  mergeContactsIntoFile,
  readContactsFromFile,
  unmergeContactsFromFile,
} from "../../services/file-manager";
import {
  addGroupsToRoomInteractive,
  createRoomInteractive,
  filterRoomRanks,
  formatAllRanksHiddenMessage,
  partitionRoomRanksByIgnores,
  printRoomDetail,
  printRoomGroups,
  printRoomRank,
  printRoomsTable,
  removeGroupsFromRoomInteractive,
  ROOM_RANK_SORT_FIELDS,
  type RoomRankScoreMode,
} from "../room-manager";
import { runRankPhoneLocator } from "../phone-locator";
import { resolveAdbDevice } from "../../services/phone-device";
import { manageRoomRankIgnores } from "../ignore-manager";
import { select } from "../prompt";
import {
  backfillGroupContributionsFromBackup,
  clearListContacts,
  clearRoomGroups,
  deleteRoom,
  getGroupNoveltyCounts,
  getRoomById,
  getRoomRankIgnores,
  getRooms,
  getSavedContactPhones,
  isGroupContributionsBackfilled,
  normalizeListName,
  renameRoomId,
  type GroupNoveltyCounts,
  type Room,
} from "../../services/wape-store";
import { loadDbAndGroups } from "../shared";
import { scanMultipleRooms, scanSingleRoom } from "../scan-flow";
import { registerRoomCompareAndBundle } from "./rooms-compare";

export function registerRooms(program: Command): void {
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
                const count = (item.groupIds ?? item.groupJidRowIds ?? [])
                  .length;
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
              : ROOM_RANK_SORT_FIELDS.find(
                  (field) => field === requestedSortBy,
                );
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
              .filter(
                (item) => !item.isMissing && item.resolvedJidRowId !== null,
              )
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
          console.log(
            pc.green(`\n🗑️ Room '${targetId}' deleted successfully.`),
          );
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
            pc.red(
              "\n❌ Error: Please specify at least one room ID to reset.\n",
            ),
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

        const mergeResult = mergeContactsIntoFile(
          targetListName,
          allNewContacts,
        );

        console.log(pc.green("\n" + "=".repeat(58)));
        console.log(
          pc.bold(pc.green(`        PATCH REPORT: Room '${room.id}'`)),
        );
        console.log("=".repeat(58));
        console.log(
          `${pc.bold("Target List:")}             ${pc.cyan(targetListName)}`,
        );
        console.log(
          `${pc.bold("Source File(s):")}          ${files.join(", ")}`,
        );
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
        console.log(
          `${pc.bold("Source File(s):")}          ${files.join(", ")}`,
        );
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
    .action(
      async (ids?: string[], opts?: { main?: boolean; lock?: boolean }) => {
        const allRooms = getRooms();
        if (allRooms.length === 0) {
          console.log(
            pc.yellow(
              "\nNo rooms configured. Use 'wape rooms new <id>' first.\n",
            ),
          );
          return;
        }

        const { db, groups } = await loadDbAndGroups();

        if (!ids || ids.length === 0) {
          console.log(
            pc.cyan(
              `\n🏠 Scanning all ${allRooms.length} configured room(s)...\n`,
            ),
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
      },
    );

  registerRoomCompareAndBundle(roomCmd);

  // Default `wape rooms` without subcommands shows help
  roomCmd.action(() => {
    roomCmd.outputHelp();
  });
}
