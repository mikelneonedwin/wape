import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import pc from "picocolors";
import {
  getCommonContacts,
  getGlobalInventory,
  getInventoryStats,
  mergeContactsIntoFile,
  readContactsFromFile,
  resolveTargetToList,
  unmergeContactsFromFile,
} from "../../services/file-manager";
import { formatPhoneNumber } from "../../services/phone";
import { moveContactsBetweenLists } from "../../services/wape-store";

/**
 * Stats Handler & Command
 */
export function handleStats(targets?: string[]) {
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

/**
 * Patch / Import Handler
 */
export function handlePatch(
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
export function handleUnpatch(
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
export function handlePrint(target: string) {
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

export function handleMove(from: string, to: string) {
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

export function registerTargetOps(program: Command): void {
  program
    .command("stats [targets...]")
    .description(
      "Display stats: global overview or detailed comparison across targets",
    )
    .action(handleStats);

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
}
