import type { Command } from "commander";
import pc from "picocolors";
import { formatPhoneNumber } from "../../services/phone";
import {
  addMonitoredContactRooms,
  addMonitoredContacts,
  getMonitoredContacts,
  lookupMonitoredContactRooms,
  removeMonitoredContactRooms,
  removeMonitoredContacts,
  type ChangeMonitoredContactRoomsResult,
} from "../../services/monitor";
import { getRoomById } from "../../services/wape-store";

/**
 * Monitored Contacts
 */
function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function contactRoomsText(roomIds: string[]): string {
  if (roomIds.length === 0) return "any room";
  return roomIds
    .map((roomId) =>
      getRoomById(roomId) ? `room '${roomId}'` : `room '${roomId}' (missing)`,
    )
    .join(", ");
}

function roomColumn(roomIds: string[], width: number): string {
  const text = (roomIds.length > 0 ? roomIds.join(", ") : "-").padEnd(width);
  if (roomIds.length === 0) return pc.dim(text);
  return roomIds.every((roomId) => getRoomById(roomId))
    ? pc.cyan(text)
    : pc.yellow(text);
}

function resolveRoom(roomId: string) {
  const room = getRoomById(roomId);
  if (!room) {
    console.error(
      pc.red(
        `\n❌ Error: Room '${roomId}' not found. Use 'wape rooms list' to see all rooms.\n`,
      ),
    );
    process.exit(1);
  }
  return room;
}

function resolveRoomIds(roomIds: string[]): string[] {
  const resolved = new Set<string>();
  for (const roomId of roomIds) {
    resolved.add(resolveRoom(roomId).id);
  }
  return Array.from(resolved);
}

function printInvalidNumbers(invalid: string[]): void {
  for (const raw of invalid) {
    console.error(pc.red(`\n❌ Invalid Nigerian phone number: '${raw}'`));
  }
}

function printNotMonitored(phones: string[]): void {
  for (const phone of phones) {
    console.log(
      pc.dim(`\n📌 ${formatPhoneNumber(phone)} is not being monitored.`),
    );
  }
}

function printRoomChange(result: ChangeMonitoredContactRoomsResult): void {
  printInvalidNumbers(result.invalid);
  printNotMonitored(result.notMonitored);
  for (const phone of result.changed) {
    const roomIds = result.rooms.get(phone) ?? [];
    console.log(
      pc.green(
        `\n📌 ${pc.bold(formatPhoneNumber(phone))}: ${
          roomIds.length > 0
            ? `alerts now limited to ${contactRoomsText(roomIds)}`
            : "room filter cleared, alerts for any room"
        }.`,
      ),
    );
  }
  for (const phone of result.unchanged) {
    console.log(
      pc.dim(
        `\n📌 ${formatPhoneNumber(phone)}: already alerts for ${contactRoomsText(result.rooms.get(phone) ?? [])}.`,
      ),
    );
  }
  if (result.changed.length === 0 && result.unchanged.length === 0) {
    process.exit(1);
  }
}

function handleMonitorAdd(
  numbers: string[],
  options: { room?: string[] },
): void {
  const roomIds = resolveRoomIds(options.room ?? []);
  const result = addMonitoredContacts(
    numbers,
    roomIds.length > 0 ? { roomIds } : undefined,
  );
  printInvalidNumbers(result.invalid);
  for (const phone of result.added) {
    const known = result.baselineCounts.get(phone) ?? 0;
    console.log(
      pc.green(
        `\n📌 Now monitoring ${pc.bold(formatPhoneNumber(phone))} (${known.toLocaleString()} known group${known === 1 ? "" : "s"} baselined, alerts for ${contactRoomsText(result.contactRooms.get(phone) ?? [])}).`,
      ),
    );
  }
  for (const phone of result.alreadyMonitored) {
    const known = result.baselineCounts.get(phone) ?? 0;
    console.log(
      pc.dim(
        `\n📌 Already monitoring ${formatPhoneNumber(phone)} (${known.toLocaleString()} known group${known === 1 ? "" : "s"}, alerts for ${contactRoomsText(result.contactRooms.get(phone) ?? [])}).`,
      ),
    );
  }
  if (result.added.length === 0 && result.alreadyMonitored.length === 0) {
    process.exit(1);
  }
}

function handleMonitorRemove(numbers: string[]): void {
  const result = removeMonitoredContacts(numbers);
  printInvalidNumbers(result.invalid);
  for (const phone of result.removed) {
    console.log(
      pc.green(`\n📌 Stopped monitoring ${pc.bold(formatPhoneNumber(phone))}.`),
    );
  }
  printNotMonitored(result.notMonitored);
  if (result.removed.length === 0 && result.notMonitored.length === 0) {
    process.exit(1);
  }
}

