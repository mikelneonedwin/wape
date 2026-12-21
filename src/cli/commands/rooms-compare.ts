import type { Command } from "commander";
import pc from "picocolors";
import {
  getAppConfig,
  getRoomById,
  getRooms,
  normalizeListName,
  type Room,
} from "../../services/wape-store";
import { executeBundle, executeCompare } from "./compare";

export function registerRoomCompareAndBundle(roomCmd: Command): void {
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
            if (
              cfg.defaultCompareRooms &&
              cfg.defaultCompareRooms.length >= 2
            ) {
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
      async (
        roomIds?: string[],
        options?: { backup?: string; key?: string },
      ) => {
        try {
          const allRooms = getRooms();
          let targetRooms: Room[] = [];

          if (!roomIds || roomIds.length === 0) {
            const cfg = getAppConfig();
            if (
              cfg.defaultCompareRooms &&
              cfg.defaultCompareRooms.length >= 2
            ) {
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
}
