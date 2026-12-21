import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  addMonitoredContacts,
  checkMonitoredContacts,
  getMonitoredContacts,
  removeMonitoredContacts,
} from "../src/services/monitor";
import { applySyncSnapshot, createSyncSnapshot } from "../src/services/sync";
import { recordScanProvenance } from "../src/services/wape-store";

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
