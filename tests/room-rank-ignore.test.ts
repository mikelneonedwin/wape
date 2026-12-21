import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { partitionRoomRanksByIgnores } from "../src/cli/room-manager";
import type { RoomGroupRank } from "../src/services/extractor";
import {
  deleteRoom,
  getRoomRankIgnores,
  renameRoomId,
  saveRoom,
  setRoomRankIgnores,
} from "../src/services/wape-store";

let homeDir = "";
let previousHome = "";

beforeEach(() => {
  previousHome = process.env.WAPE_HOME ?? "";
  homeDir = mkdtempSync(join(tmpdir(), "wape-rank-ignore-test-"));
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

function makeRank(
  groupJidRowId: number,
  communityName: string | null,
): RoomGroupRank {
  return {
    groupJidRowId,
    subject: `Group ${groupJidRowId}`,
    communityName,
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
    acceptanceScore: 5,
  };
}

describe("room rank ignores", () => {
  it("stores group ignores per room and replaces them on save", () => {
    saveRoom({
      id: "room-a",
      groupIds: ["111@g.us", "222@g.us"],
      groupNames: ["Alpha", "Beta"],
      createdAt: 1,
      updatedAt: 1,
    });

    const groupResult = setRoomRankIgnores({
      roomId: "room-a",
      entries: [
        { jid: "111@g.us", label: "Alpha" },
        { jid: " 222@g.us ", label: "Beta" },
      ],
    });
    expect(groupResult).toEqual({
      addedCount: 2,
      removedCount: 0,
      totalCount: 2,
    });

    expect(
      getRoomRankIgnores("room-a").map((entry) => ({
        jid: entry.jid,
        label: entry.label,
      })),
    ).toEqual([
      { jid: "111@g.us", label: "Alpha" },
      { jid: "222@g.us", label: "Beta" },
    ]);

    const replaced = setRoomRankIgnores({
      roomId: "room-a",
      entries: [{ jid: "111@g.us", label: "Alpha renamed" }],
    });
    expect(replaced).toEqual({
      addedCount: 0,
      removedCount: 1,
      totalCount: 1,
    });
    expect(getRoomRankIgnores("room-a").map((entry) => entry.label)).toEqual([
      "Alpha renamed",
    ]);
  });

  it("keeps ignores across a room rename and drops them with the room", () => {
    saveRoom({
      id: "room-a",
      groupIds: ["111@g.us"],
      groupNames: ["Alpha"],
      createdAt: 1,
      updatedAt: 1,
    });
    setRoomRankIgnores({
      roomId: "room-a",
      entries: [{ jid: "111@g.us", label: "Alpha" }],
    });

    const renamed = renameRoomId("room-a", "room-a-renamed");
    expect(renamed.success).toBe(true);
    expect(getRoomRankIgnores("room-a")).toEqual([]);
    expect(getRoomRankIgnores("room-a-renamed")).toHaveLength(1);

    deleteRoom("room-a-renamed");
    expect(getRoomRankIgnores("room-a-renamed")).toEqual([]);
  });

  it("partitions ranks by group JID", () => {
    const ranks = [
      makeRank(1, "Campus Community"),
      makeRank(2, null),
      makeRank(3, "Other Community"),
      makeRank(4, "Campus Community"),
      makeRank(5, null),
    ];
    const jidStringByRowId = new Map([
      [1, "111@g.us"],
      [2, "222@g.us"],
      [3, "333@g.us"],
      [4, "444@g.us"],
    ]);

    const { kept, ignored } = partitionRoomRanksByIgnores({
      ranks,
      ignoredGroupJids: new Set(["111@g.us", "444@g.us"]),
      jidStringByRowId,
    });

    expect(kept.map((rank) => rank.groupJidRowId)).toEqual([2, 3, 5]);
    expect(ignored.map((rank) => rank.groupJidRowId)).toEqual([1, 4]);
  });
});
