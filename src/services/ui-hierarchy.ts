export interface UiBounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface UiNode {
  text: string;
  contentDesc: string;
  resourceId: string;
  className: string;
  packageName: string;
  bounds: UiBounds;
  scrollable: boolean;
  clickable: boolean;
  selected: boolean;
  enabled: boolean;
}

export type GroupMatchKind = "exact" | "truncated";

export interface VisibleGroupMatch {
  node: UiNode;
  matchedText: string;
  kind: GroupMatchKind;
}

const decodeXmlEntities = (value: string): string =>
  value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

export function parseBounds(raw: string | undefined): UiBounds {
  const nums =
    (raw ?? "").match(/-?\d+/g)?.map((n) => Number.parseInt(n, 10)) ?? [];
  const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = nums;
  return { x1, y1, x2, y2 };
}

const parseAttributes = (raw: string): Map<string, string> => {
  const attrs = new Map<string, string>();
  const pattern = /([\w-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    attrs.set(match[1]!, decodeXmlEntities(match[2]!));
  }
  return attrs;
};

/**
 * Parses the flat node list out of a `uiautomator dump` XML hierarchy. The
 * dump is one long line of self describing node tags, so extracting the tag
 * attributes directly is enough for on screen text, bounds and scrollable
 * containers, and it keeps wape free of an XML parser dependency.
 */
export function parseUiHierarchy(xml: string): UiNode[] {
  const start = xml.indexOf("<hierarchy");
  const end = xml.lastIndexOf("</hierarchy>");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      "Could not read the phone screen hierarchy. The uiautomator dump did not return a valid hierarchy.",
    );
  }
  const body = xml.slice(start, end + "</hierarchy>".length);
  const nodes: UiNode[] = [];
  const nodePattern = /<node\b([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = nodePattern.exec(body)) !== null) {
    const attrs = parseAttributes(match[1] ?? "");
    nodes.push({
      text: attrs.get("text") ?? "",
      contentDesc: attrs.get("content-desc") ?? "",
      resourceId: attrs.get("resource-id") ?? "",
      className: attrs.get("class") ?? "",
      packageName: attrs.get("package") ?? "",
      bounds: parseBounds(attrs.get("bounds")),
      scrollable: attrs.get("scrollable") === "true",
      clickable: attrs.get("clickable") === "true",
      selected: attrs.get("selected") === "true",
      enabled: attrs.get("enabled") !== "false",
    });
  }
  return nodes;
}

export function normalizeVisibleText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u200b-\u200f\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const stripTruncationMarker = (normalized: string): string | null => {
  if (normalized.endsWith("…")) {
    return normalized.slice(0, -1).trim();
  }
  if (normalized.endsWith("...")) {
    return normalized.slice(0, -3).trim();
  }
  return null;
};

/**
 * Finds a group name among the labels currently on screen. An exact match
 * against the visible text or content description always wins. A truncated
 * label, where WhatsApp cuts a long group name off with an ellipsis, counts
 * as a match when the visible prefix is a prefix of the target name, since
 * that is the only thing the phone can actually show for a long name.
 */
export function findVisibleGroup(
  nodes: readonly UiNode[],
  targetName: string,
): VisibleGroupMatch | null {
  const target = normalizeVisibleText(targetName);
  if (!target) return null;

  const labels: { node: UiNode; text: string }[] = [];
  for (const node of nodes) {
    if (node.text.trim()) labels.push({ node, text: node.text });
    if (node.contentDesc.trim()) {
      labels.push({ node, text: node.contentDesc });
    }
  }

  for (const { node, text } of labels) {
    if (normalizeVisibleText(text) === target) {
      return { node, matchedText: text, kind: "exact" };
    }
  }

  for (const { node, text } of labels) {
    const visible = normalizeVisibleText(text);
    const prefix = stripTruncationMarker(visible);
    if (prefix && prefix.length >= 3 && target.startsWith(prefix)) {
      return { node, matchedText: text, kind: "truncated" };
    }
  }

  return null;
}

export function findScrollableBounds(
  nodes: readonly UiNode[],
): UiBounds | null {
  let best: UiBounds | null = null;
  let bestArea = -1;
  for (const node of nodes) {
    if (!node.scrollable) continue;
    const { x1, y1, x2, y2 } = node.bounds;
    const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    if (area > bestArea) {
      bestArea = area;
      best = node.bounds;
    }
  }
  return best;
}

const isInside = (node: UiNode, container: UiBounds): boolean =>
  node.bounds.x1 >= container.x1 &&
  node.bounds.y1 >= container.y1 &&
  node.bounds.x2 <= container.x2 &&
  node.bounds.y2 <= container.y2;

/**
 * A short fingerprint of what the chat list is showing right now, taken
 * from the labels inside the main scrollable container when one is present.
 * Two identical signatures in a row after a swipe mean the list did not
 * move, which is how the scanner knows it has reached an end of the list.
 */
