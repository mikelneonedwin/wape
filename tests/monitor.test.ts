import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  addMonitoredContactRooms,
  addMonitoredContacts,
  checkMonitoredContacts,
  getMonitoredContacts,
  removeMonitoredContactRooms,
  removeMonitoredContacts,
} from "../src/services/monitor";
import { applySyncSnapshot, createSyncSnapshot } from "../src/services/sync";
import { recordScanProvenance, saveRoom } from "../src/services/wape-store";

let homeDir = "";
let previousHome = "";

function recordSource(
  groups: { jid: string; subject: string; phones: string[] }[],
  options?: { type?: "primary" | "oneoff"; label?: string },
) {
  recordScanProvenance({
    type: options?.type ?? "primary",
    label: options?.label ?? "Primary Backup",
    groups: groups.map((group) => ({
      ...group,
      communityName: null,
    })),
  });
}

beforeEach(() => {
  previousHome = process.env.WAPE_HOME ?? "";
  homeDir = mkdtempSync(join(tmpdir(), "wape-monitor-test-"));
  process.env.WAPE_HOME = homeDir;
});

afterEach(() => {
  if (previousHome) {
    process.env.WAPE_HOME = previousHome;
  } else {
    delete process.env.WAPE_HOME;
  }
  rmSync(homeDir, { recursive: true, force: true });
});

