import { describe, expect, it } from "bun:test";
import pc from "picocolors";
import {
  AdbDeviceError,
  parseAdbDevices,
  parseScreenSize,
  resolveAdbDevice,
  type AdbRunner,
  type PhoneDriver,
  type ScrollDirection,
} from "../src/services/phone-device";
import {
  buildRankPickerChoices,
  MAX_HIGHLIGHTED_GROUPS_PER_PASS,
  runRankPhoneLocator,
  sortRanksForPhonePicker,
} from "../src/cli/phone-locator";
import {
  formatRankChoiceLabel,
  formatRankPosition,
  getScoreDisplayColor,
} from "../src/cli/room-manager";
import type { RoomGroupRank } from "../src/services/extractor";
import {
  findGroupsOnPhone,
  type BatchTargetResult,
  type FindGroupProgress,
} from "../src/services/phone-group-finder";
import {
  assessWhatsAppScreen,
  findVisibleGroup,
  findVisibleTargetRows,
  getSelectionState,
  measureListMovement,
  parseUiHierarchy,
  visibleListSignature,
  type UiNode,
} from "../src/services/ui-hierarchy";

const makeNode = (partial: Partial<UiNode>): UiNode => ({
  text: "",
  contentDesc: "",
  resourceId: "",
  className: "android.widget.TextView",
  packageName: "com.whatsapp",
  bounds: { x1: 0, y1: 0, x2: 100, y2: 40 },
  scrollable: false,
  clickable: false,
  selected: false,
  enabled: true,
  ...partial,
});

const chatListNodes = (visibleNames: string[]): UiNode[] => [
  makeNode({
    text: "Chats",
    className: "android.widget.TextView",
    bounds: { x1: 40, y1: 2280, x2: 160, y2: 2340 },
  }),
  makeNode({
    className: "androidx.recyclerview.widget.RecyclerView",
    resourceId: "com.whatsapp:id/chat_list",
    scrollable: true,
    bounds: { x1: 0, y1: 200, x2: 1080, y2: 2200 },
  }),
  ...visibleNames.map((name, idx) =>
    makeNode({
      text: name,
      resourceId: "com.whatsapp:id/conversations_row_contact_name",
      bounds: { x1: 200, y1: 220 + idx * 180, x2: 900, y2: 340 + idx * 180 },
    }),
  ),
];

class FakePhone implements PhoneDriver {
  names: string[];
  offset = 0;
  windowSize = 5;
  step = 3;
  onWhatsApp = true;
  launched = false;
  churnPreviews = false;
  private previewCounter = 0;
  taps: { x: number; y: number }[] = [];
  swipes = 0;
  selected = false;
  selectionCount = 0;
  missedPressesRemaining = 0;
  longPressPoints: { x: number; y: number }[] = [];
  backPresses = 0;

  constructor(names: string[], startOffset = 0) {
    this.names = names;
    this.offset = startOffset;
  }

  async getScreenSize() {
    return { width: 1080, height: 2400 };
  }

  async dumpHierarchy(): Promise<UiNode[]> {
    if (!this.onWhatsApp) {
      return [
        makeNode({
          text: "Home",
          packageName: "com.google.android.apps.nexuslauncher",
          bounds: { x1: 0, y1: 100, x2: 500, y2: 180 },
        }),
      ];
    }
    const visible = this.names.slice(
      this.offset,
      this.offset + this.windowSize,
    );
    const nodes = chatListNodes(visible);
    if (this.selected) {
      const count = Math.max(1, this.selectionCount);
      nodes.push(
        makeNode({
          resourceId: "com.whatsapp:id/action_mode_bar",
          className: "androidx.appcompat.widget.Toolbar",
          bounds: { x1: 0, y1: 40, x2: 1080, y2: 160 },
        }),
        makeNode({
          text: String(count),
          contentDesc: `${count} item${count === 1 ? "" : "s"} selected`,
          resourceId: "com.whatsapp:id/action_bar_title",
          bounds: { x1: 40, y1: 60, x2: 120, y2: 110 },
        }),
      );
    }
    if (this.churnPreviews) {
      this.previewCounter += 1;
      nodes.push(
        makeNode({
          text: `typing ${this.previewCounter}`,
          resourceId: "com.whatsapp:id/single_msg_tv",
          bounds: { x1: 200, y1: 300, x2: 700, y2: 340 },
        }),
      );
    }
    return nodes;
  }

