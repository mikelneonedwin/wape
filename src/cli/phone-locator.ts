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
  isExitedRank,
  isProvisionalRank,
  sortRanksForRankTable,
  type RoomRankScoreMode,
  type RoomRankSortField,
} from "./room-manager";
import { searchCheckbox } from "./prompt";

/**
 * Hard cap on distinct groups highlighted in a single picker pass. Every
 * sweep highlights at most this many groups, including each pass of a
 * --relocate run.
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

/** The picker shows one ladder, so compare falls back to the normal score. */
function pickerScoreMode(scoreMode?: RoomRankScoreMode): "normal" | "strict" {
  return scoreMode === "strict" ? "strict" : "normal";
}

/**
 * Orders the picker ladder from the lowest acceptance score upward, so the
 * groups most likely worth leaving sit at the top where the review session
 * starts, whatever order the printed table was sorted in. The ladder is the
 * table read from the bottom up, so each group's table number falls as the
 * ladder is walked downward, ties included. Groups you have exited stay
 * last, since they are not candidates whatever the order.
 */
export function sortRanksForPhonePicker(
  ranks: RoomGroupRank[],
  scoreMode?: RoomRankScoreMode,
): RoomGroupRank[] {
  const bottomUp = sortRanksForRankTable(ranks, {
    scoreMode: pickerScoreMode(scoreMode),
  }).reverse();
  return [
    ...bottomUp.filter((rank) => !isExitedRank(rank)),
    ...bottomUp.filter(isExitedRank),
  ];
}

/**
 * The row number each group holds in the printed rank table, keyed by the
 * rank object. The locate ladder runs from the lowest score upward while the
 * table is usually the other way round, so the picker quotes this number
 * rather than its own position to stay cross-referenceable with the table.
 */
export function getRankTablePositions(
  ranks: RoomGroupRank[],
  options: {
    sortBy?: RoomRankSortField;
    sortOrder?: "asc" | "desc";
    scoreMode?: RoomRankScoreMode;
  } = {},
): Map<RoomGroupRank, number> {
  return new Map(
    sortRanksForRankTable(ranks, options).map((rank, index) => [
      rank,
      index + 1,
    ]),
  );
}

/**
 * Builds the locate picker choices, disabling every group that an earlier
 * pass already located on the phone so it cannot be picked twice in one
 * run. Located groups are struck through so a finished row reads as
 * finished at a glance instead of relying on the dim suffix alone.
 */
