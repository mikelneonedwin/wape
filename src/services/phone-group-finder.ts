import type { PhoneDriver, ScrollDirection } from "./phone-device";
import {
  assessWhatsAppScreen,
  findScrollableBounds,
  findVisibleTargetRows,
  getSelectionState,
  isNodeInsideContainer,
  measureListMovement,
  normalizeVisibleText,
  type UiNode,
  type VisibleGroupMatch,
  type VisibleTargetRow,
} from "./ui-hierarchy";

export type FindGroupProgress =
  | {
      type: "reversed";
      swipes: number;
      reachedEnd: ScrollDirection;
      nextDirection: ScrollDirection;
    }
  | {
      type: "scanning";
      swipes: number;
      direction: ScrollDirection;
      endsReached: ScrollDirection[];
    }
  | {
      type: "target-highlighted";
      targetId: string;
      targetName: string;
      highlightedCount: number;
      remainingCount: number;
      totalCount: number;
      swipes: number;
    };

/**
 * How many confirmed arrivals at an end of the list a scan tolerates
 * before giving up on whatever it has not found yet. Each arrival reverses
 * the scan direction, except the last one, which stops it.
 */
export const DEFAULT_MAX_END_HITS = 4;

export class PhoneNotOnChatListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhoneNotOnChatListError";
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const opposite = (direction: ScrollDirection): ScrollDirection =>
  direction === "forward" ? "backward" : "forward";

const centerOf = (node: UiNode): { x: number; y: number } => ({
  x: Math.round((node.bounds.x1 + node.bounds.x2) / 2),
  y: Math.round((node.bounds.y1 + node.bounds.y2) / 2),
});

/**
 * Brings the phone to the WhatsApp chat list before any scrolling starts.
 * When WhatsApp is not in front, wape launches it. When the bottom tab bar
 * is showing, wape taps Chats so a phone left on Calls or Updates still
 * lands on the list. Anything that is not recognisably the chat list stops
 * the search with instructions instead of scrolling the wrong screen.
 */
async function ensureOnChatList(
  driver: PhoneDriver,
  sleep: (ms: number) => Promise<void>,
  launchSettleMs: number,
): Promise<UiNode[]> {
  const { height } = await driver.getScreenSize();
  let nodes = await driver.dumpHierarchy();
  let assessment = assessWhatsAppScreen(nodes, height);

  if (assessment.kind === "not-whatsapp") {
    await driver.bringWhatsAppForward();
    await sleep(launchSettleMs);
    nodes = await driver.dumpHierarchy();
    assessment = assessWhatsAppScreen(nodes, height);
  }

  if (assessment.chatsTab) {
    await driver.tap(centerOf(assessment.chatsTab));
    await sleep(600);
    nodes = await driver.dumpHierarchy();
    assessment = assessWhatsAppScreen(nodes, height);
  }

  if (assessment.kind !== "chat-list") {
    throw new PhoneNotOnChatListError(
      "Your phone is not showing the WhatsApp chat list, so wape is not going to scroll it. Unlock the phone, open WhatsApp to the Chats tab, and pick the group again.",
    );
  }
  return nodes;
}

export interface TargetGroupRef {
  id: string;
  name: string;
}

export type BatchLimitReason = "max-swipes" | "timeout" | "highlight-cap";

export type BatchTargetResult =
  | {
      id: string;
      name: string;
      status: "found";
      highlighted: boolean;
      match: VisibleGroupMatch;
      swipes: number;
    }
  | { id: string; name: string; status: "not-found" }
  | {
      id: string;
      name: string;
      status: "limit-reached";
      reason: BatchLimitReason;
    };

export interface FindGroupsResult {
  results: BatchTargetResult[];
  swipes: number;
  endsReached: ScrollDirection[];
  endHitCount: number;
  selectedCount: number | null;
}

export interface FindGroupsOptions {
  targets: readonly TargetGroupRef[];
  driver: PhoneDriver;
  onProgress?: (event: FindGroupProgress) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  settleMs?: number;
  launchSettleMs?: number;
  maxSwipes?: number;
  timeoutMs?: number;
  startDirection?: ScrollDirection;
  noMoveAttemptsToConfirmEnd?: number;
  maxEndHits?: number;
  maxHighlights?: number;
}

