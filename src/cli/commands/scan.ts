import { getRoomGroupIds } from "../../services/store/room-group-keys";
import type { Command } from "commander";
import pc from "picocolors";
import { formatGroupLabel } from "../room-manager";
import { searchCheckbox, select } from "../prompt";
import {
  getIgnoredJidSet,
  getRoomById,
  getRooms,
  normalizeListName,
  type Room,
} from "../../services/wape-store";
import { loadDbAndGroups, resolveOneoffBackupLabel } from "../shared";
import { executeGroupExport, scanSingleRoom } from "../scan-flow";

export function registerScan(program: Command): void {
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
                  const count = getRoomGroupIds(r).length;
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
              : groups.filter(
                  (g) => !ignoredJids.has(g.jidString.toLowerCase()),
                );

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
            const selectedLabels = selectedGroups.map((g) =>
              formatGroupLabel(g),
            );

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
}
