import type { Command } from "commander";
import pc from "picocolors";
import type { ExportFilterOptions } from "../../services/chat-exporter";
import { copyToClipboard } from "../../services/clipboard";
import {
  extractWhatsAppGroupLinksWithSources,
  resolveRoomGroups,
} from "../../services/extractor";
import { formatExtractedLinkGroups, joinLinesInChunks } from "../room-manager";
import {
  getRoomById,
  getRooms,
  getSavedLinks,
  getSavedLinksFile,
  saveLinks,
} from "../../services/wape-store";
import { loadDb, loadDbAndGroups, toSaveLinkSources } from "../shared";

/**
 * WhatsApp Group Invite Links Handlers & Command
 */
async function handleExtractLinks(
  roomId?: string,
  options?: {
    backup?: string;
    key?: string;
    room?: string;
    group?: string;
    copy?: boolean;
  },
) {
  try {
    const effectiveRoomId = options?.room ?? roomId;
    const groupQuery = options?.group?.trim().toLowerCase();

    if (effectiveRoomId) {
      const room = getRoomById(effectiveRoomId);
      if (!room) {
        console.error(
          pc.red(`\n❌ Error: Room '${effectiveRoomId}' not found.\n`),
        );
        process.exit(1);
      }

      const { db, groups } = await loadDbAndGroups(
        options?.backup,
        options?.key,
      );
      const resolved = resolveRoomGroups(room, groups);
      const activeJidSet = new Set(resolved.activeJidStrings);
      const activeRowIdSet = new Set(resolved.activeJidRowIds);

      if (activeJidSet.size === 0 && activeRowIdSet.size === 0) {
        console.log(
          pc.yellow(
            `\nNo available groups found in room '${room.id}' in the current backup.\n`,
          ),
        );
        return;
      }

      const extractedLinksWithSources =
        await extractWhatsAppGroupLinksWithSources(db);
      const roomLinks = extractedLinksWithSources
        .filter((item) =>
          item.sources.some(
            (s) =>
              ((s.jid && activeJidSet.has(s.jid)) ||
                activeRowIdSet.has(s.chatRowId)) &&
              (!groupQuery ||
                (s.subject ?? "").toLowerCase().includes(groupQuery)),
          ),
        )
        .map((item) => item.link);

      if (roomLinks.length === 0) {
        console.log(
          pc.yellow(
            `\nNo WhatsApp group invite links found in room '${room.id}'.\n`,
          ),
        );
        return;
      }

      const recordedLinks = new Set(getSavedLinks());
      const newRoomLinkItems = extractedLinksWithSources.filter(
        (item) =>
          !recordedLinks.has(item.link) &&
          item.sources.some(
            (s) =>
              (s.jid && activeJidSet.has(s.jid)) ||
              activeRowIdSet.has(s.chatRowId),
          ),
      );
      const newLinks = roomLinks.filter((link) => !recordedLinks.has(link));
      const oldLinks = roomLinks.filter((link) => recordedLinks.has(link));
      if (newRoomLinkItems.length > 0) {
        saveLinks(
          newRoomLinkItems.map((item) => {
            const matchedSource =
              item.sources.find(
                (s) =>
                  (s.jid && activeJidSet.has(s.jid)) ||
                  activeRowIdSet.has(s.chatRowId),
              ) ?? item.sources[0];
            return {
              url: item.link,
              groupJid: matchedSource?.jid,
              groupName: matchedSource?.subject,
              firstSeenAtMs: matchedSource?.firstSeenAtMs,
              sources: toSaveLinkSources(item.sources),
            };
          }),
        );
      }

      const sections: string[] = [];
      if (newLinks.length > 0) {
        sections.push(`[new]\n${joinLinesInChunks(newLinks)}`);
      }
      if (oldLinks.length > 0) {
        sections.push(`[old]\n${joinLinesInChunks(oldLinks)}`);
      }

      const outputText = sections.join("\n\n");
      const copied = await copyToClipboard(outputText);

      console.log(outputText);

      if (copied) {
        const savedNote =
          newLinks.length > 0
            ? ` (${newLinks.length.toLocaleString()} new saved)`
            : "";
        console.log(
          pc.dim(
            `\n📋 Copied ${roomLinks.length.toLocaleString()} link(s) from room '${room.id}' to clipboard.${savedNote}\n`,
          ),
        );
      }
      return;
    }

    const db = await loadDb(options?.backup, options?.key);
    const rawExtractedLinksWithSources =
      await extractWhatsAppGroupLinksWithSources(db);
    const extractedLinksWithSources = groupQuery
      ? rawExtractedLinksWithSources.filter((item) =>
          item.sources.some((s) =>
            (s.subject ?? "").toLowerCase().includes(groupQuery),
          ),
        )
      : rawExtractedLinksWithSources;

    if (extractedLinksWithSources.length === 0) {
      console.log(
        pc.yellow("\nNo WhatsApp group invite links found in backup.\n"),
      );
      return;
    }

    const recordedLinks = new Set(getSavedLinks());
    const newLinksWithSources = extractedLinksWithSources.filter(
      (item) => !recordedLinks.has(item.link),
    );
    const newLinks = newLinksWithSources.map((item) => item.link);

    if (newLinks.length === 0) {
      console.log(
        pc.green(
          `\nAll ${extractedLinksWithSources.length} WhatsApp group invite links found in backup are already recorded in ${getSavedLinksFile()}.\n`,
        ),
      );
      return;
    }

    saveLinks(
      newLinksWithSources.map((item) => ({
        url: item.link,
        groupJid: item.sources[0]?.jid,
        groupName: item.sources[0]?.subject,
        firstSeenAtMs: item.sources[0]?.firstSeenAtMs,
        sources: toSaveLinkSources(item.sources),
      })),
    );

    const allRooms = getRooms();
    const formattedLinkSections = formatExtractedLinkGroups(
      newLinksWithSources,
      allRooms,
    );

    const outputText = formattedLinkSections.join("\n\n");
    const copied = await copyToClipboard(outputText);

    console.log(outputText);

    if (copied) {
      console.log(
        pc.dim(
          `\n📋 Copied ${newLinks.length.toLocaleString()} newly found link(s) to clipboard.\n`,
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

export async function handleSavedLinks(
  opts: ExportFilterOptions & {
    copy?: boolean;
    room?: string;
    group?: string;
  },
) {
  try {
    const links = getSavedLinks(opts);

    if (links.length === 0) {
      if (process.stdout.isTTY) {
        console.log(
          pc.yellow(
            "\nNo WhatsApp group invite links found matching the specified criteria.\n",
          ),
        );
      }
      return;
    }

    if (!process.stdout.isTTY) {
      if (opts.copy) {
        await copyToClipboard(links.join("\n"));
      }
      for (const link of links) {
        process.stdout.write(link + "\n");
      }
      return;
    }

    if (opts.copy) {
      const copied = await copyToClipboard(links.join("\n"));
      if (copied) {
        console.log(
          pc.green(`\n📋 Copied ${links.length} link(s) to clipboard.\n`),
        );
      } else {
        console.log(pc.yellow("\n⚠️  Failed to copy links to clipboard.\n"));
      }
    }

    for (const link of links) {
      console.log(link);
    }

    const copied = await copyToClipboard(links.join("\n"));
    if (copied) {
      console.log(
        pc.dim(
          `\n📋 Copied ${links.length.toLocaleString()} link(s) to clipboard.\n`,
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

export function registerLinks(program: Command): void {
  const linksCmd = program
    .command("links")
    .alias("link")
    .description(
      "Extract new WhatsApp group invite links from backups or search saved link history",
    );

  linksCmd
    .command("extract [roomId]", { isDefault: true })
    .description(
      `Extract WhatsApp group invite links from backup (or all links from a specific room), record new ones to ${getSavedLinksFile()}, print, and copy them`,
    )
    .option(
      "-b, --backup <path>",
      "Path to WhatsApp backup file (.crypt15, .crypt14, .crypt12, or decrypted SQLite .db)",
    )
    .option("-k, --key <key>", "Decryption key for encrypted backups")
    .option(
      "--room <id>",
      "Filter links to only those from groups in the specified room",
    )
    .option(
      "-g, --group <query>",
      "Filter links to only those from groups matching <query> (case-insensitive)",
    )
    .option("-c, --copy", "Copy the matching links to the clipboard")
    .action(handleExtractLinks);

  linksCmd
    .command("history")
    .alias("search")
    .alias("list")
    .description(
      "Filter through and print WhatsApp group invite links from storage",
    )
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
}
