import { getRoomGroupIds } from "../../services/store/room-group-keys";
import type { Command } from "commander";
import pc from "picocolors";
import { input, select } from "../prompt";
import {
  clearListContacts,
  clearRoomGroups,
  getAllKnownLists,
  getRoomById,
  getRooms,
  normalizeListName,
} from "../../services/wape-store";
import {
  handleMove,
  handlePatch,
  handlePrint,
  handleStats,
  handleUnpatch,
} from "./target-ops";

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

export async function handleReset(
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
      const count = getRoomGroupIds(r).length;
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

export function registerLists(program: Command): void {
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
    .action((target: string, files: string[]) =>
      handlePatch([target, ...files]),
    );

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
}