export function visibleListSignature(nodes: readonly UiNode[]): string {
  const container = findScrollableBounds(nodes);
  const labels: string[] = [];
  for (const node of nodes) {
    if (container && !isInside(node, container)) continue;
    const text = normalizeVisibleText(node.text || node.contentDesc);
    if (text) labels.push(text);
  }
  if (labels.length === 0) {
    for (const node of nodes) {
      const text = normalizeVisibleText(node.text || node.contentDesc);
      if (text) labels.push(text);
    }
  }
  return labels.join("\u0001");
}

export interface SelectionState {
  active: boolean;
  label: string | null;
  count: number | null;
}

/**
 * Reads whether WhatsApp is in chat selection mode, which is the highlight
 * a long press puts on a row. Selection mode replaces the title bar with an
 * action bar whose title describes itself, such as "1 item selected", and
 * the individual rows carry no selected flag in the hierarchy, so the
 * action bar is the signal to trust.
 */
export function getSelectionState(nodes: readonly UiNode[]): SelectionState {
  for (const node of nodes) {
    const label = normalizeVisibleText(node.contentDesc || node.text);
    const match = label.match(/^(\d+) items? selected$/);
    if (match) {
      return {
        active: true,
        label,
        count: Number.parseInt(match[1]!, 10),
      };
    }
  }
  const hasActionModeBar = nodes.some((node) =>
    node.resourceId.includes("action_mode_bar"),
  );
  return { active: hasActionModeBar, label: null, count: null };
}

export const isNodeInsideContainer = (
  node: UiNode,
  container: UiBounds,
): boolean => isInside(node, container);

export interface RowTitle {
  text: string;
  normalized: string;
  bounds: UiBounds;
}

const nonTitleResourceHints = [
  "conversations_row_date",
  "_date",
  "msg_from_tv",
  "single_msg_tv",
  "counter",
  "unread",
];

/**
 * Extracts just the chat row titles from a hierarchy. Live chat lists churn
 * constantly around the titles, with message previews, sender labels, typing
 * indicators, timestamps and unread badges all changing while the list sits
 * still, so movement detection has to look at the titles and nothing else.
 * WhatsApp marks its row titles with a stable resource id, and when that is
 * absent the fallback takes the text views inside the scrollable container
 * while skipping the preview, date and badge views underneath each title.
 */
export function extractRowTitleNodes(nodes: readonly UiNode[]): UiNode[] {
  const byResourceId = nodes.filter((node) =>
    node.resourceId.includes("conversations_row_contact_name"),
  );
  const container = findScrollableBounds(nodes);
  const pool =
    byResourceId.length > 0
      ? byResourceId
      : nodes.filter((node) => {
          if (!node.text.trim()) return false;
          if (container && !isInside(node, container)) return false;
          if (
            nonTitleResourceHints.some((hint) => node.resourceId.includes(hint))
          ) {
            return false;
          }
          return true;
        });
  return pool.filter((node) => node.text.trim());
}

export function extractRowTitles(nodes: readonly UiNode[]): RowTitle[] {
  return extractRowTitleNodes(nodes).map((node) => ({
    text: node.text,
    normalized: normalizeVisibleText(node.text),
    bounds: node.bounds,
  }));
}

export interface VisibleTargetRow {
  node: UiNode;
  matchedText: string;
  kind: GroupMatchKind;
  normalizedTarget: string;
}

/**
 * Finds every row title on screen that names one of the given targets,
 * topmost first. Exact title matches win, and a truncated title matches
 * the longest target it is a visible prefix of. One result is returned per
 * visible row, so several targets showing on the same screen all come
 * back from a single dump.
 */
export function findVisibleTargetRows(
  nodes: readonly UiNode[],
  targetNames: readonly string[],
): VisibleTargetRow[] {
  const targets = [
    ...new Set(
      targetNames.map((name) => normalizeVisibleText(name)).filter(Boolean),
    ),
  ];
  if (targets.length === 0) return [];

  const rows = [...extractRowTitleNodes(nodes)].sort(
    (a, b) => a.bounds.y1 - b.bounds.y1,
  );
  const matches: VisibleTargetRow[] = [];
  for (const node of rows) {
    const normalized = normalizeVisibleText(node.text);
    if (targets.includes(normalized)) {
      matches.push({
        node,
        matchedText: node.text,
        kind: "exact",
        normalizedTarget: normalized,
      });
      continue;
    }
    const prefix = stripTruncationMarker(normalized);
    if (!prefix || prefix.length < 3) continue;
    const candidates = targets
      .filter((target) => target.startsWith(prefix))
      .sort((a, b) => b.length - a.length);
    const best = candidates[0];
    if (best) {
      matches.push({
        node,
        matchedText: node.text,
        kind: "truncated",
        normalizedTarget: best,
      });
    }
  }
  return matches;
}

export interface ListMovement {
  moved: boolean;
  commonTitles: number;
  medianDy: number | null;
  rowHeight: number | null;
}