export function buildRankPickerChoices(options: {
  ranks: RoomGroupRank[];
  locatedGroupIds: Set<string>;
  days: number;
  scoreMode?: RoomRankScoreMode;
  sortBy?: RoomRankSortField;
  sortOrder?: "asc" | "desc";
  tablePositions?: Map<RoomGroupRank, number>;
}): { name: string; value: number; disabled?: string }[] {
  const tablePositions =
    options.tablePositions ??
    getRankTablePositions(options.ranks, {
      sortBy: options.sortBy,
      sortOrder: options.sortOrder,
      scoreMode: options.scoreMode,
    });
  return options.ranks.map((rank, index) => {
    const alreadyLocated = options.locatedGroupIds.has(
      String(rank.groupJidRowId),
    );
    const label = formatRankChoiceLabel(
      rank,
      (tablePositions.get(rank) ?? index + 1) - 1,
      options.days,
      pickerScoreMode(options.scoreMode),
    );
    return {
      name: alreadyLocated
        ? `${pc.strikethrough(label)}${pc.dim(" · already located")}`
        : label,
      value: index,
      disabled: alreadyLocated ? "Already located" : undefined,
    };
  });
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
 * user finishes with an empty selection or every remaining group has
 * already been located. Each pass can highlight up to ten groups, and
 * groups located on the phone in an earlier pass are disabled in later
 * pickers so no located group is picked twice in one run. Only groups
 * that were actually found on the phone count as located, so a group
 * that was not found or whose sweep was cut short stays pickable for a
 * later pass, and only groups that were actually highlighted count
 * towards a pass's ten.
 */
export async function runRankPhoneLocator(options: {
  room: Room;
  ranks: RoomGroupRank[];
  days: number;
  driver: PhoneDriver;
  findGroups?: typeof findGroupsOnPhone;
  pickNextIndices?: (maxSelections: number) => Promise<number[] | null>;
  relocate?: boolean;
  scoreMode?: RoomRankScoreMode;
  sortBy?: RoomRankSortField;
  sortOrder?: "asc" | "desc";
}): Promise<void> {
  const findGroups = options.findGroups ?? findGroupsOnPhone;
  const { room, days, driver } = options;
  const scoreMode = pickerScoreMode(options.scoreMode);
  const pickerRanks = sortRanksForPhonePicker(options.ranks, scoreMode);
  const tablePositions = getRankTablePositions(options.ranks, {
    sortBy: options.sortBy,
    sortOrder: options.sortOrder,
    scoreMode,
  });
  const provisionalThresholdDays = getProvisionalThresholdDays(days);
  const provisionalCount = pickerRanks.filter((rank) =>
    isProvisionalRank(rank, days),
  ).length;
  let highlightedCount = 0;
  let passCount = 0;
  const locatedGroupIds = new Set<string>();

  console.log(
    pc.cyan(
      `\n📱 Phone locating is on for room '${room.id}'. Check up to ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} groups below with Space, then press Enter and wape will sweep your chat list once, highlighting each checked group the moment it appears on screen. The ladder runs from the lowest ${scoreMode === "strict" ? "strict " : ""}acceptance score upward, so the groups most likely worth leaving are at the top. Each pass can highlight at most ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} distinct groups. After the sweep and its report the command exits without asking again, so check everything you want before pressing Enter, unless you passed --relocate, which brings you back here for more groups after each sweep with already located groups disabled. Press Enter with nothing checked, or Ctrl+C in the picker, to exit without seeking.\n`,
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
        message: `Select up to ${maxSelections} groups to seek and highlight (${locatedGroupIds.size} already located, lowest score first):`,
        pageSize: 15,
        required: false,
        maxSelections,
        validate: (values) =>
          values.length <= maxSelections ||
          `Select at most ${maxSelections} groups in this pass.`,
        choices: buildRankPickerChoices({
          ranks: pickerRanks,
          locatedGroupIds,
          days,
          scoreMode,
          tablePositions,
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
    const pickedIndices = await pickNextBatch(MAX_HIGHLIGHTED_GROUPS_PER_PASS);
    if (!pickedIndices || pickedIndices.length === 0) break;

    const batchRanks = [...new Set(pickedIndices)]
      .sort((a, b) => a - b)
      .map((index) => pickerRanks[index])
      .filter((rank): rank is RoomGroupRank => Boolean(rank))
      .filter((rank) => !locatedGroupIds.has(String(rank.groupJidRowId)));
    if (batchRanks.length === 0) break;

    const positionFor = (rank: RoomGroupRank): string =>
      formatRankPosition(
        rank,
        (tablePositions.get(rank) ?? 1) - 1,
        days,
        scoreMode,
      );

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
        maxHighlights: MAX_HIGHLIGHTED_GROUPS_PER_PASS,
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

    passCount += 1;
    let batchHighlightedCount = 0;
    for (const result of batchResult.results) {
      const resultRank = batchRanks.find(
        (candidate) => String(candidate.groupJidRowId) === result.id,
      );
      const positionPrefix = resultRank ? `${positionFor(resultRank)} ` : "";
      if (result.status === "found") {
        locatedGroupIds.add(result.id);
        if (result.highlighted) {
          batchHighlightedCount += 1;
          highlightedCount += 1;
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

    if (batchHighlightedCount >= MAX_HIGHLIGHTED_GROUPS_PER_PASS) {
      const nextStep = !options.relocate
        ? "Run the command again when you want another pass."
        : locatedGroupIds.size >= pickerRanks.length
          ? "Every group has been located, so this run is done."
          : "Pick more groups below for another pass, or press Enter with nothing checked to finish.";
      console.log(
        pc.yellow(
          `\n🛑 Highlight limit reached: ${MAX_HIGHLIGHTED_GROUPS_PER_PASS} groups highlighted in this pass. ${nextStep}\n`,
        ),
      );
    }

    if (!options.relocate) break;
    if (locatedGroupIds.size >= pickerRanks.length) break;
  }

  const passNote =
    options.relocate && passCount > 0
      ? ` across ${passCount} pass${passCount === 1 ? "" : "es"}`
      : "";
  console.log(
    pc.dim(
      `\nPhone locating finished. ${locatedGroupIds.size} group${locatedGroupIds.size === 1 ? "" : "s"} brought onto your phone screen${passNote}, with ${highlightedCount} highlighted. Press Back on the phone to clear any selection left there.\n`,
    ),
  );
}
