import type { Command } from "commander";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import pc from "picocolors";
import { copyToClipboard } from "../../services/clipboard";
import {
  extractNigerianPhoneNumbersFromText,
  formatPhoneNumber,
  normalizeNigerianPhoneNumber,
} from "../../services/phone";
import { printContactSourceReport } from "../room-manager";
import { interactiveInputAvailable } from "../prompt";
import {
  getContactProvenance,
  getLastAdhocScanFile,
} from "../../services/wape-store";
import { browseContactSourcesInteractively } from "./compare";

export function registerSource(program: Command): void {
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
    .option(
      "-r, --room <roomId>",
      "Only print groups from the specified room ID",
    )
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
}
