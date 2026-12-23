import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { GroupSummary } from "../src/services/extractor";
import { resolveGroupLookup } from "../src/services/group-lookup";
import {
  recordScanProvenance,
  searchGroupHistory,
  searchOneoffGroups,
  type GroupHistoryItem,
  type IgnoredGroup,
  type Room,
} from "../src/services/wape-store";
import { applySyncSnapshot, createSyncSnapshot } from "../src/services/sync";

function makeCurrentGroup(
  overrides: Partial<GroupSummary> & { subject: string },
): GroupSummary {
  return {
    jidRowId: overrides.jidRowId ?? 101,
    jidString: overrides.jidString ?? "111111@g.us",
    subject: overrides.subject,
    groupType: overrides.groupType ?? 0,
    communityName: overrides.communityName ?? null,
    participantCount: overrides.participantCount ?? 10,
    isCommunityRoot: overrides.isCommunityRoot ?? false,
    isAnnouncement: overrides.isAnnouncement ?? false,
    isSubgroup: overrides.isSubgroup ?? false,
    isStandalone: overrides.isStandalone ?? true,
  };
}

function makeHistory(
  overrides: Partial<GroupHistoryItem> & { jid: string; subject: string },
): GroupHistoryItem {
  return {
    jid: overrides.jid,
    subject: overrides.subject,
    communityName: overrides.communityName ?? null,
    groupType: overrides.groupType ?? null,
    lastScannedAt: overrides.lastScannedAt ?? 1_700_000_000_000,
    ownLastScannedAt: overrides.ownLastScannedAt ?? 1_700_000_000_000,
    otherLastScannedAt: overrides.otherLastScannedAt ?? null,
    participantCount: overrides.participantCount ?? null,
    participantCountAt: overrides.participantCountAt ?? null,
    recordedContactCount: overrides.recordedContactCount ?? 0,
    sources: overrides.sources ?? [
      {
        type: "primary",
        label: "Primary Backup",
        scannedAt: 1_700_000_000_000,
      },
    ],
    hasOwnHistory: overrides.hasOwnHistory ?? true,
    hasOneoffHistory: overrides.hasOneoffHistory ?? false,
  };
}

function makeRoom(overrides: Partial<Room> & { id: string }): Room {
  return {
    id: overrides.id,
    groupIds: overrides.groupIds ?? [],
    groupJidRowIds: overrides.groupJidRowIds ?? overrides.groupIds ?? [],
    groupNames: overrides.groupNames ?? [],
    targetList: overrides.targetList ?? null,
    createdAt: overrides.createdAt ?? 1_600_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_600_000_000_000,
  };
}

const noRooms: Room[] = [];
const noIgnored: IgnoredGroup[] = [];