/**
 * Seeks several groups in one sweep of the chat list instead of searching
 * for each group in turn. The list is scrolled once, in one direction and
 * reversing at the ends, and every dump is checked for any still
 * outstanding target. The moment a target row is fully on screen it is
 * long pressed into WhatsApp selection mode and earlier selections are
 * left in place, so the found groups end up selected together rather than
 * one at a time. Each press is verified against a fresh dump by reading
 * the selection count back, with one retry on fresh coordinates when the
 * count did not rise as expected, because a live list can shuffle a row
 * between the screen read and the press. Only a verified press counts as
 * highlighted or spends highlight cap allowance, and an unverified target
 * stays outstanding for a later encounter in the sweep. A target that is
 * only partly on screen is left for a later dump, when a further swipe
 * brings it fully into view, except at the very end of the list where a
 * final partly visible row is pressed with its point clamped inside the
 * list. The sweep stops when every target has been verified, the list end
 * has been hit the configured number of times (four by default), the
 * highlight cap is hit, or the swipe and time budgets run out, and targets
 * stopped by a budget or the cap carry that reason in their result while
 * end-hit stops report the end hit count that ended the sweep.
 */
export async function findGroupsOnPhone(
  options: FindGroupsOptions,
): Promise<FindGroupsResult> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const settleMs = options.settleMs ?? 650;
  const launchSettleMs = options.launchSettleMs ?? 1_500;
  const maxSwipes = options.maxSwipes ?? 600;
  const timeoutMs = options.timeoutMs ?? 900_000;
  const maxHighlights = options.maxHighlights ?? Number.POSITIVE_INFINITY;
  const noMoveLimit = Math.max(1, options.noMoveAttemptsToConfirmEnd ?? 2);
  const maxEndHits = Math.max(1, options.maxEndHits ?? DEFAULT_MAX_END_HITS);
  const deadline = now() + timeoutMs;
  let direction = options.startDirection ?? "forward";

  const targets: TargetGroupRef[] = [];
  const seenIds = new Set<string>();
  for (const target of options.targets) {
    if (seenIds.has(target.id)) continue;
    seenIds.add(target.id);
    targets.push(target);
  }

  const remainingByNormalized = new Map<string, TargetGroupRef[]>();
  for (const target of targets) {
    const key = normalizeVisibleText(target.name);
    const queue = remainingByNormalized.get(key) ?? [];
    queue.push(target);
    remainingByNormalized.set(key, queue);
  }
  const remainingCount = (): number =>
    [...remainingByNormalized.values()].reduce(
      (total, queue) => total + queue.length,
      0,
    );

  const foundById = new Map<string, BatchTargetResult>();
  let swipes = 0;
  let endHitCount = 0;
  const endsReached = new Set<ScrollDirection>();
  let limitReason: BatchLimitReason | null = null;

  let nodes = await ensureOnChatList(options.driver, sleep, launchSettleMs);

  if (getSelectionState(nodes).active) {
    await options.driver.pressBack();
    await sleep(600);
    nodes = await options.driver.dumpHierarchy();
  }

  const initialSelectionState = getSelectionState(nodes);
  const selectionBaseline: number | null = initialSelectionState.active
    ? initialSelectionState.count
    : 0;

  const pressVisibleTargets = async (
    allowPartial: boolean,
  ): Promise<number> => {
    let pressed = 0;
    while (remainingCount() > 0 && foundById.size < maxHighlights) {
      const container = findScrollableBounds(nodes);
      if (!container) break;
      const rows = findVisibleTargetRows(nodes, [
        ...remainingByNormalized.keys(),
      ]);
      const row = rows.find(
        (candidate) =>
          allowPartial || isNodeInsideContainer(candidate.node, container),
      );
      if (!row) break;
      const queue = remainingByNormalized.get(row.normalizedTarget);
      if (!queue || queue.length === 0) break;
      const target = queue[0]!;

      let verifiedRow: VisibleTargetRow | null = null;
      for (let attempt = 0; attempt < 2 && !verifiedRow; attempt++) {
        const currentContainer = findScrollableBounds(nodes);
        if (!currentContainer) break;
        const currentRows = findVisibleTargetRows(nodes, [
          row.normalizedTarget,
        ]);
        const currentRow = currentRows.find(
          (candidate) =>
            allowPartial ||
            isNodeInsideContainer(candidate.node, currentContainer),
        );
        if (!currentRow) break;
        const rawPoint = centerOf(currentRow.node);
        const point = {
          x: Math.min(
            Math.max(rawPoint.x, currentContainer.x1),
            currentContainer.x2,
          ),
          y: Math.min(
            Math.max(rawPoint.y, currentContainer.y1 + 2),
            currentContainer.y2 - 2,
          ),
        };
        await options.driver.longPress(point);
        await sleep(650);
        nodes = await options.driver.dumpHierarchy();
        const state = getSelectionState(nodes);
        const expected =
          selectionBaseline === null
            ? null
            : selectionBaseline + foundById.size + 1;
        if (
          state.active &&
          (state.count === null || expected === null || state.count >= expected)
        ) {
          verifiedRow = currentRow;
        }
      }
      if (!verifiedRow) break;

      queue.shift();
      if (queue.length === 0) {
        remainingByNormalized.delete(row.normalizedTarget);
      }
      foundById.set(target.id, {
        id: target.id,
        name: target.name,
        status: "found",
        highlighted: true,
        match: {
          node: verifiedRow.node,
          matchedText: verifiedRow.matchedText,
          kind: verifiedRow.kind,
        },
        swipes,
      });
      pressed += 1;
      options.onProgress?.({
        type: "target-highlighted",
        targetId: target.id,
        targetName: target.name,
        highlightedCount: foundById.size,
        remainingCount: remainingCount(),
        totalCount: targets.length,
        swipes,
      });
    }
    return pressed;
  };

  await pressVisibleTargets(false);
  if (remainingCount() > 0 && foundById.size >= maxHighlights) {
    limitReason = "highlight-cap";
  }

  let previousNodes = nodes;
  let noMoveStreak = 0;

  while (remainingCount() > 0 && !limitReason) {
    if (swipes >= maxSwipes) {
      limitReason = "max-swipes";
      break;
    }
    if (now() >= deadline) {
      limitReason = "timeout";
      break;
    }

    await options.driver.swipe(direction);
    swipes += 1;
    await sleep(settleMs);

    nodes = await options.driver.dumpHierarchy();
    await pressVisibleTargets(false);

    if (remainingCount() === 0) break;
    if (foundById.size >= maxHighlights) {
      limitReason = "highlight-cap";
      break;
    }

    const movement = measureListMovement(previousNodes, nodes);
    previousNodes = nodes;
    if (!movement.moved) {
      noMoveStreak += 1;
      if (noMoveStreak >= noMoveLimit) {
        endHitCount += 1;
        endsReached.add(direction);
        if (endHitCount >= maxEndHits) {
          await pressVisibleTargets(true);
          break;
        }
        const reachedEnd = direction;
        direction = opposite(direction);
        noMoveStreak = 0;
        options.onProgress?.({
          type: "reversed",
          swipes,
          reachedEnd,
          nextDirection: direction,
        });
      }
    } else {
      noMoveStreak = 0;
      options.onProgress?.({
        type: "scanning",
        swipes,
        direction,
        endsReached: [...endsReached],
      });
    }
  }

  let selectedCount: number | null = null;
  if (foundById.size > 0) {
    const finalNodes = await options.driver.dumpHierarchy();
    selectedCount = getSelectionState(finalNodes).count;
  }

  const results = targets.map((target): BatchTargetResult => {
    const found = foundById.get(target.id);
    if (found) return found;
    if (limitReason) {
      return {
        id: target.id,
        name: target.name,
        status: "limit-reached",
        reason: limitReason,
      };
    }
    return { id: target.id, name: target.name, status: "not-found" };
  });

  return {
    results,
    swipes,
    endsReached: [...endsReached],
    endHitCount,
    selectedCount,
  };
}
