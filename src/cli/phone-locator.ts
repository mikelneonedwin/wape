import pc from "picocolors";
import type { RoomGroupRank } from "../services/extractor";
import { AdbDeviceError, type PhoneDriver } from "../services/phone-device";
import {
  findGroupsOnPhone,
  PhoneNotOnChatListError,
  type FindGroupProgress,
  type FindGroupsResult,
} from "../services/phone-group-finder";
import type { Room } from "../services/wape-store";
import {
  formatRankChoiceLabel,
  formatRankPosition,
  getProvisionalThresholdDays,
  isProvisionalRank,
  sortRoomRanks,
} from "./room-manager";
import { searchCheckbox } from "./prompt";

/**
 * Hard cap on distinct groups highlighted in one picker pass. Reaching it
 * ends the pass, and running the command again starts a fresh pass.
 */
export const MAX_HIGHLIGHTED_GROUPS_PER_PASS = 10;

const directionWord = (direction: "forward" | "backward"): string =>
  direction === "forward" ? "down the list" : "up the list";

interface ProgressReporter {
  report: (event: FindGroupProgress) => void;
  clear: () => void;
}

const createProgressReporter = (): ProgressReporter => {
  let lastLine = "";
  const render = (line: string): void => {
    if (line === lastLine) return;
    lastLine = line;
    if (process.stderr.isTTY) {
      process.stderr.write(`\r${pc.dim(line.padEnd(90))}`);
    }
  };
  const clear = (): void => {
    if (process.stderr.isTTY && lastLine) {
      process.stderr.write(`\r${" ".repeat(90)}\r`);
    }
    lastLine = "";
  };
  return {
    report(event) {
      if (event.type === "reversed") {
        render(
          `Reached the end of the list after ${event.swipes} swipe${event.swipes === 1 ? "" : "s"}, now scrolling ${directionWord(event.nextDirection)}...`,
        );
      } else if (event.type === "scanning") {
        render(
          `Scrolling ${directionWord(event.direction)}... ${event.swipes} swipe${event.swipes === 1 ? "" : "s"}`,
        );
      }
    },
    clear,
  };
};

/**
 * Orders the picker ladder from the lowest acceptance score upward, so the
 * groups most likely worth leaving sit at the top where the review session
 * starts, whatever order the printed table was sorted in.
 */
export function sortRanksForPhonePicker(
  ranks: RoomGroupRank[],
): RoomGroupRank[] {
  return sortRoomRanks(ranks, "acceptance-score", "asc");
}

/**
 * The interactive half of `wape rooms rank --locate`. The user walks the
 * ladder from the lowest score upward with the arrow keys, types to filter
 * it, and checks the groups they want with Space before pressing Enter.
 * Only then does seeking start, and it is one sweep of the chat list for
 * the whole batch rather than a separate search per group. Every checked
 * group that appears on screen is highlighted the moment it shows, and
 * the selections accumulate on the phone. Asterisked groups, whose scores
 * are provisional because the user has only been in them a short time, are
 * flagged in the picker and when highlighted. By default one command run
 * is one pass: one preselection, one sweep, the report, and then the
 * command exits without reprompting. With relocate enabled the picker
 * returns for another preselection after each sweep instead, until the
 * highlight cap is reached or the user finishes with an empty selection,
 * and groups picked in an earlier sweep are disabled in later pickers so
 * no group is picked twice in one run. The pass can highlight at most ten
 * distinct groups, and only groups that were actually highlighted count
 * towards that cap, so a group that was not found or whose highlight did
 * not take does not burn one of the ten.
 */
