import type { Command } from "commander";
import pc from "picocolors";
import { resolveRoomGroups } from "../../services/extractor";
import { formatGroupLabel } from "../room-manager";
import {
  getRoomById,
  matchesGroupSearchTokens,
  normalizeGroupSearchText,
  searchOneoffGroups,
} from "../../services/wape-store";
import { joinNameParts } from "../shared";
import { handleOneoffGroupSearch } from "../scan-flow";

export function registerFind(program: Command): void {
  program
    .command("find <room> <query...>")
    .description(
      "Case-insensitive search for groups matching <query> in both one-off scans and <room>",
    )
    .action((roomId: string, queryParts: string[]) => {
      const query = joinNameParts(queryParts);
      const room = getRoomById(roomId);
      if (!room) {
        console.error(
          pc.red(
            `\n❌ Error: Room '${roomId}' not found. Use 'wape rooms list' to see all rooms.\n`,
          ),
        );
        process.exit(1);
      }

      const normalizedQuery = normalizeGroupSearchText(query);
      const oneoffMatches = searchOneoffGroups(query);
      const roomMatches = resolveRoomGroups(
        room,
        undefined,
      ).resolvedItems.filter((item) =>
        matchesGroupSearchTokens([item.subject], normalizedQuery),
      );

      if (oneoffMatches.length === 0 && roomMatches.length === 0) {
        console.log(
          pc.yellow(
            `\nNo groups matching '${query}' found in one-off scans or room '${room.id}'.\n`,
          ),
        );
        return;
      }

      if (oneoffMatches.length > 0) {
        handleOneoffGroupSearch(query);
      }

      if (roomMatches.length > 0) {
        console.log(pc.cyan("\n" + "=".repeat(75)));
        console.log(
          pc.bold(
            pc.cyan(
              `🏠 ROOM '${room.id.toUpperCase()}' MATCHES: "${query}" (${roomMatches.length} group${roomMatches.length === 1 ? "" : "s"})`,
            ),
          ),
        );
        console.log("=".repeat(75));
        roomMatches.forEach((item, idx) => {
          const num = pc.dim((idx + 1).toString().padStart(2, " ") + ".");
          console.log(
            `  ${num} ${formatGroupLabel(item)} ${pc.dim(`(ID: ${item.id})`)}`,
          );
        });
        console.log("=".repeat(75) + "\n");
      }
    });
}
