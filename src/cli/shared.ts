import { getRoomTargetListName } from "../services/store/rooms";
import type { Command } from "commander";
import pc from "picocolors";
import { getDatabase } from "../db";
import { ensureDecryptedDatabase } from "../services/decryptor";
import { fetchAllGroups } from "../services/extractor";
import { resolveTargetToList } from "../services/file-manager";
import { input } from "./prompt";
import { getAppConfig, getRooms, type Room } from "../services/wape-store";

export const collectRepeatable = (
  value: string,
  previous: string[] = [],
): string[] => [...previous, value];

/** Prints a caught command failure in the standard CLI error format. */
export function printCliError(error: unknown): void {
  console.error(
    pc.red(
      `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
}

/**
 * Joins a variadic name argument (every word typed after the command) into
 * one group name fragment with single spaces, preserving the typed case.
 * Matching itself is case-insensitive downstream.
 */
export const joinNameParts = (parts?: string | string[] | null): string =>
  (Array.isArray(parts) ? parts.join(" ") : (parts ?? ""))
    .replace(/\s+/g, " ")
    .trim();

export const toSaveLinkSources = (
  sources: { jid: string | null; firstSeenAtMs?: number | null }[],
): { groupJid: string | null; firstSeenAtMs?: number | null }[] =>
  sources
    .filter((s) => Boolean(s.jid))
    .map((s) => ({ groupJid: s.jid, firstSeenAtMs: s.firstSeenAtMs }));

export async function loadDbAndGroups(backupPath?: string, backupKey?: string) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath,
    backupKey,
  });
  const db = getDatabase(dbPath);
  const groups = await fetchAllGroups(db);
  return { db, groups };
}

// For commands that only read messages/links from the backup: resolving the
// full group + community graph first would be pure overhead.
export async function loadDb(backupPath?: string, backupKey?: string) {
  const dbPath = await ensureDecryptedDatabase({
    backupPath,
    backupKey,
  });
  return getDatabase(dbPath);
}

/** The provenance label a scan uses when the user names none. */
export function defaultSourceLabel(scanType?: "primary" | "oneoff"): string {
  return scanType === "oneoff" ? "One-off Backup" : "Primary Backup";
}

/**
 * Resolves the provenance label for a one-off backup. An explicit label
 * always wins. Otherwise an interactive terminal is prompted for one, and a
 * non-interactive run falls back to the generic one-off label.
 */
export async function resolveOneoffLabel(options: {
  explicitLabel?: string;
  promptIfUnknown?: boolean;
}): Promise<string> {
  const explicitLabel = options.explicitLabel?.trim();
  if (explicitLabel) return explicitLabel;

  if (options.promptIfUnknown && process.stdout.isTTY) {
    const entered = await input({
      message: "Enter a label for this one-off backup:",
      validate: (val) => (val.trim() ? true : "Backup label cannot be empty."),
    });
    return entered.trim();
  }

  return defaultSourceLabel("oneoff");
}

/**
 * The date and group filter options shared by the chat export, chat
 * search and saved-links commands. The wording differs by what is being
 * filtered: messages in a backup, or links already saved.
 */
export function addChatFilterOptions(
  command: Command,
  variant: "messageExport" | "messageSearch" | "savedLinks",
): Command {
  const savedLinks = variant === "savedLinks";
  command
    .option(
      "--since <duration>",
      savedLinks
        ? "Filter links saved since duration (e.g. 30m, 3d, 1w, 2h)"
        : "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
    )
    .option(
      "--from <dates...>",
      savedLinks
        ? "Filter links saved starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30"
        : "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
    )
    .option(
      "--to <date>",
      savedLinks
        ? "Filter links saved up to date (YYYY-MM-DD)"
        : "Filter messages up to date (YYYY-MM-DD)",
    )
    .option(
      "--last-month",
      savedLinks
        ? "Filter links saved during last month"
        : "Filter messages to only those sent during last month",
    );

  if (variant === "messageExport") {
    command
      .option(
        "--room <id>",
        "Filter groups to only those in the specified room",
      )
      .option(
        "--group-search <query>",
        "Filter groups matching the search query by name",
      )
      .option(
        "--fuzzy",
        "Enable fuzzy/partial matching on target name or phone number",
      );
  }
  return command;
}

export interface CompareTarget {
  label: string;
  filePath: string;
  room?: Room | null;
}

/**
 * Where compare and bundle aim when the user named no targets: the
 * configured default rooms when there are at least two, otherwise the
 * caller's fallback (every room when there are at least two, else the
 * main and lock lists, or just main and lock).
 */
export function resolveDefaultCompareTargets(
  fallback: "mainLock" | "roomsOrMainLock",
): CompareTarget[] {
  const cfg = getAppConfig();
  if (cfg.defaultCompareRooms && cfg.defaultCompareRooms.length >= 2) {
    return cfg.defaultCompareRooms.map((t) => resolveTargetToList(t));
  }
  if (fallback === "roomsOrMainLock") {
    const allRooms = getRooms();
    if (allRooms.length >= 2) {
      return allRooms.map((r) => {
        const listName = getRoomTargetListName(r);
        return {
          label: `Room '${r.id}'`,
          filePath: listName,
        };
      });
    }
  }
  return [
    { label: "Main List", filePath: "main" },
    { label: "Lock List", filePath: "lock" },
  ];
}

/**
 * Resolves targets the user named explicitly: at least two are required,
 * and each is resolved the same way as a default compare room.
 */
export function resolveExplicitCompareTargets(
  targets: string[],
  verb: "compare" | "bundle",
): CompareTarget[] {
  if (targets.length === 1) {
    console.error(
      pc.red(`\n❌ Error: Please provide at least two targets to ${verb}.\n`),
    );
    process.exit(1);
  }
  return targets.map((t) => resolveTargetToList(t));
}
