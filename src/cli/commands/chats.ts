import type { Command } from "commander";
import pc from "picocolors";
import { copyToClipboard } from "../../services/clipboard";
import {
  countMessages,
  exportChatMessages,
  findMatchingChats,
  formatSenderPhone,
  resolveTargetChat,
  searchMessages,
  type ExportFilterOptions,
  type ResolvedChat,
} from "../../services/chat-exporter";
import { fetchAllGroups, resolveRoomGroups } from "../../services/extractor";
import { formatGroupLabel } from "../room-manager";
import { select } from "../prompt";
import { getRoomById } from "../../services/wape-store";
import { handleSavedLinks } from "./links";
import { collectRepeatable, loadDb } from "../shared";

interface ChatExportCommandOptions extends ExportFilterOptions {
  room?: string;
  groupSearch?: string;
  fuzzy?: boolean;
  backup?: string;
  key?: string;
  target?: string[];
  label?: string[];
}

interface ChatSearchCommandOptions extends ExportFilterOptions {
  limit?: string;
  count?: boolean;
  backup?: string;
  key?: string;
}

export async function handleChatSearch(
  query: string,
  opts: ChatSearchCommandOptions,
) {
  try {
    const db = await loadDb(opts?.backup, opts?.key);

    if (opts.count) {
      const totalCount = await countMessages(db, query, opts);
      console.log(totalCount);
      return;
    }

    const limitNum = opts.limit ? parseInt(opts.limit, 10) : undefined;
    const results = await searchMessages(db, query, opts, limitNum);

    if (results.length === 0) {
      console.log(pc.yellow(`\nNo messages found matching '${query}'.\n`));
      return;
    }

    console.log(pc.cyan("\n" + "=".repeat(70)));
    console.log(
      pc.bold(
        pc.cyan(
          `🔍 SEARCH RESULTS FOR: "${query}" (${results.length} match${results.length === 1 ? "" : "es"})`,
        ),
      ),
    );
    console.log("=".repeat(70) + "\n");

    results.forEach((r, idx) => {
      const dateStr = new Date(r.timestamp).toLocaleString();
      console.log(
        `${pc.bold((idx + 1).toString().padStart(2, " "))}. ${pc.cyan(`[🏛️  ${r.groupName}]`)} • ${pc.yellow(r.senderDisplay)} • ${pc.dim(dateStr)}`,
      );
      console.log(
        `    ${pc.dim("Message:")} ${r.textData.replace(/\n/g, " ")}\n`,
      );
    });

    console.log("=".repeat(70) + "\n");
  } catch (error) {
    console.error(
      pc.red(
        `\n❌ Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    process.exit(1);
  }
}

export async function handleChatExport(
  target?: string,
  opts?: ChatExportCommandOptions,
) {
  try {
    const db = await loadDb(opts?.backup, opts?.key);

    // The full group list is only needed to scope by room/group-search or
    // to offer the interactive picker; explicit-target exports skip it.
    const hasExplicitTarget =
      (opts?.target ?? []).some((t) => t.trim()) || Boolean(target?.trim());
    const needsGroups =
      Boolean(opts?.room || opts?.groupSearch) || !hasExplicitTarget;
    let scopedGroups = needsGroups ? await fetchAllGroups(db) : [];
    let allowedJidRowIds: Set<number> | undefined;

    if (opts?.room) {
      const cleanRoomId = opts.room.trim().toLowerCase();
      const room = getRoomById(cleanRoomId);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${opts.room}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }
      const resolved = resolveRoomGroups(room, scopedGroups);
      const activeRowIds = new Set(resolved.activeJidRowIds);
      const activeJids = new Set(
        resolved.activeJidStrings.map((j) => j.toLowerCase()),
      );
      scopedGroups = scopedGroups.filter(
        (g) =>
          activeRowIds.has(g.jidRowId) ||
          activeJids.has(g.jidString.toLowerCase()),
      );
      allowedJidRowIds = new Set(scopedGroups.map((g) => g.jidRowId));
    }

    if (opts?.groupSearch) {
      const searchLower = opts.groupSearch.trim().toLowerCase();
      scopedGroups = scopedGroups.filter((g) =>
        g.subject.toLowerCase().includes(searchLower),
      );
      if (scopedGroups.length === 0) {
        console.log(
          pc.yellow(
            `\nNo groups found matching --group-search '${opts.groupSearch}'${opts.room ? ` in room '${opts.room}'` : ""}.\n`,
          ),
        );
        return;
      }
      allowedJidRowIds = new Set(scopedGroups.map((g) => g.jidRowId));
    }

    const explicitTargets = (opts?.target ?? [])
      .map((t) => t.trim())
      .filter(Boolean);
    const transcriptMode = explicitTargets.length > 0;
    const targets = transcriptMode
      ? explicitTargets
      : target && target.trim()
        ? [target.trim()]
        : [];

    const resolveOneTarget = async (
      cleanTarget: string,
    ): Promise<ResolvedChat | null> => {
      const matches = await findMatchingChats(db, cleanTarget, {
        fuzzy: opts?.fuzzy,
        allowedJidRowIds,
      });

      if (matches.length === 1) {
        return matches[0] ?? null;
      }
      if (matches.length > 1) {
        if (!process.stdout.isTTY) {
          return matches[0] ?? null;
        }
        const pickedChatId = await select<number>({
          message: `Multiple chats matched '${cleanTarget}'. Select chat to export:`,
          choices: matches.map((m) => ({
            name: `${m.subject || m.username || formatSenderPhone(m.phone) || "Unknown"} ${m.isGroup ? pc.dim("(Group)") : pc.dim("(Direct Chat)")}`,
            value: m.chatId,
          })),
        });
        return matches.find((m) => m.chatId === pickedChatId) ?? null;
      }

      console.error(
        pc.red(
          `\n❌ Error: Could not find chat or contact matching: '${cleanTarget}'${!opts?.fuzzy ? pc.dim(" (use --fuzzy to enable partial matching)") : ""}\n`,
        ),
      );
      process.exit(1);
    };

    if (targets.length > 0) {
      const labels = opts?.label ?? [];
      if (labels.length > targets.length) {
        console.error(
          pc.yellow(
            `\nWarning: received ${labels.length} label(s) for ${targets.length} target(s). Extra labels will be ignored.\n`,
          ),
        );
      }
      const sections: string[] = [];
      let totalMessages = 0;
      const exportedNames: string[] = [];

      for (let i = 0; i < targets.length; i++) {
        const cleanTarget = targets[i]!;
        const resolvedChat = await resolveOneTarget(cleanTarget);
        if (!resolvedChat) {
          console.error(pc.red("\n❌ Error: Could not resolve target chat.\n"));
          process.exit(1);
        }

        const { text, messageCount } = await exportChatMessages(
          db,
          resolvedChat,
          opts ?? {},
        );
        if (messageCount === 0) {
          console.error(
            pc.yellow(
              `\nNo messages found matching the specified criteria for chat '${resolvedChat.subject || resolvedChat.phone || cleanTarget}'.\n`,
            ),
          );
          continue;
        }

        const label =
          opts?.label?.[i]?.trim() ||
          resolvedChat.subject ||
          resolvedChat.username ||
          formatSenderPhone(resolvedChat.phone) ||
          cleanTarget;

        sections.push(transcriptMode ? `# ${label}\n\n${text}` : text);
        totalMessages += messageCount;
        exportedNames.push(label);
      }

      if (sections.length === 0) {
        return;
      }

      const output = sections.join("\n\n");
      if (!process.stdout.isTTY) {
        process.stdout.write(output + "\n");
        return;
      }

      const copied = await copyToClipboard(output);
      if (copied) {
        console.log(
          pc.green(
            `\n📋 Copied ${totalMessages.toLocaleString()} message(s) to clipboard from ${sections.length} chat(s): ${pc.bold(exportedNames.join(", "))}\n`,
          ),
        );
      } else {
        console.log(output);
      }
      return;
    }

    // No target provided: pick from scoped groups
    let resolvedChat: ResolvedChat | null = null;
    if (scopedGroups.length === 0) {
      console.log(pc.yellow("\nNo group chats available to export.\n"));
      return;
    }

    if (scopedGroups.length === 1 && opts?.groupSearch && scopedGroups[0]) {
      const singleGroup = scopedGroups[0];
      resolvedChat = await resolveTargetChat(db, singleGroup.subject, {
        allowedJidRowIds: new Set([singleGroup.jidRowId]),
      });
    } else {
      if (!process.stdout.isTTY) {
        console.error(
          pc.red(
            "\n❌ Error: Target chat/group or --group-search required when running non-interactively.\n",
          ),
        );
        process.exit(1);
      }

      const pickedJidRowId = await select<number>({
        message: "Select group chat to export transcript:",
        choices: scopedGroups.map((g) => ({
          name: formatGroupLabel(g),
          value: g.jidRowId,
        })),
        pageSize: 16,
      });

      const pickedGroup = scopedGroups.find(
        (g) => g.jidRowId === pickedJidRowId,
      );
      if (pickedGroup) {
        resolvedChat = await resolveTargetChat(db, pickedGroup.subject, {
          allowedJidRowIds: new Set([pickedGroup.jidRowId]),
        });
      }
    }

    if (!resolvedChat) {
      console.error(pc.red("\n❌ Error: Could not resolve target chat.\n"));
      process.exit(1);
    }

    const { text, messageCount } = await exportChatMessages(
      db,
      resolvedChat,
      opts ?? {},
    );

    if (messageCount === 0) {
      console.error(
        pc.yellow(
          `\nNo messages found matching the specified criteria for chat '${resolvedChat.subject || resolvedChat.phone || target || "Selected Chat"}'.\n`,
        ),
      );
      return;
    }

    if (!process.stdout.isTTY) {
      process.stdout.write(text + "\n");
      return;
    }

    const copied = await copyToClipboard(text);
    if (copied) {
      console.log(
        pc.green(
          `\n📋 Copied ${messageCount.toLocaleString()} message(s) to clipboard from chat: ${pc.bold(resolvedChat.subject || resolvedChat.phone || target || "Selected Group")}\n`,
        ),
      );
    } else {
      console.log(text);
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

export function registerChats(program: Command): void {
  /**
   * Chats Command Group
   */
  const chatsCmd = program
    .command("chats")
    .alias("chat")
    .description(
      "Export formatted WhatsApp chat transcripts or search messages",
    );

  chatsCmd
    .command("export [target]")
    .description(
      "Export formatted WhatsApp chat transcript for a contact phone number, group, or username",
    )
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
    )
    .option("--room <id>", "Filter groups to only those in the specified room")
    .option(
      "--group-search <query>",
      "Filter groups matching the search query by name",
    )
    .option(
      "--fuzzy",
      "Enable fuzzy/partial matching on target name or phone number",
    )
    .option(
      "--target <target>",
      "Chat target to include in a transcript export (repeatable)",
      collectRepeatable,
      [] as string[],
    )
    .option(
      "--label <label>",
      "Label for the matching --target in transcript mode (repeatable)",
      collectRepeatable,
      [] as string[],
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleChatExport);

  chatsCmd
    .command("links")
    .description("Alias for 'wape links history'")
    .option(
      "--since <duration>",
      "Filter links saved since duration (e.g. 30m, 3d, 1w, 2h)",
    )
    .option(
      "--from <dates...>",
      "Filter links saved starting from date (YYYY-MM-DD), e.g. --from 2020-10-01 to 2020-10-30",
    )
    .option("--to <date>", "Filter links saved up to date (YYYY-MM-DD)")
    .option("--last-month", "Filter links saved during last month")
    .option(
      "--last <number>",
      "Limit to the last N most recently saved links (e.g. --last 20, --last 40)",
    )
    .option(
      "--room <id>",
      "Filter links to only those from groups in the specified room",
    )
    .option(
      "-g, --group <query>",
      "Filter links to only those from groups matching <query> (case-insensitive)",
    )
    .option("-c, --copy", "Copy the matching links to the clipboard")
    .action(handleSavedLinks);

  chatsCmd
    .command("search <query>")
    .description(
      "Search for messages across WhatsApp groups and chats (e.g. finding group invite links or keywords)",
    )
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
    )
    .option(
      "-l, --limit <number>",
      "Limit the number of search results returned",
    )
    .option(
      "-c, --count",
      "Print the total count of matching messages rather than printing the results",
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .action(handleChatSearch);

  chatsCmd.action(() => {
    chatsCmd.outputHelp();
  });
}
