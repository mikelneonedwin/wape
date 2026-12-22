import type { Command } from "commander";
import pc from "picocolors";
import { formatPhoneNumber } from "../../services/phone";
import {
  addMonitoredContacts,
  getMonitoredContacts,
  removeMonitoredContacts,
} from "../../services/monitor";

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

export function registerMonitor(program: Command): void {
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
}