export async function runRankPhoneLocator(options: {
  room: Room;
  ranks: RoomGroupRank[];
  days: number;
  driver: PhoneDriver;
  findGroups?: typeof findGroupsOnPhone;
  pickNextIndices?: (maxSelections: number) => Promise<number[] | null>;
  relocate?: boolean;
}): Promise<void> {
  const findGroups = options.findGroups ?? findGroupsOnPhone;
  const { room, days, driver } = options;
  const pickerRanks = sortRanksForPhonePicker(options.ranks);
  const provisionalThresholdDays = getProvisionalThresholdDays(days);
  const provisionalCount = pickerRanks.filter((rank) =>
    isProvisionalRank(rank, days),
  ).length;
  let locatedCount = 0;
  const highlightedGroupIds = new Set<number>();
  const pickedGroupIds = new Set<number>();

  console.log(
    pc.cyan(
      `\n📱 Phone locating is on for room '${room.id}'. Check up to ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} groups below with Space, then press Enter and wape will sweep your chat list once, highlighting each checked group the moment it appears on screen. The ladder runs from the lowest acceptance score upward, so the groups most likely worth leaving are at the top. This pass can highlight at most ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} distinct groups in total. After the sweep and its report the command exits without asking again, so check everything you want before pressing Enter, unless you passed --relocate, which brings you back here for more groups after each sweep with already picked groups disabled. Press Enter with nothing checked, or Ctrl+C in the picker, to exit without seeking.\n`,
    ),
  );
  if (provisionalCount > 0) {
    console.log(
      pc.yellow(
        `* ${provisionalCount} group${provisionalCount === 1 ? "" : "s"} in this picker ${provisionalCount === 1 ? "is" : "are"} asterisked. Asterisked scores are provisional, because you have been in the group for under ${provisionalThresholdDays} day${provisionalThresholdDays === 1 ? "" : "s"}, so treat those scores as estimates that will firm up with more observation.\n`,
      ),
    );
  }

  const pickNextBatch = async (
    maxSelections: number,
  ): Promise<number[] | null> => {
    if (options.pickNextIndices) {
      return options.pickNextIndices(maxSelections);
    }
    try {
      const selected = await searchCheckbox<number>({
        message: `Select up to ${maxSelections} groups to seek and highlight (${highlightedGroupIds.size}/${MAX_HIGHLIGHTED_GROUPS_PER_PASS} highlighted, lowest score first):`,
        pageSize: 15,
        required: false,
        maxSelections,
        validate: (values) =>
          values.length <= maxSelections ||
          `Select at most ${maxSelections} groups in this pass.`,
        choices: pickerRanks.map((rank, index) => {
          const alreadyPicked = pickedGroupIds.has(rank.groupJidRowId);
          const label = formatRankChoiceLabel(rank, index, days);
          return {
            name: alreadyPicked
              ? `${label}${pc.dim(" · already picked")}`
              : label,
            value: index,
            disabled: alreadyPicked ? "Already picked in this pass" : undefined,
          };
        }),
      });
      return selected.length > 0 ? selected : null;
    } catch (error) {
      if (error instanceof Error && error.name === "ExitPromptError") {
        return null;
      }
      throw error;
    }
  };

  while (true) {
    const remainingAllowance =
      MAX_HIGHLIGHTED_GROUPS_PER_PASS - highlightedGroupIds.size;
    if (remainingAllowance <= 0) break;

    const pickedIndices = await pickNextBatch(remainingAllowance);
    if (!pickedIndices || pickedIndices.length === 0) break;

    const batchRanks = [...new Set(pickedIndices)]
      .sort((a, b) => a - b)
      .map((index) => pickerRanks[index])
      .filter((rank): rank is RoomGroupRank => Boolean(rank))
      .filter((rank) => !pickedGroupIds.has(rank.groupJidRowId));
    if (batchRanks.length === 0) continue;
    for (const rank of batchRanks) {
      pickedGroupIds.add(rank.groupJidRowId);
    }

    const positionFor = (rank: RoomGroupRank): string =>
      formatRankPosition(rank, pickerRanks.indexOf(rank), days);

    console.log(
      pc.cyan(
        `\n📱 Sweeping your phone once for ${batchRanks.length} checked group${batchRanks.length === 1 ? "" : "s"}, highlighting each one as it appears...\n`,
      ),
    );

    const reporter = createProgressReporter();
    let batchResult: FindGroupsResult;
    try {
      batchResult = await findGroups({
        targets: batchRanks.map((rank) => ({
          id: String(rank.groupJidRowId),
          name: rank.subject,
        })),
        driver,
        maxHighlights: remainingAllowance,
        onProgress: (event) => {
          if (event.type === "target-highlighted") {
            reporter.clear();
            const rank =
              batchRanks.find(
                (candidate) =>
                  String(candidate.groupJidRowId) === event.targetId,
              ) ??
              batchRanks.find(
                (candidate) => candidate.subject === event.targetName,
              );
            const provisionalSuffix =
              rank && isProvisionalRank(rank, days)
                ? pc.yellow(" * provisional")
                : "";
            const positionPrefix = rank ? `${positionFor(rank)} ` : "";
            console.log(
              `${positionPrefix}${pc.green(
                `✅ Highlighted "${pc.bold(event.targetName)}" on your phone (${event.highlightedCount}/${event.totalCount} in this batch)${provisionalSuffix}`,
              )}`,
            );
          } else {
            reporter.report(event);
          }
        },
      });
    } catch (error) {
      reporter.clear();
      if (error instanceof PhoneNotOnChatListError) {
        console.log(pc.yellow(`⚠️  ${error.message}\n`));
        break;
      }
      if (error instanceof AdbDeviceError) {
        console.log(pc.red(`❌ ${error.message}\n`));
        break;
      }
      throw error;
    }
    reporter.clear();

    let batchHighlightedCount = 0;
    for (const result of batchResult.results) {
      const resultRank = batchRanks.find(
        (candidate) => String(candidate.groupJidRowId) === result.id,
      );
      const positionPrefix = resultRank ? `${positionFor(resultRank)} ` : "";
      if (result.status === "found") {
        locatedCount += 1;
        if (result.highlighted) {
          batchHighlightedCount += 1;
          highlightedGroupIds.add(Number(result.id));
        } else {
          console.log(
            `${positionPrefix}${pc.yellow(
              `⚠️  Found "${pc.bold(result.name)}" on your phone screen, but the highlight did not take.\n`,
            )}`,
          );
        }
      } else if (result.status === "not-found") {
        console.log(
          `${positionPrefix}${pc.yellow(
            `⚠️  "${pc.bold(result.name)}" was not on the WhatsApp chat list. wape hit the end of the list ${batchResult.endHitCount} times (${batchResult.swipes} swipes in this sweep) and never saw it, so it stopped scanning for it and reports it as not found. It may be archived, in a community you have not opened, or named slightly differently on the phone.\n`,
          )}`,
        );
      } else {
        const reasonText =
          result.reason === "highlight-cap"
            ? "the ten-group highlight cap was reached"
            : result.reason === "timeout"
              ? "the sweep time limit was reached"
              : "the swipe limit was reached";
        console.log(
          `${positionPrefix}${pc.red(
            `❌ Stopped looking for "${pc.bold(result.name)}" before reaching it (${reasonText}; ${batchResult.swipes} swipes in this sweep). Scroll the chat list yourself, check the phone connection, and check it again in another pass if you want another attempt.\n`,
          )}`,
        );
      }
    }

    const highlightedResults = batchResult.results.filter(
      (result) => result.status === "found" && result.highlighted,
    );
    if (highlightedResults.length > 0) {
      console.log(
        pc.green(
          `✅ Highlighted ${highlightedResults.length} group${highlightedResults.length === 1 ? "" : "s"} this sweep:`,
        ),
      );
      for (const result of highlightedResults) {
        const resultRank = batchRanks.find(
          (candidate) => String(candidate.groupJidRowId) === result.id,
        );
        const positionPrefix = resultRank ? `${positionFor(resultRank)} ` : "";
        console.log(`${positionPrefix}${result.name}`);
      }
    }

    if (
      batchResult.selectedCount !== null &&
      batchResult.selectedCount !== batchHighlightedCount
    ) {
      console.log(
        pc.yellow(
          `ℹ️  WhatsApp reports ${batchResult.selectedCount} selected on the phone after this batch, while wape pressed ${batchHighlightedCount} group${batchHighlightedCount === 1 ? "" : "s"}. A live list can shuffle a row between the screen read and the press, so check the phone screen before acting on the selection.\n`,
        ),
      );
    }

    if (highlightedGroupIds.size >= MAX_HIGHLIGHTED_GROUPS_PER_PASS) {
      console.log(
        pc.yellow(
          `\n🛑 Highlight limit reached: ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} groups highlighted in this pass. Run the command again when you want another pass.\n`,
        ),
      );
      break;
    }

    if (!options.relocate) break;
  }

  console.log(
    pc.dim(
      `\nPhone locating finished. ${locatedCount} group${locatedCount === 1 ? "" : "s"} brought onto your phone screen this pass, with ${highlightedGroupIds.size} of ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} highlights used. Press Back on the phone to clear any selection left there.\n`,
    ),
  );
}