const estimateRowHeight = (titles: readonly RowTitle[]): number | null => {
  const positions = [...new Set(titles.map((t) => t.bounds.y1))].sort(
    (a, b) => a - b,
  );
  const gaps: number[] = [];
  for (let i = 1; i < positions.length; i++) {
    const gap = positions[i]! - positions[i - 1]!;
    if (gap > 0) gaps.push(gap);
  }
  return median(gaps);
};

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * Decides whether the chat list actually moved between two dumps by looking
 * at how far the row titles that appear in both dumps travelled on screen.
 * A list resting against either end settles back to the same title
 * positions after a swipe, so the median title displacement is near zero
 * even while previews, typing labels and timestamps churn around them. A
 * list in the middle moves every common title by roughly the swipe
 * distance, which is several row heights. Rows also reorder themselves in
 * a live list whenever a new message promotes a chat to the top, shifting
 * the titles below it by a row or two without the list scrolling at all,
 * so displacements within a couple of row heights count as churn rather
 * than movement, while anything larger counts as a scroll. Any group
 * revealed by a genuine short scroll near an end has already been checked
 * before this judgement is made, so treating that last partial step as
 * settling against the end costs nothing. Comparing whole screen
 * signatures instead would mistake the constant churn of a live chat list
 * for movement and keep swiping against an end that has already been
 * reached.
 */
export function measureListMovement(
  previousNodes: readonly UiNode[],
  currentNodes: readonly UiNode[],
): ListMovement {
  const previousTitles = extractRowTitles(previousNodes);
  const currentTitles = extractRowTitles(currentNodes);

  if (previousTitles.length === 0 || currentTitles.length === 0) {
    return {
      moved:
        visibleListSignature(previousNodes) !==
        visibleListSignature(currentNodes),
      commonTitles: 0,
      medianDy: null,
      rowHeight: null,
    };
  }

  const unmatchedByText = new Map<string, number[]>();
  currentTitles.forEach((title, index) => {
    const queue = unmatchedByText.get(title.normalized) ?? [];
    queue.push(index);
    unmatchedByText.set(title.normalized, queue);
  });

  const displacements: number[] = [];
  for (const title of previousTitles) {
    const queue = unmatchedByText.get(title.normalized);
    if (!queue || queue.length === 0) continue;
    const currentIndex = queue.shift()!;
    const current = currentTitles[currentIndex]!;
    displacements.push(current.bounds.y1 - title.bounds.y1);
  }

  if (displacements.length === 0) {
    // No title appears in both dumps, either because the list jumped a
    // full screen or because it did not move at all. The visible text
    // signature tells those apart, unlike assuming movement, which would
    // never let end detection advance on a list that fits one screen.
    return {
      moved:
        visibleListSignature(previousNodes) !==
        visibleListSignature(currentNodes),
      commonTitles: 0,
      medianDy: null,
      rowHeight: null,
    };
  }

  const medianDy = median(displacements);
  const rowHeight =
    estimateRowHeight(currentTitles) ?? estimateRowHeight(previousTitles);
  const movementThreshold =
    rowHeight === null ? 12 : Math.max(12, rowHeight * 2.5);
  return {
    moved: medianDy === null || Math.abs(medianDy) > movementThreshold,
    commonTitles: displacements.length,
    medianDy,
    rowHeight,
  };
}

export interface WhatsAppScreenAssessment {
  kind: "chat-list" | "other-whatsapp-screen" | "not-whatsapp";
  scrollableBounds: UiBounds | null;
  chatsTab: UiNode | null;
}

export const findChatsTabNode = (
  nodes: readonly UiNode[],
  screenHeight: number,
): UiNode | null => {
  let best: UiNode | null = null;
  for (const node of nodes) {
    const label = normalizeVisibleText(node.text || node.contentDesc);
    if (label !== "chats") continue;
    if (screenHeight > 0 && node.bounds.y1 < screenHeight * 0.6) continue;
    if (!best || node.bounds.y1 > best.bounds.y1) best = node;
  }
  return best;
};

/**
 * Tells a WhatsApp chat list apart from the rest of WhatsApp using only what
 * the hierarchy shows. A chat list is a WhatsApp screen with a large
 * scrollable container and no message composer at the bottom. A conversation
 * also scrolls, so the composer is the signal that swiping there would move
 * messages around instead of moving through the chat list.
 */
export function assessWhatsAppScreen(
  nodes: readonly UiNode[],
  screenHeight = 0,
): WhatsAppScreenAssessment {
  const isWhatsApp = nodes.some((node) => node.packageName === "com.whatsapp");
  const scrollableBounds = findScrollableBounds(nodes);
  const chatsTab = findChatsTabNode(nodes, screenHeight);
  if (!isWhatsApp) {
    return { kind: "not-whatsapp", scrollableBounds, chatsTab };
  }

  const hasMessageComposer = nodes.some((node) => {
    if (!node.className.includes("EditText")) return false;
    const label = normalizeVisibleText(node.text || node.contentDesc);
    return label === "message" || label.startsWith("message");
  });

  if (scrollableBounds && !hasMessageComposer) {
    return { kind: "chat-list", scrollableBounds, chatsTab };
  }
  return { kind: "other-whatsapp-screen", scrollableBounds, chatsTab };
}