describe("monitored contacts", () => {
  it("normalizes numbers, skips duplicates, and persists monitors", () => {
    const added = addMonitoredContacts([
      "08012345678",
      "+2348098765432",
      "not-a-number",
      "08012345678",
    ]);

    expect(added.added).toEqual(["+2348012345678", "+2348098765432"]);
    expect(added.invalid).toEqual(["not-a-number"]);
    expect(getMonitoredContacts().map((monitor) => monitor.phone)).toEqual([
      "+2348012345678",
      "+2348098765432",
    ]);

    const removed = removeMonitoredContacts(["08012345678", "08011112222"]);
    expect(removed.removed).toEqual(["+2348012345678"]);
    expect(removed.notMonitored).toEqual(["+2348011112222"]);
    expect(getMonitoredContacts().map((monitor) => monitor.phone)).toEqual([
      "+2348098765432",
    ]);
  });

  it("forgets history on removal so re-adding starts fresh", () => {
    addMonitoredContacts(["08012345678"]);
    checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: ["08012345678"] },
    ]);
    removeMonitoredContacts(["08012345678"]);

    const reAdded = addMonitoredContacts(["08012345678"]);
    expect(reAdded.baselineCounts.get("+2348012345678")).toBe(0);
    expect(
      checkMonitoredContacts([
        { jid: "111@g.us", subject: "Alpha", phones: ["08012345678"] },
      ]),
    ).toHaveLength(1);
  });

  it("baselines groups already known from earlier scans", () => {
    recordSource([
      { jid: "111@g.us", subject: "Alpha", phones: ["08012345678"] },
    ]);

    const added = addMonitoredContacts(["08012345678"]);
    expect(added.added).toEqual(["+2348012345678"]);
    expect(added.baselineCounts.get("+2348012345678")).toBe(1);

    const alerts = checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: ["+2348012345678"] },
    ]);
    expect(alerts).toEqual([]);
  });

  it("alerts once per contact-group pair and ignores unmonitored contacts", () => {
    addMonitoredContacts(["08012345678"]);

    const first = checkMonitoredContacts([
      {
        jid: "111@g.us",
        subject: "Alpha",
        phones: ["+2348012345678", "+2348099999999"],
      },
    ]);
    expect(first).toEqual([
      { phone: "+2348012345678", groupJid: "111@g.us", groupSubject: "Alpha" },
    ]);

    const second = checkMonitoredContacts([
      {
        jid: "111@g.us",
        subject: "Alpha renamed",
        phones: ["+2348012345678"],
      },
    ]);
    expect(second).toEqual([]);
  });

  it("does not alert for a group already recorded in one-off provenance", () => {
    addMonitoredContacts(["08012345678"]);
    recordSource(
      [{ jid: "222@g.us", subject: "Beta", phones: ["08012345678"] }],
      { type: "oneoff", label: "Client Phone" },
    );

    const alerts = checkMonitoredContacts([
      { jid: "222@g.us", subject: "Beta", phones: ["08012345678"] },
    ]);
    expect(alerts).toEqual([]);
  });

  it("carries monitors and sightings through a sync snapshot", () => {
    const otherDir = mkdtempSync(join(tmpdir(), "wape-monitor-sync-test-"));
    try {
      addMonitoredContacts(["08012345678"]);
      checkMonitoredContacts([
        { jid: "111@g.us", subject: "Alpha", phones: ["08012345678"] },
      ]);
      const snapshot = createSyncSnapshot();

      process.env.WAPE_HOME = otherDir;
      const applied = applySyncSnapshot(snapshot);

      expect(applied.received.monitoredContacts).toBe(1);
      expect(applied.received.monitorSightings).toBe(1);
      expect(getMonitoredContacts()).toEqual([
        expect.objectContaining({
          phone: "+2348012345678",
          knownGroupCount: 1,
        }),
      ]);
      expect(
        checkMonitoredContacts([
          { jid: "111@g.us", subject: "Alpha", phones: ["08012345678"] },
        ]),
      ).toEqual([]);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

describe("per-contact monitor room filters", () => {
  const phoneA = "08012345678";
  const phoneB = "08098765432";
  const normalizedA = "+2348012345678";
  const normalizedB = "+2348098765432";

  function saveMonitorRoom(id: string, groupIds: (string | number)[]) {
    saveRoom({
      id,
      groupIds,
      groupNames: groupIds.map(String),
      createdAt: 1,
      updatedAt: 1,
    });
  }

  function monitoredRooms(): Map<string, string[]> {
    return new Map(
      getMonitoredContacts().map((monitor) => [monitor.phone, monitor.roomIds]),
    );
  }

  it("keeps alerting for every new group when no contact has a room", () => {
    addMonitoredContacts([phoneA]);

    const alerts = checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: [phoneA] },
      { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
    ]);
    expect(alerts.map((alert) => alert.groupJid)).toEqual([
      "111@g.us",
      "222@g.us",
    ]);
  });

  it("applies rooms only to the contacts they are set on", () => {
    saveMonitorRoom("room-a", ["111@g.us"]);
    addMonitoredContacts([phoneA, phoneB]);
    addMonitoredContactRooms([phoneA], ["room-a"]);

    const alerts = checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: [phoneA, phoneB] },
      { jid: "222@g.us", subject: "Beta", phones: [phoneA, phoneB] },
    ]);
    expect(alerts.map((alert) => `${alert.phone}:${alert.groupJid}`)).toEqual([
      `${normalizedA}:111@g.us`,
      `${normalizedB}:111@g.us`,
      `${normalizedB}:222@g.us`,
    ]);
  });

  it("alerts when a group belongs to any of a contact's rooms", () => {
    saveMonitorRoom("room-a", ["111@g.us"]);
    saveMonitorRoom("room-b", ["222@g.us"]);
    addMonitoredContacts([phoneA]);
    addMonitoredContactRooms([phoneA], ["room-a", "room-b"]);

    const alerts = checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: [phoneA] },
      { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
      { jid: "333@g.us", subject: "Gamma", phones: [phoneA] },
    ]);
    expect(alerts.map((alert) => alert.groupJid)).toEqual([
      "111@g.us",
      "222@g.us",
    ]);
    expect(monitoredRooms().get(normalizedA)).toEqual(["room-a", "room-b"]);
  });

  it("matches room groups stored as JIDs or backup row IDs", () => {
    saveMonitorRoom("room-a", ["111@g.us", 1270]);
    addMonitoredContacts([phoneA]);
    addMonitoredContactRooms([phoneA], ["room-a"]);

    const alerts = checkMonitoredContacts([
      { jid: "111@g.us", subject: "Alpha", phones: [phoneA] },
      {
        jid: "120363000000000000@g.us",
        rowId: 1270,
        subject: "Beta",
        phones: [phoneA],
      },
      { jid: "333@g.us", subject: "Gamma", phones: [phoneA] },
    ]);
    expect(alerts.map((alert) => alert.groupJid)).toEqual([
      "111@g.us",
      "120363000000000000@g.us",
    ]);
  });

  it("suppresses sightings outside every room without marking them seen", () => {
    saveMonitorRoom("room-a", ["111@g.us"]);
    saveMonitorRoom("room-b", ["222@g.us"]);
    addMonitoredContacts([phoneA]);
    addMonitoredContactRooms([phoneA], ["room-a"]);

    expect(
      checkMonitoredContacts([
        { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
      ]),
    ).toEqual([]);
    expect(getMonitoredContacts()[0]?.knownGroupCount).toBe(0);

    addMonitoredContactRooms([phoneA], ["room-b"]);
    expect(
      checkMonitoredContacts([
        { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
      ]),
    ).toHaveLength(1);
  });

  it("alerts after a room change even when a suppressed scan recorded provenance", () => {
    saveMonitorRoom("room-a", ["111@g.us"]);
    saveMonitorRoom("room-b", ["222@g.us"]);
    addMonitoredContacts([phoneA], { roomIds: ["room-a"] });
    recordSource([{ jid: "222@g.us", subject: "Beta", phones: [phoneA] }], {
      type: "oneoff",
      label: "Client Phone",
    });

    expect(
      checkMonitoredContacts([
        { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
      ]),
    ).toEqual([]);

    addMonitoredContactRooms([phoneA], ["room-b"]);
    expect(
      checkMonitoredContacts([
        { jid: "222@g.us", subject: "Beta", phones: [phoneA] },
      ]),
    ).toHaveLength(1);
  });

  it("removes one room or every room for specific contacts", () => {
    saveMonitorRoom("room-a", ["111@g.us"]);
    saveMonitorRoom("room-b", ["222@g.us"]);
    addMonitoredContacts([phoneA, phoneB]);
    addMonitoredContactRooms([phoneA, phoneB], ["room-a", "room-b"]);

    const removedOne = removeMonitoredContactRooms([phoneA], ["room-a"]);
    expect(removedOne.changed).toEqual([normalizedA]);
    expect(monitoredRooms().get(normalizedA)).toEqual(["room-b"]);
    expect(monitoredRooms().get(normalizedB)).toEqual(["room-a", "room-b"]);

    const cleared = removeMonitoredContactRooms([phoneA], null);
    expect(cleared.changed).toEqual([normalizedA]);
    expect(monitoredRooms().get(normalizedA)).toEqual([]);
    expect(monitoredRooms().get(normalizedB)).toEqual(["room-a", "room-b"]);

    const unchanged = removeMonitoredContactRooms([phoneA], ["room-a"]);
    expect(unchanged.unchanged).toEqual([normalizedA]);
  });

  it("adds multiple contacts with multiple rooms and unions later rooms", () => {
    const first = addMonitoredContacts([phoneA, phoneB], {
      roomIds: ["room-b", "room-a", "room-a"],
    });
    expect(first.contactRooms.get(normalizedA)).toEqual(["room-a", "room-b"]);
    expect(first.contactRooms.get(normalizedB)).toEqual(["room-a", "room-b"]);

    const second = addMonitoredContacts([phoneA], { roomIds: ["room-c"] });
    expect(second.alreadyMonitored).toEqual([normalizedA]);
    expect(second.contactRooms.get(normalizedA)).toEqual([
      "room-a",
      "room-b",
      "room-c",
    ]);
  });

  it("carries per-contact room filters through a sync snapshot", () => {
    const otherDir = mkdtempSync(
      join(tmpdir(), "wape-monitor-room-sync-test-"),
    );
    try {
      addMonitoredContacts([phoneA]);
      addMonitoredContactRooms([phoneA], ["room-a", "room-b"]);
      const snapshot = createSyncSnapshot();

      process.env.WAPE_HOME = otherDir;
      const applied = applySyncSnapshot(snapshot);

      expect(applied.received.monitoredContacts).toBe(1);
      expect(getMonitoredContacts()).toEqual([
        expect.objectContaining({
          phone: normalizedA,
          roomIds: ["room-a", "room-b"],
        }),
      ]);

      removeMonitoredContactRooms([phoneA], null);
      const clearedSnapshot = createSyncSnapshot();
      process.env.WAPE_HOME = homeDir;
      const clearedApply = applySyncSnapshot(clearedSnapshot);

      expect(clearedApply.received.monitoredContacts).toBe(1);
      expect(getMonitoredContacts()[0]?.roomIds).toEqual([]);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});
