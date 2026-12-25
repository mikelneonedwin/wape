import type { Command } from "commander";
import pc from "picocolors";
import { getDatabase } from "../../db";
import { ensureDecryptedDatabase } from "../../services/decryptor";
import { copyToClipboard } from "../../services/clipboard";
import {
  extractWhatsAppGroupLinksWithSources,
  fetchAllGroups,
} from "../../services/extractor";
import { getComparisonDiff } from "../../services/file-manager";
import { formatPhoneNumber } from "../../services/phone";
import {
  formatContactSourceReport,
  formatExtractedLinkGroups,
  formatProvenanceGroupItem,
  printContactSourceReport,
} from "../room-manager";
import { interactiveInputAvailable, sourcePicker } from "../prompt";
import {
  getContactProvenance,
  getRooms,
  getSavedLinks,
  isGroupInRoom,
  saveLinks,
  saveNotedComparison,
  type Room,
} from "../../services/wape-store";
import {
  printCliError,
  resolveDefaultCompareTargets,
  resolveExplicitCompareTargets,
  resolveOneoffLabel,
  toSaveLinkSources,
  type CompareTarget,
} from "../shared";
import { scanMultipleRooms } from "../scan-flow";

interface ExecuteCompareOptions {
  targets: CompareTarget[];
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

export async function browseContactSourcesInteractively(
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

export async function executeCompare({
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

/**
 * Removes terminal colour codes so clipboard text carries the same visible
 * words as the printed output, without the escape sequences around them.
 */
export function stripAnsiCodes(text: string): string {
  return text.replace(
    new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`, "g"),
    "",
  );
}

/**
 * Prints bundle results once and copies that same visible text, so what is
 * on screen after the scan is what lands on the clipboard.
 */
async function printAndCopyBundleOutput(sections: string[]): Promise<boolean> {
  if (sections.length === 0) return false;
  const outputText = sections.join("\n\n");
  console.log(outputText);
  return copyToClipboard(stripAnsiCodes(outputText).trim());
}

export async function executeBundle(
  targets: { label: string; filePath: string }[],
  options?: {
    backup?: string;
    key?: string;
    label?: string;
    // Main bundle only: print the post-scan results once, without the
    // standalone [NEW] phone lines, and copy that same text to the clipboard.
    // Other bundle callers keep the older separate terminal and clipboard
    // formats.
    matchClipboardToOutput?: boolean;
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
    // An ad-hoc backup records its room scan under its one-off label instead
    // of silently landing in the primary source. Resolving inside this block
    // keeps a bundle with no rooms from prompting for a label that would
    // never be stored.
    const isOneoff = Boolean(options?.key || options?.label);
    const oneoffLabel = isOneoff
      ? await resolveOneoffLabel({
          explicitLabel: options?.label,
          promptIfUnknown: true,
        })
      : null;
    console.log(
      pc.cyan(`\n🏠 Scanning all ${allRooms.length} configured room(s)...\n`),
    );
    await scanMultipleRooms(
      db,
      groups,
      allRooms,
      oneoffLabel
        ? {
            scanType: "oneoff",
            sourceLabel: oneoffLabel,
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

  const formattedLinkSections = formatExtractedLinkGroups(
    newLinksWithSources,
    allRooms,
  );

  let bundleOutcome: {
    copied: boolean;
    contactCount: number;
    hasOutput: boolean;
  };

  if (options?.matchClipboardToOutput) {
    const contactReports = newContacts.flatMap((contact) => {
      const provenance =
        getContactProvenance(contact) ??
        ({
          phone: contact,
          groups: [],
          sources: [],
          rooms: [],
          lists: [],
          totalGroupsCount: 0,
        } satisfies NonNullable<ReturnType<typeof getContactProvenance>>);
      const report = formatContactSourceReport(provenance, contact, {
        includeClosingSeparator: false,
      });
      return report ? [report] : [];
    });
    const outputSections = [...contactReports, ...formattedLinkSections];
    const copied =
      outputSections.length > 0
        ? await printAndCopyBundleOutput(outputSections)
        : false;
    bundleOutcome = {
      copied,
      contactCount: contactReports.length,
      hasOutput: outputSections.length > 0,
    };
  } else {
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
    const copied =
      clipboardItems.length > 0
        ? await copyToClipboard(clipboardItems.join("\n\n"))
        : false;
    bundleOutcome = {
      copied,
      contactCount: newContacts.length,
      hasOutput: clipboardItems.length > 0,
    };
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

  if (!bundleOutcome.hasOutput) {
    console.log(
      pc.yellow(
        "\nNo new common contacts or new WhatsApp group invite links found.\n",
      ),
    );
  } else if (bundleOutcome.copied) {
    const parts: string[] = [];
    if (bundleOutcome.contactCount > 0) {
      parts.push(
        `${bundleOutcome.contactCount.toLocaleString()} new contact(s)`,
      );
    }
    if (newLinks.length > 0) {
      parts.push(`${newLinks.length.toLocaleString()} new group link(s)`);
    }
    console.log(pc.dim(`\n📋 Copied ${parts.join(" and ")} to clipboard.\n`));
  }
  process.exit(0);
}

export function registerCompare(program: Command): void {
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
            resolvedTargets = resolveDefaultCompareTargets();
          } else {
            resolvedTargets = resolveExplicitCompareTargets(targets, "compare");
          }

          await executeCompare({
            targets: resolvedTargets,
            title: "Common Contacts Intersection Analysis",
            source: options?.source,
            all: true,
            interactive: options?.interactive,
          });
        } catch (error) {
          printCliError(error);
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
      "Compare rooms or lists to extract only new common contacts alongside new WhatsApp group invite links, print their source reports and the links, and copy that same output to the clipboard",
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
            resolvedTargets = resolveDefaultCompareTargets();
          } else {
            resolvedTargets = resolveExplicitCompareTargets(targets, "bundle");
          }

          await executeBundle(resolvedTargets, {
            backup: options?.backup,
            key: options?.key,
            label: options?.label,
            matchClipboardToOutput: true,
          });
        } catch (error) {
          printCliError(error);
          process.exit(1);
        }
      },
    );
}