function handleMonitorRoom(
  numbers: string[],
  options: { room?: string[]; remove?: string[]; clear?: boolean },
): void {
  const roomIds = options.room ?? [];
  const removeIds = options.remove ?? [];
  const modes =
    Number(roomIds.length > 0) +
    Number(removeIds.length > 0) +
    Number(Boolean(options.clear));
  if (modes > 1) {
    console.error(
      pc.red(
        "\n❌ Error: Use one of --room <id>, --remove <id>, or --clear at a time.\n",
      ),
    );
    process.exit(1);
  }

  if (roomIds.length > 0) {
    printRoomChange(addMonitoredContactRooms(numbers, resolveRoomIds(roomIds)));
    return;
  }

  if (removeIds.length > 0) {
    printRoomChange(removeMonitoredContactRooms(numbers, removeIds));
    return;
  }

  if (options.clear) {
    printRoomChange(removeMonitoredContactRooms(numbers, null));
    return;
  }

  const lookup = lookupMonitoredContactRooms(numbers);
  printInvalidNumbers(lookup.invalid);
  printNotMonitored(lookup.notMonitored);
  for (const [phone, roomIdsForPhone] of lookup.rooms) {
    console.log(
      `\n📌 ${pc.bold(formatPhoneNumber(phone))}: alerts for ${contactRoomsText(roomIdsForPhone)}.`,
    );
  }
  if (lookup.rooms.size === 0) {
    process.exit(1);
  }
}

function handleMonitorList(): void {
  const monitors = getMonitoredContacts();
  if (monitors.length === 0) {
    console.log(pc.yellow("\n📌 No monitored contacts yet."));
    console.log(pc.dim("   Add one with: wape monitor add 08012345678"));
    console.log(
      pc.dim(
        "   Limit one to a room with: wape monitor add 08012345678 --room <id>\n",
      ),
    );
    return;
  }

  console.log(pc.cyan(`\n📌 MONITORED CONTACTS (${monitors.length})\n`));
  console.log(
    pc.bold(
      `${"Phone".padEnd(16)} ${"Known Groups".padEnd(14)} ${"Rooms".padEnd(24)} Last Seen`,
    ),
  );
  console.log("-".repeat(88));
  for (const monitor of monitors) {
    const phone = formatPhoneNumber(monitor.phone);
    const lastSeen = monitor.lastSeenAt
      ? new Date(monitor.lastSeenAt).toLocaleString()
      : pc.dim("never");
    console.log(
      `${pc.bold(phone.padEnd(16))} ${String(monitor.knownGroupCount.toLocaleString()).padEnd(14)} ${roomColumn(monitor.roomIds, 24)} ${lastSeen}`,
    );
  }
  console.log(
    pc.dim(
      "\nScans report a monitored contact once when they appear in a group wape has not seen them in before. A contact with rooms only reports groups in at least one of them.\n",
    ),
  );
}

export function registerMonitor(program: Command): void {
  const monitorCmd = program
    .command("monitor")
    .description(
      "Watch contacts and get alerted when a scan finds them in a new group",
    );

  monitorCmd
    .command("add <numbers...>")
    .description("Start monitoring one or more contacts by phone number")
    .option(
      "-r, --room <roomId>",
      "Only alert for new groups in this room (repeatable)",
      collect,
      [],
    )
    .action((numbers: string[], options: { room?: string[] }) =>
      handleMonitorAdd(numbers, options),
    );

  monitorCmd
    .command("remove <numbers...>")
    .description("Stop monitoring one or more contacts")
    .action((numbers: string[]) => handleMonitorRemove(numbers));

  monitorCmd
    .command("room <numbers...>")
    .description(
      "Show or change the rooms that limit specific monitored contacts",
    )
    .option(
      "-r, --room <roomId>",
      "Add this room to the listed contacts (repeatable)",
      collect,
      [],
    )
    .option(
      "--remove <roomId>",
      "Remove this room from the listed contacts (repeatable)",
      collect,
      [],
    )
    .option("--clear", "Remove every room from the listed contacts")
    .action(
      (
        numbers: string[],
        options: { room?: string[]; remove?: string[]; clear?: boolean },
      ) => handleMonitorRoom(numbers, options),
    );

  monitorCmd
    .command("list", { isDefault: true })
    .description("Show monitored contacts, their rooms, and known groups")
    .action(() => handleMonitorList());

  monitorCmd.action(() => {
    monitorCmd.outputHelp();
  });
}
