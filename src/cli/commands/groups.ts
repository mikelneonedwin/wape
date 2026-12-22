import type { Command } from "commander";
import pc from "picocolors";
import { getDatabase } from "../../db";
import { ensureDecryptedDatabase } from "../../services/decryptor";
import {
  detectWhatsAppOwnerIdentity,
  fetchAllGroups,
  fetchCommunities,
  getExitedGroupJids,
  resolveRoomGroups,
  type GroupSummary,
} from "../../services/extractor";
import { formatPhoneNumber } from "../../services/phone";
import { printGroupLookupResults, printGroups } from "../room-manager";
import {
  ignoreGroupsInteractive,
  printIgnoredGroups,
  unignoreGroupsInteractive,
} from "../ignore-manager";
import { input } from "../prompt";
import {
  getIgnoredGroups,
  getRoomById,
  getRooms,
  matchesGroupSearchTokens,
  normalizeGroupSearchText,
  searchGroupHistory,
} from "../../services/wape-store";
import {
  resolveGroupLookup,
  type CheckedBackupKind,
} from "../../services/group-lookup";
import {
  findKnownLabelForIdentity,
  joinNameParts,
  loadDbAndGroups,
} from "../shared";
import { handleOneoffGroupSearch } from "../scan-flow";

/**
 * Ignore Handlers
 */