describe("resolveGroupLookup", () => {
  it("reports still-in with the current count and keeps the older scanned count", () => {
    const results = resolveGroupLookup({
      query: "alpha",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Tech",
          jidRowId: 201,
          jidString: "120363201@g.us",
          participantCount: 1234,
        }),
      ],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363201@g.us",
          subject: "Alpha Tech",
          participantCount: 1000,
          participantCountAt: 1_700_000_000_000,
          recordedContactCount: 40,
        }),
      ],
      rooms: [
        makeRoom({
          id: "gunner",
          groupIds: [201],
          groupNames: ["Alpha Tech"],
        }),
      ],
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("still-in");
    expect(results[0]?.currentParticipantCount).toBe(1234);
    expect(results[0]?.historicalParticipantCount).toBe(1000);
    expect(results[0]?.rooms).toEqual(["gunner"]);
  });

  it("reports left when the group is exited in the current backup", () => {
    const results = resolveGroupLookup({
      query: "Alpha Discussion",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Discussion Forum",
          jidRowId: 202,
          jidString: "120363202@g.us",
          participantCount: 15,
        }),
      ],
      exitedJidRowIds: [202],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("left");
    expect(results[0]?.inCurrentBackup).toBe(true);
    expect(results[0]?.isExitedInCurrentBackup).toBe(true);
    expect(results[0]?.currentParticipantCount).toBe(15);
  });

  it("reports left from own scan history when the group is gone from the backup", () => {
    const results = resolveGroupLookup({
      query: "old",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363203@g.us",
          subject: "Old Alpha Group",
          participantCount: 42,
          participantCountAt: 1_700_000_000_000,
          recordedContactCount: 3,
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("left");
    expect(results[0]?.inCurrentBackup).toBe(false);
    expect(results[0]?.historicalParticipantCount).toBe(42);
  });

  it("reports unknown from own history when the current backup could not be checked", () => {
    const results = resolveGroupLookup({
      query: "old",
      currentGroups: undefined,
      history: [
        makeHistory({
          jid: "120363203@g.us",
          subject: "Old Alpha Group",
          participantCount: 42,
          participantCountAt: 1_700_000_000_000,
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results[0]?.status).toBe("unknown");
    expect(results[0]?.historicalParticipantCount).toBe(42);
  });

  it("does not claim you left a group only seen in someone else's one-off scan", () => {
    const results = resolveGroupLookup({
      query: "client",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363204@g.us",
          subject: "Client Alpha Group",
          participantCount: 9,
          participantCountAt: 1_700_000_000_000,
          ownLastScannedAt: null,
          otherLastScannedAt: 1_700_000_000_000,
          hasOwnHistory: false,
          hasOneoffHistory: true,
          sources: [
            {
              type: "oneoff",
              label: "Alice Work Phone",
              scannedAt: 1_700_000_000_000,
            },
          ],
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("not-in-your-backup");
    expect(results[0]?.hasOwnHistory).toBe(false);
    expect(results[0]?.historySources[0]?.label).toBe("Alice Work Phone");
  });

  it("keeps duplicate names as separate groups and ranks exact matches first", () => {
    const results = resolveGroupLookup({
      query: "alpha",
      currentGroups: [
        makeCurrentGroup({
          subject: "Aardvark Alpha Club",
          jidRowId: 301,
          jidString: "120363301@g.us",
          participantCount: 5,
        }),
        makeCurrentGroup({
          subject: "Alpha",
          jidRowId: 302,
          jidString: "120363302@g.us",
          participantCount: 7,
        }),
        makeCurrentGroup({
          subject: "Alpha",
          jidRowId: 303,
          jidString: "120363303@g.us",
          participantCount: 99,
        }),
      ],
      exitedJidRowIds: [303],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results.map((r) => r.jidRowId)).toEqual([302, 301, 303]);
    expect(results[0]?.status).toBe("still-in");
    expect(results[1]?.status).toBe("still-in");
    expect(results[2]?.status).toBe("left");
    expect(results[2]?.currentParticipantCount).toBe(99);
  });

  it("surfaces room-only and ignored-only groups as left evidence", () => {
    const results = resolveGroupLookup({
      query: "alpha",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [],
      rooms: [
        makeRoom({
          id: "old-room",
          groupIds: ["120363999@g.us"],
          groupNames: ["Forgotten Alpha"],
          createdAt: 1_600_000_000_000,
        }),
      ],
      ignoredGroups: [
        {
          jid: "120363888@g.us",
          subject: "Ignored Alpha",
          communityName: null,
          ignoredAt: 1_650_000_000_000,
        },
      ],
    });

    expect(results).toHaveLength(2);
    const roomResult = results.find((r) => r.jid === "120363999@g.us");
    const ignoredResult = results.find((r) => r.jid === "120363888@g.us");
    expect(roomResult?.status).toBe("left");
    expect(roomResult?.rooms).toEqual(["old-room"]);
    expect(ignoredResult?.status).toBe("left");
    expect(ignoredResult?.ignoredAt).toBe(1_650_000_000_000);
  });

  it("keeps a community known from history when the current group reads standalone", () => {
    const results = resolveGroupLookup({
      query: "alpha sports",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Sports",
          jidRowId: 901,
          jidString: "120363901@g.us",
          communityName: null,
        }),
      ],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363901@g.us",
          subject: "Alpha Sports",
          communityName: "Alpha Community",
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.communityName).toBe("Alpha Community");
  });

  it("prefers the current community over one only seen in history", () => {
    const results = resolveGroupLookup({
      query: "alpha sports",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Sports",
          jidRowId: 902,
          jidString: "120363902@g.us",
          communityName: "New Alpha Community",
        }),
      ],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363902@g.us",
          subject: "Alpha Sports",
          communityName: "Old Alpha Community",
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results[0]?.communityName).toBe("New Alpha Community");
  });

  it("marks community root and announcement records as communities", () => {
    const root = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Community",
          jidRowId: 903,
          jidString: "120363903@g.us",
          communityName: "Alpha Community",
          groupType: 1,
          isCommunityRoot: true,
          isStandalone: false,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(root[0]?.isCommunity).toBe(true);
    expect(root[0]?.isAnnouncement).toBe(false);

    const announcement = resolveGroupLookup({
      query: "alpha announcements",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Announcements",
          jidRowId: 904,
          jidString: "120363904@g.us",
          communityName: "Alpha Community",
          groupType: 3,
          isAnnouncement: true,
          isStandalone: false,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(announcement[0]?.isCommunity).toBe(true);
    expect(announcement[0]?.subject).toBe("Alpha Community");
  });

  it("marks a community seen only in history", () => {
    const results = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363905@g.us",
          subject: "Alpha Community",
          communityName: "Alpha Community",
          groupType: 1,
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results[0]?.isCommunity).toBe(true);
  });

  it("collapses a matched community to one entry with the announcement count", () => {
    const results = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Community",
          jidRowId: 910,
          jidString: "120363910@g.us",
          communityName: "Alpha Community",
          groupType: 1,
          isCommunityRoot: true,
          isStandalone: false,
          participantCount: 5,
        }),
        makeCurrentGroup({
          subject: "Alpha Announcements",
          jidRowId: 911,
          jidString: "120363911@g.us",
          communityName: "Alpha Community",
          groupType: 3,
          isAnnouncement: true,
          isStandalone: false,
          participantCount: 500,
        }),
        makeCurrentGroup({
          subject: "Alpha Chat",
          jidRowId: 912,
          jidString: "120363912@g.us",
          communityName: "Alpha Community",
          groupType: 2,
          isSubgroup: true,
          isStandalone: false,
          participantCount: 450,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.subject).toBe("Alpha Community");
    expect(results[0]?.isCommunity).toBe(true);
    expect(results[0]?.currentParticipantCount).toBe(500);
  });

  it("keeps a group whose own name matches when its community also matches", () => {
    const results = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Community",
          jidRowId: 920,
          jidString: "120363920@g.us",
          communityName: "Alpha Community",
          groupType: 1,
          isCommunityRoot: true,
          isStandalone: false,
        }),
        makeCurrentGroup({
          subject: "Alpha Community Sports",
          jidRowId: 921,
          jidString: "120363921@g.us",
          communityName: "Alpha Community",
          groupType: 2,
          isSubgroup: true,
          isStandalone: false,
        }),
        makeCurrentGroup({
          subject: "Alpha Community Library",
          jidRowId: 922,
          jidString: "120363922@g.us",
          communityName: "Alpha Community",
          groupType: 2,
          isSubgroup: true,
          isStandalone: false,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results.map((r) => r.subject)).toEqual([
      "Alpha Community",
      "Alpha Community Library",
      "Alpha Community Sports",
    ]);
  });

  it("does not expand a community match into its member groups", () => {
    const results = resolveGroupLookup({
      query: "alpha",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Community",
          jidRowId: 930,
          jidString: "120363930@g.us",
          communityName: "Alpha Community",
          groupType: 1,
          isCommunityRoot: true,
          isStandalone: false,
        }),
        makeCurrentGroup({
          subject: "Unrelated Chat",
          jidRowId: 931,
          jidString: "120363931@g.us",
          communityName: "Alpha Community",
          groupType: 2,
          isSubgroup: true,
          isStandalone: false,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results.map((r) => r.subject)).toEqual(["Alpha Community"]);
  });

  it("does not create a community entry from member groups alone", () => {
    const results = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [
        makeCurrentGroup({
          subject: "Some Alpha Chat",
          jidRowId: 940,
          jidString: "120363940@g.us",
          communityName: "Alpha Community",
          groupType: 2,
          isSubgroup: true,
          isStandalone: false,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toEqual([]);
  });

  it("takes a community's count from its announcement, never its root", () => {
    const results = resolveGroupLookup({
      query: "alpha community",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363941@g.us",
          subject: "Alpha Community",
          communityName: "Alpha Community",
          groupType: 1,
          participantCount: 3,
          sources: [
            {
              type: "primary",
              label: "Primary Backup",
              scannedAt: 1_700_000_000_000,
              participantCount: 3,
            },
          ],
        }),
        makeHistory({
          jid: "120363942@g.us",
          subject: "ANNOUNCEMENTS",
          communityName: "Alpha Community",
          groupType: 3,
          participantCount: 500,
          sources: [
            {
              type: "primary",
              label: "Primary Backup",
              scannedAt: 1_700_000_000_001,
              participantCount: 500,
            },
          ],
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.historicalParticipantCount).toBe(500);
    expect(results[0]?.historySources[0]?.participantCount).toBe(500);
  });

  it("gives a room-only match the community known for its JID", () => {
    const results = resolveGroupLookup({
      query: "old alpha tech",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Tech",
          jidRowId: 950,
          jidString: "120363950@g.us",
          communityName: "Alpha Community",
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: [
        makeRoom({
          id: "old-room",
          groupIds: ["120363950@g.us"],
          groupNames: ["Old Alpha Tech"],
        }),
      ],
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.subject).toBe("Old Alpha Tech");
    expect(results[0]?.communityName).toBe("Alpha Community");
  });

  it("matches regardless of typed case and extra spaces", () => {
    const results = resolveGroupLookup({
      query: "  ALPHA   TECH ",
      currentGroups: [
        makeCurrentGroup({
          subject: "alpha tech",
          jidRowId: 601,
          jidString: "120363601@g.us",
          participantCount: 4,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: [
        makeRoom({
          id: "old-room",
          groupIds: ["120363602@g.us"],
          groupNames: ["Forgotten Alpha Tech Group"],
        }),
      ],
      ignoredGroups: noIgnored,
    });

    expect(results.map((r) => r.subject)).toContain("alpha tech");
    expect(results[0]?.status).toBe("still-in");

    const roomOnly = resolveGroupLookup({
      query: "FORGOTTEN",
      currentGroups: [],
      exitedJidRowIds: [],
      history: [],
      rooms: [
        makeRoom({
          id: "old-room",
          groupIds: ["120363602@g.us"],
          groupNames: ["Forgotten Alpha"],
        }),
      ],
      ignoredGroups: noIgnored,
    });
    expect(roomOnly).toHaveLength(1);
    expect(roomOnly[0]?.status).toBe("left");
  });

  it("reports unknown for a current chat with no recorded participants", () => {
    const results = resolveGroupLookup({
      query: "empty alpha",
      currentGroups: [
        makeCurrentGroup({
          subject: "Empty Alpha Group",
          jidRowId: 801,
          jidString: "120363801@g.us",
          participantCount: 0,
        }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("unknown");
    expect(results[0]?.inCurrentBackup).toBe(true);
    expect(results[0]?.currentParticipantCount).toBe(0);
  });

  it("matches only a contiguous phrase, not scattered words", () => {
    const current = [
      makeCurrentGroup({
        subject: "Alpha Tech Club",
        jidRowId: 701,
        jidString: "120363701@g.us",
        participantCount: 8,
      }),
      makeCurrentGroup({
        subject: "Alpha Beta Tech",
        jidRowId: 702,
        jidString: "120363702@g.us",
        participantCount: 6,
      }),
      makeCurrentGroup({
        subject: "AKWA - IBOM STATE FREE CONTACTS",
        jidRowId: 703,
        jidString: "120363703@g.us",
        participantCount: 267,
      }),
    ];

    // A skipped middle word does not match, even though both words appear.
    const skippedMiddle = resolveGroupLookup({
      query: "alpha club",
      currentGroups: current,
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(skippedMiddle).toEqual([]);

    // Reversed word order does not match either.
    const reversed = resolveGroupLookup({
      query: "club tech alpha",
      currentGroups: current,
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(reversed).toEqual([]);

    // Words separated by other words do not match the phrase.
    const separated = resolveGroupLookup({
      query: "ibom contact",
      currentGroups: current,
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(separated).toEqual([]);

    // A contiguous phrase matches, and only the group containing it.
    const phrase = resolveGroupLookup({
      query: "alpha tech",
      currentGroups: current,
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(phrase.map((r) => r.subject)).toEqual(["Alpha Tech Club"]);

    const missingWord = resolveGroupLookup({
      query: "alpha missing",
      currentGroups: current,
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });
    expect(missingWord).toEqual([]);
  });

  it("treats a checked one-off backup as its owner's membership, not yours", () => {
    const results = resolveGroupLookup({
      query: "alpha",
      checkedBackupKind: "adhoc",
      currentGroups: [
        makeCurrentGroup({
          subject: "Alpha Tech",
          jidRowId: 501,
          jidString: "120363501@g.us",
          participantCount: 12,
        }),
      ],
      exitedJidRowIds: [],
      history: [
        makeHistory({
          jid: "120363502@g.us",
          subject: "Alpha Heritage",
          participantCount: 42,
          participantCountAt: 1_700_000_000_000,
        }),
      ],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results.map((r) => r.subject)).toEqual([
      "Alpha Tech",
      "Alpha Heritage",
    ]);
    expect(results[0]?.status).toBe("still-in");
    // Absence from the one-off backup must not turn your own history into "left".
    expect(results[1]?.status).toBe("not-in-your-backup");
    expect(results[1]?.historicalParticipantCount).toBe(42);
  });

  it("returns no results when nothing matches anywhere", () => {
    const results = resolveGroupLookup({
      query: "nonexistent",
      currentGroups: [
        makeCurrentGroup({ subject: "Alpha Tech", participantCount: 3 }),
      ],
      exitedJidRowIds: [],
      history: [],
      rooms: noRooms,
      ignoredGroups: noIgnored,
    });

    expect(results).toEqual([]);
  });
});

describe("searchGroupHistory", () => {
  let homeDir = "";
  let previousHome = "";

  beforeEach(() => {
    previousHome = process.env.WAPE_HOME ?? "";
    homeDir = mkdtempSync(join(tmpdir(), "wape-lookup-test-"));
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

  it("aggregates primary and one-off scans with the latest recorded member count", async () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363401@g.us",
          subject: "Alpha Tech",
          communityName: null,
          phones: ["08011111111", "08022222222"],
          participantCount: 100,
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      groups: [
        {
          jid: "120363401@g.us",
          subject: "Alpha Tech",
          communityName: null,
          phones: ["08022222222", "08033333333"],
          participantCount: 120,
        },
      ],
    });

    const results = searchGroupHistory("alpha");

    expect(results).toHaveLength(1);
    expect(results[0]?.participantCount).toBe(120);
    expect(results[0]?.recordedContactCount).toBe(3);
    expect(results[0]?.hasOwnHistory).toBe(true);
    expect(results[0]?.hasOneoffHistory).toBe(true);
    expect(results[0]?.ownLastScannedAt).not.toBeNull();
    expect(results[0]?.otherLastScannedAt).not.toBeNull();
    expect(
      (results[0]?.otherLastScannedAt ?? 0) >
        (results[0]?.ownLastScannedAt ?? 0),
    ).toBe(true);

    const ownSource = results[0]?.sources.find((s) => s.type === "primary");
    const otherSource = results[0]?.sources.find((s) => s.type === "oneoff");
    expect(ownSource?.participantCount).toBe(100);
    expect(otherSource?.participantCount).toBe(120);
    expect(ownSource?.recordedContactCount).toBe(2);
    expect(otherSource?.recordedContactCount).toBe(2);
    expect(otherSource?.participantCountAt).not.toBeNull();
  });

  it("keeps the last known community when a later scan records none", async () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363410@g.us",
          subject: "Community Alpha",
          communityName: "Alpha Community",
          phones: ["08011111111"],
          participantCount: 10,
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      groups: [
        {
          jid: "120363410@g.us",
          subject: "Community Alpha",
          communityName: null,
          phones: ["08022222222"],
          participantCount: 12,
        },
      ],
    });

    const results = searchGroupHistory("community alpha");
    expect(results).toHaveLength(1);
    expect(results[0]?.communityName).toBe("Alpha Community");
  });

  it("keeps the community when a renamed group's matching scan has none", async () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363411@g.us",
          subject: "Old Alpha",
          communityName: "Alpha Community",
          phones: ["08011111111"],
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      groups: [
        {
          jid: "120363411@g.us",
          subject: "Beta Club",
          communityName: null,
          phones: ["08022222222"],
        },
      ],
    });

    const results = searchGroupHistory("beta");
    expect(results).toHaveLength(1);
    expect(results[0]?.communityName).toBe("Alpha Community");
  });

  it("keeps the group type recorded for a community", () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363412@g.us",
          subject: "Alpha Announcements",
          communityName: "Alpha Community",
          groupType: 3,
          phones: ["08011111111"],
        },
      ],
    });

    const results = searchGroupHistory("alpha announcements");
    expect(results).toHaveLength(1);
    expect(results[0]?.groupType).toBe(3);
  });

  it("does not match a group when the typed words are split with its community", () => {
    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      groups: [
        {
          jid: "120363413@g.us",
          subject: "SCHOLARSHIPS || OPPORTUNITY UPDATES",
          communityName: "NACOS UNIUYO CHAPTER",
          groupType: 0,
          phones: ["08011111111"],
        },
        {
          jid: "120363414@g.us",
          subject: "ANNOUNCEMENTS",
          communityName: "NACOS UNIUYO CHAPTER",
          groupType: 3,
          phones: ["08022222222"],
        },
      ],
    });

    expect(searchGroupHistory("uniuyo updates")).toEqual([]);
    expect(searchGroupHistory("opportunity updates")).toHaveLength(1);
    // A community record still matches by its community name.
    expect(searchGroupHistory("nacos uniuyo")).toHaveLength(1);
  });

  it("leaves the member count null for scans recorded before counts were stored", () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363402@g.us",
          subject: "Legacy Alpha Group",
          communityName: null,
          phones: ["08011111111"],
        },
      ],
    });

    const results = searchGroupHistory("legacy");

    expect(results).toHaveLength(1);
    expect(results[0]?.participantCount).toBeNull();
    expect(results[0]?.recordedContactCount).toBe(1);
    expect(results[0]?.sources[0]?.participantCount).toBeNull();
    expect(results[0]?.sources[0]?.recordedContactCount).toBe(1);
    expect(searchGroupHistory("does-not-exist")).toEqual([]);
  });

  it("matches group names case-insensitively, including non-ASCII letters", () => {
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      groups: [
        {
          jid: "120363777@g.us",
          subject: "Émile Älpha Club",
          communityName: null,
          phones: ["08011111111"],
          participantCount: 33,
        },
      ],
    });
    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      groups: [
        {
          jid: "120363778@g.us",
          subject: "Émile Älpha Forum",
          communityName: null,
          phones: ["08022222222"],
          participantCount: 7,
        },
      ],
    });

    expect(
      searchGroupHistory("émile älpha")
        .map((g) => g.jid)
        .sort(),
    ).toEqual(["120363777@g.us", "120363778@g.us"].sort());
    expect(searchGroupHistory("ÉMILE")).toHaveLength(2);
    expect(searchGroupHistory("  émILE   ÄLPHA   CLUB ")).toHaveLength(1);
    expect(searchOneoffGroups("émile").map((g) => g.jid)).toEqual([
      "120363778@g.us",
    ]);
    expect(searchOneoffGroups("ÉMILE ÄLPHA FORUM")).toHaveLength(1);

    // The typed words must appear as one contiguous phrase, in order.
    expect(searchGroupHistory("club émile")).toHaveLength(0);
    expect(searchGroupHistory("émile club")).toHaveLength(0);
    expect(searchGroupHistory("älpha club")).toHaveLength(1);
    expect(searchGroupHistory("club missingword")).toHaveLength(0);
    expect(searchOneoffGroups("forum émile")).toHaveLength(1);
  });

  it("syncs participant counts and keeps the newest count on merge", async () => {
    const dirA = homeDir;
    const dirB = mkdtempSync(join(tmpdir(), "wape-lookup-sync-b-"));

    try {
      process.env.WAPE_HOME = dirA;
      recordScanProvenance({
        type: "oneoff",
        label: "Client A",
        groups: [
          {
            jid: "120363403@g.us",
            subject: "Shared Alpha Group",
            communityName: null,
            phones: ["08011111111"],
            participantCount: 50,
          },
        ],
      });
      const snapshotA = createSyncSnapshot();

      process.env.WAPE_HOME = dirB;
      applySyncSnapshot(snapshotA);
      expect(searchGroupHistory("shared")?.[0]?.participantCount).toBe(50);

      await new Promise((resolve) => setTimeout(resolve, 10));

      recordScanProvenance({
        type: "oneoff",
        label: "Client A",
        groups: [
          {
            jid: "120363403@g.us",
            subject: "Shared Alpha Group",
            communityName: null,
            phones: ["08011111111"],
            participantCount: 70,
          },
        ],
      });

      // The older snapshot must not overwrite the newer count on device B.
      applySyncSnapshot(snapshotA);
      expect(searchGroupHistory("shared")?.[0]?.participantCount).toBe(70);

      const snapshotB = createSyncSnapshot();
      process.env.WAPE_HOME = dirA;
      applySyncSnapshot(snapshotB);
      expect(searchGroupHistory("shared")?.[0]?.participantCount).toBe(70);
    } finally {
      process.env.WAPE_HOME = dirA;
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe("fetchAllGroups includeZeroParticipants", () => {
  it("can include chats with no recorded participants for lookup", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { fetchAllGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER UNIQUE, subject TEXT, group_type INTEGER, hidden INTEGER, archived INTEGER, participation_status INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER NOT NULL, from_me INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE message_system_with_group_nodes (message_row_id INTEGER PRIMARY KEY, group_jid_row_id INTEGER, group_node_type INTEGER, group_subject TEXT, version INTEGER);
    `);
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (1, '2348011111111', 's.whatsapp.net')`,
    );
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (1, 300, 'Empty Alpha Group', 0)`,
    );
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (2, 301, 'Normal Alpha Group', 0)`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (301, 1)`,
    );

    const db = drizzle({ client: sqlite, schema });

    const defaultGroups = await fetchAllGroups(db);
    expect(defaultGroups.map((g) => g.subject)).toEqual(["Normal Alpha Group"]);

    const lookupGroups = await fetchAllGroups(db, {
      includeZeroParticipants: true,
    });
    const empty = lookupGroups.find((g) => g.subject === "Empty Alpha Group");
    expect(empty?.participantCount).toBe(0);
  });
});