  async swipe(
    direction: ScrollDirection,
    distanceFraction?: number,
  ): Promise<void> {
    this.swipes += 1;
    const rows =
      distanceFraction === undefined
        ? this.step
        : Math.max(1, Math.round(distanceFraction * 10));
    const maxOffset = Math.max(0, this.names.length - this.windowSize);
    if (direction === "forward") {
      this.offset = Math.min(maxOffset, this.offset + rows);
    } else {
      this.offset = Math.max(0, this.offset - rows);
    }
  }

  async longPress(point: { x: number; y: number }): Promise<void> {
    this.longPressPoints.push(point);
    if (this.missedPressesRemaining > 0) {
      this.missedPressesRemaining -= 1;
      return;
    }
    this.selectionCount += 1;
    this.selected = true;
  }

  async pressBack(): Promise<void> {
    this.backPresses += 1;
    this.selectionCount = 0;
    this.selected = false;
  }

  async tap(point: { x: number; y: number }): Promise<void> {
    this.taps.push(point);
  }

  async bringWhatsAppForward(): Promise<void> {
    this.onWhatsApp = true;
    this.launched = true;
  }
}

const noSleep = async (): Promise<void> => {};

const numberedNames = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);

describe("ui hierarchy parsing", () => {
  it("parses nodes, bounds, flags and entities from a uiautomator dump", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="Fish &amp; Chips Club" resource-id="com.whatsapp:id/title" class="android.widget.TextView" package="com.whatsapp" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="true" bounds="[12,34][560,98]"><node index="1" text="" resource-id="" class="androidx.recyclerview.widget.RecyclerView" package="com.whatsapp" content-desc="" clickable="false" enabled="true" scrollable="true" selected="false" bounds="[0,200][1080,2200]" /></node></hierarchy>`;
    const nodes = parseUiHierarchy(xml);
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.text).toBe("Fish & Chips Club");
    expect(nodes[0]?.bounds).toEqual({ x1: 12, y1: 34, x2: 560, y2: 98 });
    expect(nodes[0]?.selected).toBe(true);
    expect(nodes[1]?.scrollable).toBe(true);
    expect(nodes[1]?.className).toContain("RecyclerView");
  });

  it("throws a readable error when the dump has no hierarchy", () => {
    expect(() => parseUiHierarchy("UI hierchary dumped to: /dev/tty")).toThrow(
      "Could not read the phone screen hierarchy",
    );
  });
});

describe("visible group matching", () => {
  it("matches case and whitespace insensitively", () => {
    const nodes = chatListNodes(["Alpha   Tech Club", "Other Group"]);
    const match = findVisibleGroup(nodes, "alpha tech club");
    expect(match?.kind).toBe("exact");
    expect(match?.matchedText).toBe("Alpha   Tech Club");
  });

  it("matches a truncated long name by its visible prefix", () => {
    const nodes = chatListNodes(["Lagos Designers And Builders United…"]);
    const match = findVisibleGroup(
      nodes,
      "Lagos Designers And Builders United Forum",
    );
    expect(match?.kind).toBe("truncated");
  });

  it("does not match a shorter unrelated name", () => {
    const nodes = chatListNodes(["Alpha Club"]);
    expect(findVisibleGroup(nodes, "Alpha Club Remix")).toBeNull();
    expect(findVisibleGroup(nodes, "Beta Club")).toBeNull();
  });

  it("finds every visible target row from one dump", () => {
    const nodes = chatListNodes([
      "Alpha Club",
      "Beta Long Group Name That Is Truncated…",
      "Gamma Club",
    ]);
    const matches = findVisibleTargetRows(nodes, [
      "alpha club",
      "Beta Long Group Name That Is Truncated Here",
      "Missing Group",
    ]);
    expect(matches.map((m) => m.matchedText)).toEqual([
      "Alpha Club",
      "Beta Long Group Name That Is Truncated…",
    ]);
    expect(matches[1]?.kind).toBe("truncated");
  });

  it("reports no movement when only previews and typing labels churn", () => {
    const before = chatListNodes(["One", "Two", "Three"]);
    const after = [
      ...chatListNodes(["One", "Two", "Three"]),
      makeNode({
        text: "someone is typing...",
        resourceId: "com.whatsapp:id/single_msg_tv",
        bounds: { x1: 200, y1: 300, x2: 700, y2: 340 },
      }),
      makeNode({
        text: "05:52",
        resourceId: "com.whatsapp:id/conversations_row_date",
        bounds: { x1: 600, y1: 230, x2: 700, y2: 270 },
      }),
    ];
    const movement = measureListMovement(before, after);
    expect(movement.moved).toBe(false);
    expect(movement.medianDy).toBe(0);
  });

  it("treats a one row shift as reorder churn, not scrolling", () => {
    const before = chatListNodes(["One", "Two", "Three"]);
    // Two and Three each sit one row higher in the second dump, which is
    // what a new message promoting a chat to the top looks like.
    const shifted = measureListMovement(
      before,
      chatListNodes(["Two", "Three", "Four"]),
    );
    expect(shifted.moved).toBe(false);
    expect(shifted.commonTitles).toBe(2);
    expect(shifted.medianDy).toBe(-180);
    expect(shifted.rowHeight).toBe(180);
  });

  it("reports movement when the titles travel several rows", () => {
    const titleNode = (text: string, y1: number) =>
      makeNode({
        text,
        resourceId: "com.whatsapp:id/conversations_row_contact_name",
        bounds: { x1: 0, y1, x2: 100, y2: y1 + 100 },
      });
    const before = [
      titleNode("One", 220),
      titleNode("Two", 400),
      titleNode("Three", 580),
      titleNode("Four", 760),
    ];
    const after = [
      titleNode("Two", -140),
      titleNode("Three", 40),
      titleNode("Four", 220),
      titleNode("Five", 400),
    ];
    const moved = measureListMovement(before, after);
    expect(moved.moved).toBe(true);
    expect(moved.medianDy).toBe(-540);
  });

  it("builds a signature that only changes when the list moves", () => {
    const a = chatListNodes(["One", "Two", "Three"]);
    const b = chatListNodes(["Four", "Five", "Six"]);
    expect(visibleListSignature(a)).toBe(visibleListSignature(a));
    expect(visibleListSignature(a)).not.toBe(visibleListSignature(b));
  });
});

describe("WhatsApp screen assessment", () => {
  it("recognises a chat list and a conversation", () => {
    expect(assessWhatsAppScreen(chatListNodes(["One"])).kind).toBe("chat-list");

    const conversation = [
      makeNode({
        className: "androidx.recyclerview.widget.RecyclerView",
        scrollable: true,
        bounds: { x1: 0, y1: 100, x2: 1080, y2: 2000 },
      }),
      makeNode({
        text: "Message",
        className: "android.widget.EditText",
        bounds: { x1: 100, y1: 2100, x2: 900, y2: 2200 },
      }),
    ];
    expect(assessWhatsAppScreen(conversation).kind).toBe(
      "other-whatsapp-screen",
    );
  });
});

describe("selection state", () => {
  it("detects WhatsApp selection mode from the action bar", () => {
    const active = [
      makeNode({
        resourceId: "com.whatsapp:id/action_mode_bar",
        bounds: { x1: 0, y1: 40, x2: 1080, y2: 160 },
      }),
      makeNode({
        text: "1",
        contentDesc: "1 item selected",
        resourceId: "com.whatsapp:id/action_bar_title",
      }),
    ];
    expect(getSelectionState(active)).toEqual({
      active: true,
      label: "1 item selected",
      count: 1,
    });
    expect(getSelectionState(chatListNodes(["One"])).active).toBe(false);
  });
});

describe("adb helpers", () => {
  it("parses device listings", () => {
    const devices = parseAdbDevices(
      "List of devices attached\nemulator-5554\tdevice\nabc123\tunauthorized\n\n",
    );
    expect(devices).toEqual([
      { serial: "emulator-5554", state: "device" },
      { serial: "abc123", state: "unauthorized" },
    ]);
  });

  it("resolves a single ready device and rejects ambiguity", async () => {
    const runnerWith =
      (stdout: string): AdbRunner =>
      async () => ({ stdout, stderr: "", exitCode: 0 });

    const single = await resolveAdbDevice({
      runner: runnerWith("List of devices attached\nphone-1\tdevice\n"),
    });
    expect(single.serial).toBe("phone-1");

    await expect(
      resolveAdbDevice({
        runner: runnerWith("List of devices attached\n\n"),
      }),
    ).rejects.toMatchObject({ code: "no-device", recoverable: true });

    await expect(
      resolveAdbDevice({
        runner: runnerWith(
          "List of devices attached\nphone-1\tdevice\nphone-2\tdevice\n",
        ),
      }),
    ).rejects.toBeInstanceOf(AdbDeviceError);

    const picked = await resolveAdbDevice({
      serial: "phone-2",
      runner: runnerWith(
        "List of devices attached\nphone-1\tdevice\nphone-2\tdevice\n",
      ),
    });
    expect(picked.serial).toBe("phone-2");
  });

  it("prefers an override screen size", () => {
    expect(
      parseScreenSize("Physical size: 1080x2400\nOverride size: 720x1600\n"),
    ).toEqual({ width: 720, height: 1600 });
  });
});

describe("findGroupsOnPhone sweep", () => {
  it("highlights a target that is already on screen without swiping", async () => {
    const phone = new FakePhone(numberedNames("Group", 30));
    const result = await findGroupsOnPhone({
      targets: [{ id: "3", name: "Group 3" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(result.results[0]?.status).toBe("found");
    expect(result.swipes).toBe(0);
    expect(phone.longPressPoints).toHaveLength(1);
    expect(result.selectedCount).toBe(1);
  });

  it("reverses at the end to find a target above the start", async () => {
    const phone = new FakePhone(numberedNames("Group", 30), 20);
    const events: FindGroupProgress[] = [];
    const result = await findGroupsOnPhone({
      targets: [{ id: "2", name: "Group 2" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
      onProgress: (event) => events.push(event),
    });
    expect(result.results[0]?.status).toBe("found");
    expect(events.some((e) => e.type === "reversed")).toBe(true);
    expect(result.endHitCount).toBe(1);
  });

  it("stops after a smaller configured end hit limit", async () => {
    const phone = new FakePhone(numberedNames("Group", 30), 20);
    const result = await findGroupsOnPhone({
      targets: [{ id: "2", name: "Group 2" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
      maxEndHits: 1,
    });
    expect(result.results[0]?.status).toBe("not-found");
    expect(result.endHitCount).toBe(1);
  });

  it("stops at the swipe limit and reports the reason", async () => {
    const phone = new FakePhone(numberedNames("Group", 5000));
    const result = await findGroupsOnPhone({
      targets: [{ id: "4999", name: "Group 4999" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
      maxSwipes: 10,
    });
    expect(result.results[0]).toMatchObject({
      status: "limit-reached",
      reason: "max-swipes",
    });
    expect(result.swipes).toBe(10);
  });

  it("launches WhatsApp and taps Chats when the phone is somewhere else", async () => {
    const phone = new FakePhone(numberedNames("Group", 20));
    phone.onWhatsApp = false;
    const result = await findGroupsOnPhone({
      targets: [{ id: "8", name: "Group 8" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(phone.launched).toBe(true);
    expect(phone.taps.length).toBeGreaterThan(0);
    expect(result.results[0]?.status).toBe("found");
  });

  it("refuses to sweep a conversation screen", async () => {
    class ConversationPhone extends FakePhone {
      override async dumpHierarchy(): Promise<UiNode[]> {
        return [
          makeNode({
            className: "androidx.recyclerview.widget.RecyclerView",
            scrollable: true,
            bounds: { x1: 0, y1: 100, x2: 1080, y2: 2000 },
          }),
          makeNode({ text: "Hello there" }),
          makeNode({
            text: "Message",
            className: "android.widget.EditText",
            bounds: { x1: 100, y1: 2100, x2: 900, y2: 2200 },
          }),
        ];
      }
    }
    const phone = new ConversationPhone(numberedNames("Group", 10));
    await expect(
      findGroupsOnPhone({
        targets: [{ id: "2", name: "Group 2" }],
        driver: phone,
        sleep: noSleep,
        settleMs: 0,
      }),
    ).rejects.toThrow("not showing the WhatsApp chat list");
    expect(phone.swipes).toBe(0);
  });

  it("retries a press that did not take on fresh coordinates", async () => {
    const phone = new FakePhone(numberedNames("Group", 40));
    phone.missedPressesRemaining = 1;
    const result = await findGroupsOnPhone({
      targets: [{ id: "6", name: "Group 6" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(result.results[0]?.status).toBe("found");
    expect(phone.longPressPoints).toHaveLength(2);
    expect(result.selectedCount).toBe(1);
  });

  it("does not count a target whose presses never take", async () => {
    const phone = new FakePhone(numberedNames("Group", 20), 5);
    phone.missedPressesRemaining = 99;
    const result = await findGroupsOnPhone({
      targets: [{ id: "6", name: "Group 6" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(result.results[0]?.status).toBe("not-found");
    expect(phone.longPressPoints.length).toBeGreaterThan(1);
    expect(result.selectedCount).toBeNull();
  });

  it("highlights each target the moment it appears in one sweep", async () => {
    const phone = new FakePhone(numberedNames("Group", 40));
    const events: FindGroupProgress[] = [];
    const result = await findGroupsOnPhone({
      targets: [
        { id: "8", name: "Group 8" },
        { id: "20", name: "Group 20" },
        { id: "33", name: "Group 33" },
      ],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
      onProgress: (event) => events.push(event),
    });
    expect(result.results.map((r) => r.status)).toEqual([
      "found",
      "found",
      "found",
    ]);
    expect(
      events
        .filter((e) => e.type === "target-highlighted")
        .map((e) => (e.type === "target-highlighted" ? e.targetName : "")),
    ).toEqual(["Group 8", "Group 20", "Group 33"]);
    expect(phone.longPressPoints).toHaveLength(3);
    expect(result.selectedCount).toBe(3);
    expect(phone.selectionCount).toBe(3);
  });

  it("clears a pre-existing selection once, then accumulates", async () => {
    const phone = new FakePhone(numberedNames("Group", 40));
    phone.selected = true;
    phone.selectionCount = 2;
    const result = await findGroupsOnPhone({
      targets: [
        { id: "6", name: "Group 6" },
        { id: "9", name: "Group 9" },
      ],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(phone.backPresses).toBe(1);
    expect(result.selectedCount).toBe(2);
    expect(phone.selectionCount).toBe(2);
  });

  it("reports found and missing targets from the same sweep", async () => {
    const phone = new FakePhone(numberedNames("Group", 20), 5);
    const result = await findGroupsOnPhone({
      targets: [
        { id: "6", name: "Group 6" },
        { id: "99", name: "Missing Group" },
      ],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(result.results.map((r) => r.status)).toEqual(["found", "not-found"]);
    expect(result.endHitCount).toBe(4);
    expect(result.selectedCount).toBe(1);
    expect(phone.longPressPoints).toHaveLength(1);
  });

  it("stops pressing at the highlight cap", async () => {
    const phone = new FakePhone(numberedNames("Group", 40));
    const result = await findGroupsOnPhone({
      targets: [
        { id: "6", name: "Group 6" },
        { id: "9", name: "Group 9" },
        { id: "12", name: "Group 12" },
      ],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
      maxHighlights: 2,
    });
    expect(result.results.map((r) => r.status)).toEqual([
      "found",
      "found",
      "limit-reached",
    ]);
    expect(result.results[2]).toMatchObject({ reason: "highlight-cap" });
    expect(phone.longPressPoints).toHaveLength(2);
    expect(result.selectedCount).toBe(2);
  });

  it("waits for a partly visible row to become fully visible", async () => {
    class PartialBatchPhone extends FakePhone {
      centered = false;

      override async dumpHierarchy(): Promise<UiNode[]> {
        const nodes = await super.dumpHierarchy();
        if (!this.centered) {
          return nodes.map((node) =>
            node.text === "Group 5"
              ? { ...node, bounds: { x1: 200, y1: 2080, x2: 900, y2: 2320 } }
              : node,
          );
        }
        return nodes;
      }

      override async swipe(
        direction: ScrollDirection,
        distanceFraction?: number,
      ): Promise<void> {
        this.centered = true;
        await super.swipe(direction, distanceFraction);
      }
    }
    const phone = new PartialBatchPhone(numberedNames("Group", 20));
    const result = await findGroupsOnPhone({
      targets: [{ id: "5", name: "Group 5" }],
      driver: phone,
      sleep: noSleep,
      settleMs: 0,
    });
    expect(result.results[0]?.status).toBe("found");
    expect(phone.longPressPoints).toHaveLength(1);
    const point = phone.longPressPoints[0]!;
    expect(point.y).toBeGreaterThanOrEqual(200);
    expect(point.y).toBeLessThanOrEqual(2200);
  });
});

describe("rank phone picker ladder", () => {
  const makeRank = (
    subject: string,
    acceptanceScore: number,
    tenureDays: number | null,
    groupJidRowId = 1,
  ): RoomGroupRank => ({
    groupJidRowId,
    subject,
    totalMembers: 100,
    nigerianCount: 50,
    nigerianPercentage: 50,
    newMembers: 5,
    joinRatePerDay: 1,
    newNigerianCount: 2,
    newNigerianPercentage: 40,
    uniqueInviteLinks: 0,
    messagesPerDay: 3,
    effectiveMessagesPerDay: 3,
    spamShare: 0,
    acceptanceScore,
    tenureDays,
  });

  it("orders groups from the lowest score to the highest", () => {
    const ordered = sortRanksForPhonePicker([
      makeRank("High Group", 9.2, 30),
      makeRank("Low Group", 1.1, 30),
      makeRank("Mid Group", 5.5, 30),
    ]);
    expect(ordered.map((r) => r.subject)).toEqual([
      "Low Group",
      "Mid Group",
      "High Group",
    ]);
  });

  it("orders tied scores bottom-up so the table numbers never jump", () => {
    const big = { ...makeRank("Big Group", 5, 30), totalMembers: 300 };
    const small = { ...makeRank("Small Group", 5, 30), totalMembers: 30 };
    // The table breaks a tie by members, biggest first, so reading it from
    // the bottom up puts the smallest group first.
    expect(
      sortRanksForPhonePicker([big, small]).map((rank) => rank.subject),
    ).toEqual(["Small Group", "Big Group"]);
  });

  it("numbers groups with their row in the printed table, not their picker position", () => {
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    const ranks = [
      makeRank("High Group", 9.2, 30),
      makeRank("Low Group", 1.1, 30),
      makeRank("Mid Group", 5.5, 30),
    ];
    const choices = buildRankPickerChoices({
      ranks: sortRanksForPhonePicker(ranks),
      locatedGroupIds: new Set(),
      days: 30,
    });
    // The ladder still runs from the lowest score upward, but each number is
    // the row the group holds in the table, which sorts the best first.
    expect(
      choices.map((choice) => stripAnsi(choice.name).split(" ")[0]),
    ).toEqual(["#3", "#2", "#1"]);
  });

  it("puts the group tenure right after the picker number", () => {
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    expect(
      stripAnsi(formatRankChoiceLabel(makeRank("Old Group", 6.9, 30), 0, 30)),
    ).toContain("#1 30d Old Group");
    expect(
      stripAnsi(formatRankChoiceLabel(makeRank("New Group", 6.9, 0.4), 0, 30)),
    ).toContain("#1 <1d New Group");
    expect(
      stripAnsi(
        formatRankChoiceLabel(makeRank("Unknown Group", 6.9, null), 0, 30),
      ),
    ).toContain("#1 unknown Unknown Group");
  });

  it("colours picker numbers and scores with the table tier colours", () => {
    expect(getScoreDisplayColor(9.5)).toBe("green");
    expect(getScoreDisplayColor(7.5)).toBe("white");
    expect(getScoreDisplayColor(5)).toBe("yellow");
    expect(getScoreDisplayColor(1)).toBe("red");
    expect(getScoreDisplayColor(9.5, { provisional: true })).toBe("dim");

    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    const label = stripAnsi(
      formatRankChoiceLabel(makeRank("Low Group", 1.1, 30), 0, 30),
    );
    expect(label.startsWith("#1 30d Low Group")).toBe(true);
    expect(
      stripAnsi(formatRankPosition(makeRank("Low Group", 1.1, 30), 4, 30)),
    ).toBe("#5");
  });

  it("flags asterisked groups as provisional in the picker label", () => {
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

    const provisional = stripAnsi(
      formatRankChoiceLabel(makeRank("New Group", 6.9, 3), 0, 30),
    );
    expect(provisional).toContain("6.9*");
    expect(provisional).toContain("* provisional");

    const settled = stripAnsi(
      formatRankChoiceLabel(makeRank("Old Group", 6.9, 30), 1, 30),
    );
    expect(settled).toContain("6.9");
    expect(settled).not.toContain("* provisional");
    expect(settled).not.toContain("6.9*");
  });

  it("disables groups an earlier pass already located in the picker", () => {
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
    const choices = buildRankPickerChoices({
      ranks: [
        makeRank("Fresh Group", 2, 30, 1),
        makeRank("Located Group", 4, 30, 2),
      ],
      locatedGroupIds: new Set(["2"]),
      days: 30,
    });
    expect(choices[0]?.disabled).toBeUndefined();
    expect(choices[1]?.disabled).toBe("Already located");
    expect(stripAnsi(choices[1]?.name ?? "")).toContain("already located");
    // Located groups are struck through so a finished row reads as finished
    // at a glance; without colour support the dim suffix is the fallback.
    expect((choices[1]?.name ?? "").includes("\x1b[9m")).toBe(
      pc.isColorSupported,
    );
  });

  const runPassWithPicks = async (options: {
    batches: number[][];
    highlightedFor: (targetName: string) => boolean;
    relocate?: boolean;
  }): Promise<{ presses: number; logs: string }> => {
    const ranks = Array.from({ length: 12 }, (_, i) =>
      makeRank(`Group ${i + 1}`, i + 1, 30, 100 + i),
    );
    let presses = 0;
    let pickPosition = 0;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await runRankPhoneLocator({
        room: { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        ranks,
        days: 30,
        driver: new FakePhone(numberedNames("Group", 12)),
        relocate: options.relocate ?? false,
        findGroups: async (opts) => {
          const maxAttempts = opts.maxHighlights ?? Infinity;
          let attempts = 0;
          let highlightedSoFar = 0;
          const results: BatchTargetResult[] = opts.targets.map((target) => {
            if (attempts >= maxAttempts) {
              return {
                id: target.id,
                name: target.name,
                status: "limit-reached",
                reason: "highlight-cap",
              };
            }
            attempts += 1;
            presses += 1;
            const highlighted = options.highlightedFor(target.name);
            if (highlighted) {
              highlightedSoFar += 1;
              opts.onProgress?.({
                type: "target-highlighted",
                targetId: target.id,
                targetName: target.name,
                highlightedCount: highlightedSoFar,
                remainingCount: opts.targets.length - attempts,
                totalCount: opts.targets.length,
                swipes: 1,
              });
            }
            return {
              id: target.id,
              name: target.name,
              status: "found",
              highlighted,
              match: {
                node: makeNode({ text: target.name }),
                matchedText: target.name,
                kind: "exact" as const,
              },
              swipes: 1,
            };
          });
          return {
            results,
            swipes: 3,
            endsReached: [],
            endHitCount: 0,
            selectedCount: highlightedSoFar,
          };
        },
        pickNextIndices: async () => {
          const batch = options.batches[pickPosition];
          pickPosition += 1;
          if (batch === undefined) {
            throw new Error("picker called after the pass should have ended");
          }
          return batch;
        },
      });
    } finally {
      console.log = originalLog;
    }
    return {
      presses,
      logs: logs
        .join("\n")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), ""),
    };
  };

  it("ends the pass after ten distinct groups are highlighted", async () => {
    expect(MAX_HIGHLIGHTED_GROUPS_PER_PASS).toBe(10);
    const { presses, logs } = await runPassWithPicks({
      batches: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]],
      highlightedFor: () => true,
    });
    expect(presses).toBe(10);
    // The number is the group's row in the rank table, which is sorted the
    // other way round: the lowest score sits last.
    expect(logs).toContain('#12 ✅ Highlighted "Group 1"');
    expect(logs).toContain('#3 ✅ Highlighted "Group 10"');
    expect(logs).toContain("Highlighted 10 groups this sweep:");
    expect(logs).toContain("#3 Group 10");
    expect(logs).toContain("Highlight limit reached");
    expect(logs).toContain("10 groups brought onto your phone screen");
    expect(logs).toContain("10 highlighted");
  });

  it("does not spend the allowance on duplicates or failed highlights", async () => {
    const { presses, logs } = await runPassWithPicks({
      batches: [[0, 0, 1, 2]],
      highlightedFor: (targetName) => targetName !== "Group 2",
    });
    expect(presses).toBe(3);
    expect(logs).toContain("#11");
    expect(logs).toContain("highlight did not take");
    expect(logs).toContain("3 groups brought onto your phone screen");
    expect(logs).toContain("2 highlighted");
  });

  it("exits without seeking when nothing is checked", async () => {
    const { presses, logs } = await runPassWithPicks({
      batches: [[]],
      highlightedFor: () => true,
    });
    expect(presses).toBe(0);
    expect(logs).toContain("0 groups brought onto your phone screen");
    expect(logs).toContain("0 highlighted");
  });

  it("with relocate, picks more groups in later sweeps but never the same located group twice", async () => {
    const { presses, logs } = await runPassWithPicks({
      batches: [[0, 1], [0, 2], [1, 3], []],
      highlightedFor: () => true,
      relocate: true,
    });
    expect(presses).toBe(4);
    expect(logs.split('Highlighted "Group 1"')).toHaveLength(2);
    expect(logs).toContain("4 groups brought onto your phone screen");
    expect(logs).toContain("across 3 passes");
    expect(logs).toContain("4 highlighted");
  });

  it("with relocate, keeps picking after a pass that used all ten highlights", async () => {
    const { presses, logs } = await runPassWithPicks({
      batches: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [10, 11], []],
      highlightedFor: () => true,
      relocate: true,
    });
    expect(presses).toBe(12);
    expect(logs.split("Sweeping your phone once")).toHaveLength(3);
    expect(logs).toContain("Highlight limit reached");
    expect(logs).toContain("12 groups brought onto your phone screen");
    expect(logs).toContain("across 2 passes");
    expect(logs).toContain("12 highlighted");
  });
});
