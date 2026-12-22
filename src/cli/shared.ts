import type { Command } from "commander";
import pc from "picocolors";
import { getDatabase } from "../db";
import { ensureDecryptedDatabase } from "../services/decryptor";
import {
  detectWhatsAppOwnerIdentity,
  fetchAllGroups,
} from "../services/extractor";
import { resolveTargetToList } from "../services/file-manager";
import { formatPhoneNumber } from "../services/phone";
import { input } from "./prompt";
import {
  findKnownOneoffLabel,
  getAppConfig,
  getRooms,
  normalizeListName,
  type Room,
} from "../services/wape-store";

export const collectRepeatable = (
  value: string,
  previous: string[] = [],
): string[] => [...previous, value];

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

export function findKnownLabelForIdentity(identity: {
  phone: string | null;
  lid: string | null;
}): string | null {
  if (!identity.phone && !identity.lid) return null;
  return findKnownOneoffLabel({
    ownerPhone: identity.phone,
    ownerLid: identity.lid,
  });
}

/**
 * Resolves the provenance label for a one-off backup from the owner identity
 * recorded inside the decrypted backup (owner phone and LID). The decryption
 * key is never part of the fingerprint, since it rotates with every backup.
 * An explicit label always wins. Otherwise, when an earlier scan recorded
 * this same owner, its label is reused so a later backup from the same
 * person is recognized without being asked again. Only a first-time owner
 * with no explicit label is prompted for, and only in an interactive
 * terminal. The returned identity is what gets stored on the source, which
 * is what makes the recognition possible next time.
 */
export async function resolveOneoffBackupLabel(options: {
  db: ReturnType<typeof getDatabase>;
  explicitLabel?: string;
  promptIfUnknown?: boolean;
  log?: (message: string) => void;
}): Promise<{
  label: string;
  ownerPhone: string | null;
  ownerLid: string | null;
}> {
  const identity = await detectWhatsAppOwnerIdentity(options.db);
  const explicitLabel = options.explicitLabel?.trim();
  if (explicitLabel) {
    return {
      label: explicitLabel,
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  const knownLabel = findKnownLabelForIdentity(identity);
  if (knownLabel) {
    const ownerText = identity.phone
      ? formatPhoneNumber(identity.phone)
      : `LID ${identity.lid}`;
    options.log?.(
      pc.dim(
        `Identified this one-off backup as "${knownLabel}" (owner ${ownerText}) from a previous scan. Reusing that label.`,
      ),
    );
    return {
      label: knownLabel,
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  if (options.promptIfUnknown && process.stdout.isTTY) {
    const ownerPromptText = identity.phone
      ? ` (detected owner: ${formatPhoneNumber(identity.phone)})`
      : identity.lid
        ? ` (detected owner LID: ${identity.lid})`
        : "";
    const entered = await input({
      message: `Enter a label for this one-off backup${ownerPromptText}:`,
      validate: (val) => (val.trim() ? true : "Backup label cannot be empty."),
    });
    return {
      label: entered.trim(),
      ownerPhone: identity.phone,
      ownerLid: identity.lid,
    };
  }

  return {
    label: "One-off Backup",
    ownerPhone: identity.phone,
    ownerLid: identity.lid,
  };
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
  if (variant === "savedLinks") {
    command
      .option(
        "--since <duration>",
        "Filter links saved since duration (e.g. 30m, 3d, 1w, 2h)",
      )
      .option(
        "--from <dates...>",
        "Filter links saved starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
      )
      .option("--to <date>", "Filter links saved up to date (YYYY-MM-DD)")
      .option("--last-month", "Filter links saved during last month");
    return command;
  }

  command
    .option(
      "--since <duration>",
      "Filter messages since duration (e.g. 30m, 3d, 1w, 2h)",
    )
    .option(
      "--from <dates...>",
      "Filter messages starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
    )
    .option("--to <date>", "Filter messages up to date (YYYY-MM-DD)")
    .option(
      "--last-month",
      "Filter messages to only those sent during last month",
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
        const listName = r.targetList ? normalizeListName(r.targetList) : r.id;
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