export async function handleIgnore(
  action?: string,
  options?: {
    backup?: string;
    key?: string;
  },
) {
  try {
    if (action?.toLowerCase() === "list") {
      let groups: GroupSummary[] | undefined;
      try {
        const res = await loadDbAndGroups(options?.backup, options?.key);
        groups = res.groups;
      } catch {
        // Fallback
      }
      printIgnoredGroups(groups);
      return;
    }

    console.log(pc.cyan("\n📱 wape - WhatsApp Group Ignore Manager\n"));
    console.log(pc.dim("Decrypting / preparing SQLite database..."));
    const { groups } = await loadDbAndGroups(options?.backup, options?.key);

    if (groups.length === 0) {
      console.log(pc.yellow("No group chats found in the backup."));
      return;
    }

    await ignoreGroupsInteractive(groups);
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

export async function handleIgnored(options?: {
  backup?: string;
  key?: string;
}) {
  try {
    let groups: GroupSummary[] | undefined;
    try {
      const res = await loadDbAndGroups(options?.backup, options?.key);
      groups = res.groups;
    } catch {
      // Fallback
    }
    printIgnoredGroups(groups);
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

export async function handleUnignore(options?: {
  backup?: string;
  key?: string;
}) {
  try {
    let groups: GroupSummary[] | undefined;
    try {
      const res = await loadDbAndGroups(options?.backup, options?.key);
      groups = res.groups;
    } catch {
      // Fallback
    }
    await unignoreGroupsInteractive(groups);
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
 * Group Lookup Handler
 *
 * Answers, for every group whose name contains the query: am I still in it,
 * did I leave it, or is there no such group in my backup or scan history?
 * The backup being checked decides still-in versus left when it can be read:
 * your own primary backup by default, or a one-off collection passed with
 * -k or --label, in which case the verdicts describe that backup's owner
 * and your own history is reported separately. When no backup can be read,
 * past scans (including every one-off collection), rooms, and ignored
 * groups still answer from saved history, and the output says the current
 * backup was not checked.
 */
async function handleGroupLookup(
  queryParts?: string[],
  options?: { backup?: string; key?: string; label?: string; limit?: string },
) {
  try {
    // Every positional argument is part of the group name, so it can be
    // typed unquoted. Matching is case-insensitive downstream.
    let query = joinNameParts(queryParts);

    if (!query) {
      if (!process.stdout.isTTY) {
        console.error(
          pc.red(
            `\n❌ Error: Please provide a group name or part of one, for example: wape lookup Alpha Tech\n`,
          ),
        );
        process.exit(1);
      }
      query = joinNameParts(
        await input({
          message: "Group name (or part of it):",
          validate: (val) =>
            val.trim() ? true : "Group name cannot be empty.",
        }),
      );
    }

    let currentGroups: GroupSummary[] | undefined;
    let exitedJidRowIds: Set<number> | undefined;
    let backupError: string | undefined;
    let checkedBackupLabel: string | undefined;

    const checkedBackupKind: CheckedBackupKind =
      options?.key || options?.label ? "adhoc" : "own";

    try {
      const dbPath = await ensureDecryptedDatabase({
        backupPath: options?.backup,
        backupKey: options?.key,
      });
      const db = getDatabase(dbPath);
      currentGroups = await fetchAllGroups(db, {
        includeZeroParticipants: true,
      });
      exitedJidRowIds = getExitedGroupJids(
        db,
        currentGroups.map((g) => g.jidRowId),
      );

      if (checkedBackupKind === "adhoc") {
        const identity = await detectWhatsAppOwnerIdentity(db);
        checkedBackupLabel =
          options?.label?.trim() ||
          findKnownLabelForIdentity(identity) ||
          (identity.phone
            ? formatPhoneNumber(identity.phone)
            : identity.lid
              ? `LID ${identity.lid}`
              : undefined);
      }
    } catch (error) {
      if (options?.backup || options?.key) throw error;
      backupError = error instanceof Error ? error.message : String(error);
    }

    const results = resolveGroupLookup({
      query,
      currentGroups,
      exitedJidRowIds,
      history: searchGroupHistory(query),
      rooms: getRooms(),
      ignoredGroups: getIgnoredGroups(),
      checkedBackupKind,
    });

    if (results.length === 0) {
      if (backupError) {
        console.log(
          pc.yellow(
            `\nNo group matching "${query}" found in saved wape history (past scans of your own and one-off backups, rooms, and ignored groups). The current backup could not be checked, so this does not rule out a group with that name in it.\n`,
          ),
        );
        console.log(
          pc.dim(
            `Backup error: ${backupError}. Based on saved history only.\n`,
          ),
        );
      } else {
        const noMatchScope =
          checkedBackupKind === "adhoc" && currentGroups !== undefined
            ? "the checked one-off backup or wape history"
            : "your current backup or wape history";
        console.log(
          pc.yellow(
            `\nNo group matching "${query}" found in ${noMatchScope}. There is no such group among the groups you are in, have left, or have scanned before.\n`,
          ),
        );
      }
      return;
    }

    const limitNum = options?.limit ? parseInt(options.limit, 10) : undefined;
    const shown =
      limitNum && limitNum > 0 ? results.slice(0, limitNum) : results;

    printGroupLookupResults({
      results: shown,
      query,
      totalMatches: results.length,
      backupError,
      checkedBackupKind:
        currentGroups !== undefined ? checkedBackupKind : undefined,
      checkedBackupLabel,
    });

    if (shown.length < results.length) {
      console.log(
        pc.dim(
          `Showing first ${shown.length} of ${results.length} matches. Use --limit <number> to see more.\n`,
        ),
      );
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

/**
 * Groups Handler & Command
 */
async function handleCommunities(options?: {
  backup?: string;
  key?: string;
  members?: boolean;
}) {
  try {
    const dbPath = await ensureDecryptedDatabase({
      backupPath: options?.backup,
      backupKey: options?.key,
    });
    const db = getDatabase(dbPath);
    const communities = await fetchCommunities(db);
    const exitedCommunities = getExitedGroupJids(
      db,
      communities.map((community) => community.jidRowId),
    );
    const activeCommunities = communities.filter(
      (community) => !exitedCommunities.has(community.jidRowId),
    );

    if (activeCommunities.length === 0) {
      console.log(pc.yellow("\nNo communities found in the backup.\n"));
      return;
    }

    const groupsByCommunity = new Map<string, GroupSummary[]>();
    if (options?.members) {
      const groups = await fetchAllGroups(db);
      const exited = getExitedGroupJids(
        db,
        groups.map((group) => group.jidRowId),
      );
      for (const group of groups) {
        if (!group.communityName || !group.isSubgroup) continue;
        if (exited.has(group.jidRowId)) continue;
        const list = groupsByCommunity.get(group.communityName) ?? [];
        list.push(group);
        groupsByCommunity.set(group.communityName, list);
      }
      for (const list of groupsByCommunity.values()) {
        list.sort(
          (a, b) =>
            b.participantCount - a.participantCount ||
            a.subject.localeCompare(b.subject),
        );
      }
    }

    console.log(
      pc.cyan(
        `\n🏘️  Communities you are part of (${activeCommunities.length} total):\n`,
      ),
    );

    const maxCountWidth = Math.max(
      ...activeCommunities.map(
        (community) => community.memberCount.toLocaleString().length,
      ),
      1,
    );

    activeCommunities.forEach((community, index) => {
      const num = pc.dim(`${(index + 1).toString().padStart(2, " ")}.`);
      const count = pc.yellow(
        community.memberCount.toLocaleString().padStart(maxCountWidth, " "),
      );
      console.log(
        `  ${num} ${count} ${pc.dim("members")}  ${pc.bold(community.subject)}`,
      );

      if (options?.members) {
        const memberGroups = groupsByCommunity.get(community.subject) ?? [];
        if (memberGroups.length === 0) {
          console.log(
            pc.dim(
              "        - No member groups you are part of found in this backup",
            ),
          );
        } else {
          for (const group of memberGroups) {
            console.log(
              `        ${pc.dim("-")} ${pc.bold(group.subject)} ${pc.dim(
                `(${group.participantCount.toLocaleString()} members)`,
              )}`,
            );
          }
        }
        console.log();
      }
    });

    if (!options?.members) {
      console.log();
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

async function handleGroups(
  queryInput?: string | string[],
  options?: {
    backup?: string;
    key?: string;
    rank?: boolean;
    room?: string;
    limit?: string;
    history?: boolean;
  },
) {
  const query = joinNameParts(queryInput) || undefined;

  if (options?.history) {
    handleOneoffGroupSearch(query, {
      limit: options?.limit,
      rank: options?.rank,
    });
    return;
  }

  try {
    const { groups } = await loadDbAndGroups(options?.backup, options?.key);

    if (groups.length === 0) {
      console.log(pc.yellow("\nNo group chats found in the backup.\n"));
      return;
    }

    let displayGroups = groups;
    let roomId: string | undefined;

    if (options?.room) {
      const cleanRoomId = options.room.trim().toLowerCase();
      const room = getRoomById(cleanRoomId);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${options.room}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }
      roomId = room.id;
      const resolved = resolveRoomGroups(room, groups);
      const activeRowIds = new Set(resolved.activeJidRowIds);
      const activeJids = new Set(
        resolved.activeJidStrings.map((j) => j.toLowerCase()),
      );
      displayGroups = groups.filter(
        (g) =>
          activeRowIds.has(g.jidRowId) ||
          activeJids.has(g.jidString.toLowerCase()),
      );
    }

    if (query && query.trim()) {
      const normalizedQuery = normalizeGroupSearchText(query);
      displayGroups = displayGroups.filter((g) =>
        matchesGroupSearchTokens([g.subject, g.communityName], normalizedQuery),
      );
      if (displayGroups.length === 0) {
        console.log(
          pc.yellow(
            `\nNo active groups found matching '${query}' in backup. Searching one-off historical groups...\n`,
          ),
        );
        handleOneoffGroupSearch(query, {
          limit: options?.limit,
          rank: options?.rank,
        });
        return;
      }
    }

    const limitNum = options?.limit ? parseInt(options.limit, 10) : undefined;
    if (limitNum && limitNum > 0 && displayGroups.length > limitNum) {
      displayGroups = displayGroups.slice(0, limitNum);
    }

    printGroups(displayGroups, { rank: options?.rank, roomId });
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

export function registerGroups(program: Command): void {
  const groupsCmd = program
    .command("groups")
    .alias("group")
    .description("List, rank, or ignore WhatsApp group chats");

  groupsCmd
    .command("list [query...]", { isDefault: true })
    .description(
      "List active WhatsApp groups with optional member count ranking or provenance search",
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .option(
      "--rank",
      "Sort and rank groups from highest to lowest member count",
    )
    .option("--room <id>", "Filter groups to only those in the specified room")
    .option("-l, --limit <number>", "Limit number of search results returned")
    .option(
      "--history",
      "Search historical groups scanned from one-off backups",
    )
    .action(handleGroups);

  groupsCmd
    .command("communities")
    .description(
      "List communities you are part of with the member count from each community's announcement group record",
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .option(
      "-m, --members",
      "Show the community groups you are a part of under each community, with their member counts",
      false,
    )
    .action(handleCommunities);

  groupsCmd
    .command("lookup [query...]")
    .alias("search")
    .description(
      "Look up groups by name or part of a name (case-insensitive, quotes not needed): still in, left, or no such group, with member counts",
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .option(
      "--label <name>",
      "Label for a one-off backup being checked, so still-in and left describe that backup's owner",
    )
    .option("-l, --limit <number>", "Limit number of matching results returned")
    .action(handleGroupLookup);

  groupsCmd
    .command("ignore")
    .description("Interactively mark WhatsApp groups as ignored")
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleIgnore);

  groupsCmd
    .command("unignore")
    .description("Interactively restore previously ignored groups")
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleUnignore);

  groupsCmd
    .command("ignored")
    .description("List all WhatsApp groups currently marked as ignored")
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleIgnored);

  program
    .command("lookup [query...]")
    .description(
      "Look up groups by name or part of a name (case-insensitive, quotes not needed): still in, left, or no such group, with member counts (alias for 'wape groups lookup')",
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .option(
      "--label <name>",
      "Label for a one-off backup being checked, so still-in and left describe that backup's owner",
    )
    .option("-l, --limit <number>", "Limit number of matching results returned")
    .action(handleGroupLookup);
}
