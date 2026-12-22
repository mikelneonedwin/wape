import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  existsSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";

const sandboxDir = join(tmpdir(), "test_wape_sandbox");
if (existsSync(sandboxDir)) {
  rmSync(sandboxDir, { recursive: true, force: true });
}
process.env.WAPE_HOME = sandboxDir;

import { describe, expect, it } from "bun:test";
import type { AppDatabase } from "../src/db";
import {
  extractNigerianPhoneNumbersFromText,
  formatPhoneNumber,
  normalizeNigerianPhoneNumber,
} from "../src/services/phone";
import {
  getCommonContacts,
  getComparisonDiff,
  getInventoryStats,
  mergeContactsIntoFile,
  readContactsFromFile,
  unmergeContactsFromFile,
  writeContactsToFile,
} from "../src/services/file-manager";
import {
  isSqliteDatabase,
  discoverMsgstoreBackups,
} from "../src/services/decryptor";
import { copyToClipboard } from "../src/services/clipboard";
import {
  getCanonicalComparisonKey,
  getComparisonsFile,
  getNotedComparison,
  getWapeDir,
  moveContactsBetweenLists,
  saveNotedComparison,
  type Room,
} from "../src/services/wape-store";

describe("Nigerian Phone Parser & Formatter", () => {
  it("normalizes international +234 numbers", () => {
    expect(normalizeNigerianPhoneNumber("+2348012345678")).toBe(
      "+2348012345678",
    );
    expect(normalizeNigerianPhoneNumber("2349012345678")).toBe(
      "+2349012345678",
    );
    expect(normalizeNigerianPhoneNumber("2347037761092")).toBe(
      "+2347037761092",
    );
  });

  it("normalizes local 0-prefixed numbers", () => {
    expect(normalizeNigerianPhoneNumber("08012345678")).toBe("+2348012345678");
    expect(normalizeNigerianPhoneNumber("09123456789")).toBe("+2349123456789");
  });

  it("normalizes 10-digit numbers missing leading zero", () => {
    expect(normalizeNigerianPhoneNumber("8012345678")).toBe("+2348012345678");
  });

  it("rejects invalid or non-Nigerian numbers", () => {
    expect(normalizeNigerianPhoneNumber("123456")).toBeNull();
    expect(normalizeNigerianPhoneNumber("13314003427")).toBeNull(); // US number
    expect(normalizeNigerianPhoneNumber("")).toBeNull();
  });

  it("formats phone number into XXXX XXX XXXX", () => {
    expect(formatPhoneNumber("08012345678")).toBe("0801 234 5678");
    expect(formatPhoneNumber("2349012345678")).toBe("0901 234 5678");
    expect(formatPhoneNumber("+2347037761092")).toBe("0703 776 1092");
  });

  it("extracts and deduplicates Nigerian phone numbers from arbitrary CLI output", () => {
    const cliOutput = [
      "\x1b[1m=== Common Contacts Intersection Analysis ===\x1b[0m",
      "Rooms: gunner, norm (Total: 42)",
      "1. \x1b[36m0801 234 5678\x1b[39m • Group Alpha",
      "2. +2349012345678",
      "3. 08012345678 (duplicate of first)",
      "4. 703-776-1092",
      "Timestamp: 2026-11-26 22:31:22, ID: 123456789012345",
    ].join("\n");

    expect(extractNigerianPhoneNumbersFromText(cliOutput)).toEqual([
      "+2348012345678",
      "+2349012345678",
      "+2347037761092",
    ]);
    expect(extractNigerianPhoneNumbersFromText("No contacts here")).toEqual([]);
  });
});

describe("File Manager Contact Operations", () => {
  const testFileA = "test_main.txt";
  const testFileB = "test_lock.txt";

  const cleanup = () => {
    if (existsSync(testFileA)) unlinkSync(testFileA);
    if (existsSync(testFileB)) unlinkSync(testFileB);
  };

  cleanup();

  it("reads, writes, and merges contacts properly", () => {
    const contactsA = new Set([
      "+2348012345678",
      "+2348022223333",
      "+2348033334444",
    ]);
    writeContactsToFile(testFileA, contactsA);

    const readBack = readContactsFromFile(testFileA);
    expect(readBack.size).toBe(3);
    expect(readBack.has("+2348012345678")).toBe(true);

    const newExtracts = new Set([
      "+2348033334444",
      "+2348044445555",
      "+2348055556666",
    ]);
    const result = mergeContactsIntoFile(testFileA, newExtracts);

    expect(result.uniqueExtractsCount).toBe(3);
    expect(result.addedCount).toBe(2);
    expect(result.totalCount).toBe(5);

    const updated = readContactsFromFile(testFileA);
    expect(updated.size).toBe(5);
  });

  it("moves all contacts from one list to another, emptying the source", () => {
    writeContactsToFile(
      testFileA,
      new Set(["+2348011111111", "+2348022222222", "+2348033333333"]),
    );
    writeContactsToFile(
      testFileB,
      new Set(["+2348033333333", "+2348044444444"]),
    );

    const result = moveContactsBetweenLists(testFileA, testFileB);
    expect(result.success).toBe(true);
    expect(result.movedCount).toBe(3);
    expect(result.targetTotalCount).toBe(4);
    expect(readContactsFromFile(testFileA).size).toBe(0);
    expect(readContactsFromFile(testFileB).size).toBe(4);

    const again = moveContactsBetweenLists(testFileA, testFileB);
    expect(again.success).toBe(true);
    expect(again.movedCount).toBe(0);
    expect(again.targetTotalCount).toBe(4);

    expect(
      moveContactsBetweenLists("no-such-list-xyz", testFileB).success,
    ).toBe(false);
    expect(moveContactsBetweenLists(testFileB, testFileB).success).toBe(false);

    cleanup();
  });

  it("calculates common contacts and inventory stats correctly", () => {
    writeContactsToFile(
      testFileA,
      new Set(["+2348011111111", "+2348022222222", "+2348033333333"]),
    );
    writeContactsToFile(
      testFileB,
      new Set([
        "+2348022222222",
        "+2348033333333",
        "+2348044444444",
        "+2348055555555",
      ]),
    );

    const common = getCommonContacts([testFileA, testFileB]);
    expect(common).toEqual(["+2348022222222", "+2348033333333"]);

    const stats = getInventoryStats(testFileA, testFileB);
    expect(stats.countA).toBe(3);
    expect(stats.countB).toBe(4);
    expect(stats.commonCount).toBe(2);
    expect(stats.unionCount).toBe(5);

    cleanup();
  });

  it("identifies unencrypted SQLite databases vs encrypted files", () => {
    const dummySqlite = "test_dummy.db";
    const dummyOther = "test_dummy.txt";

    writeFileSync(dummySqlite, Buffer.from("SQLite format 3\0extra-bytes"));
    writeFileSync(dummyOther, Buffer.from("random-encrypted-binary-content"));

    expect(isSqliteDatabase(dummySqlite)).toBe(true);
    expect(isSqliteDatabase(dummyOther)).toBe(false);

    unlinkSync(dummySqlite);
    unlinkSync(dummyOther);
  });

  it("handles order-independent comparison recording and detects new contacts", () => {
    const list1 = "test_compare_1.txt";
    const list2 = "test_compare_2.txt";
    const comparisonsFile = getComparisonsFile();

    const cleanupCompare = () => {
      if (existsSync(list1)) unlinkSync(list1);
      if (existsSync(list2)) unlinkSync(list2);
      if (existsSync(comparisonsFile)) unlinkSync(comparisonsFile);
    };

    cleanupCompare();

    // Initial state: 2 common contacts
    writeContactsToFile(
      list1,
      new Set(["+2348011111111", "+2348022222222", "+2348033333333"]),
    );
    writeContactsToFile(
      list2,
      new Set(["+2348022222222", "+2348033333333", "+2348044444444"]),
    );

    // Canonical key is order-agnostic
    expect(getCanonicalComparisonKey([list1, list2])).toBe(
      getCanonicalComparisonKey([list2, list1]),
    );

    // Initial diff before recording (all common contacts are new on first run)
    const diffInitial = getComparisonDiff([list1, list2]);
    expect(diffInitial.hasPreviousRecord).toBe(false);
    expect(diffInitial.currentCommon).toEqual([
      "+2348022222222",
      "+2348033333333",
    ]);
    expect(diffInitial.newContacts).toEqual([
      "+2348022222222",
      "+2348033333333",
    ]);

    // Consciously note the 2 contacts
    saveNotedComparison([list1, list2], diffInitial.currentCommon);

    // Check retrieving in reverse order
    const notedReverse = getNotedComparison([list2, list1]);
    expect(notedReverse.exists).toBe(true);
    expect(notedReverse.contacts.size).toBe(2);

    // Add 2 new common contacts to both lists
    writeContactsToFile(
      list1,
      new Set([
        "+2348011111111",
        "+2348022222222",
        "+2348033333333",
        "+2348055555555",
        "+2348066666666",
      ]),
    );
    writeContactsToFile(
      list2,
      new Set([
        "+2348022222222",
        "+2348033333333",
        "+2348044444444",
        "+2348055555555",
        "+2348066666666",
      ]),
    );

    // Comparison in reverse order detects exactly the 2 new contacts without saving yet
    const diffUpdated = getComparisonDiff([list2, list1]);
    expect(diffUpdated.hasPreviousRecord).toBe(true);
    expect(diffUpdated.previousCount).toBe(2);
    expect(diffUpdated.currentCommon.length).toBe(4);
    expect(diffUpdated.newContacts).toEqual([
      "+2348055555555",
      "+2348066666666",
    ]);

    // Subsequent call without saving still flags them as new
    const diffStillNew = getComparisonDiff([list1, list2]);
    expect(diffStillNew.newContacts).toEqual([
      "+2348055555555",
      "+2348066666666",
    ]);

    // Consciously note the 4 contacts
    saveNotedComparison([list1, list2], diffStillNew.currentCommon);

    // Next comparison now shows 0 new contacts
    const diffAfterNote = getComparisonDiff([list1, list2]);
    expect(diffAfterNote.hasPreviousRecord).toBe(true);
    expect(diffAfterNote.previousCount).toBe(4);
    expect(diffAfterNote.newContacts).toEqual([]);

    cleanupCompare();
  });

  it("parses contacts from vCard (.vcf) files including folded lines, various Nigerian number formats, and ignores invalid/non-Nigerian numbers", () => {
    const vcfSample = `BEGIN:VCARD
VERSION:3.0
FN:Adeoluwa Doe
TEL;TYPE=CELL:+234 801 234 5678
END:VCARD
BEGIN:VCARD
VERSION:3.0
FN:Bisi Akindele
item1.TEL;waid=2349012345678:0901 234 5678
END:VCARD
BEGIN:VCARD
VERSION:3.0
FN:Chidi Okeke
TEL;TYPE=HOME:803 123 4567
END:VCARD
BEGIN:VCARD
VERSION:3.0
FN:Non Nigerian Contact
TEL;TYPE=WORK:+1 (555) 123-4567
END:VCARD
BEGIN:VCARD
VERSION:2.1
N:Eze;Emeka;;;
FN:Emeka Eze
TEL;CELL;VOICE:07037761092
END:VCARD
BEGIN:VCARD
VERSION:3.0
FN:Folded Line Contact
NOTE:This is a long note that is folded across
 multiple lines
TEL:+234 805
 555 6666
END:VCARD
`;

    const vcfFile = "test_contacts.vcf";
    writeFileSync(vcfFile, vcfSample, "utf-8");

    const contacts = readContactsFromFile(vcfFile);
    expect(contacts.size).toBe(5);
    expect(contacts.has("+2348012345678")).toBe(true);
    expect(contacts.has("+2349012345678")).toBe(true);
    expect(contacts.has("+2348031234567")).toBe(true);
    expect(contacts.has("+2347037761092")).toBe(true);
    expect(contacts.has("+2348055556666")).toBe(true);
    // US number excluded
    expect(contacts.has("+15551234567")).toBe(false);

    // Test patching from VCF into a target text list file
    const targetList = "test_patched_room.txt";
    if (existsSync(targetList)) unlinkSync(targetList);
    writeContactsToFile(targetList, new Set(["+2348012345678"]));

    const mergeRes = mergeContactsIntoFile(targetList, contacts);
    expect(mergeRes.uniqueExtractsCount).toBe(5);
    expect(mergeRes.addedCount).toBe(4);
    expect(mergeRes.totalCount).toBe(5);

    // Test comparison between VCF and room list
    const common = getCommonContacts([vcfFile, targetList]);
    expect(common.length).toBe(5);

    // Test unpatching contacts from VCF out of the room list
    const unmergeRes = unmergeContactsFromFile(targetList, contacts);
    expect(unmergeRes.uniqueExtractsCount).toBe(5);
    expect(unmergeRes.removedCount).toBe(5);
    expect(unmergeRes.totalCount).toBe(0);

    const afterUnpatch = readContactsFromFile(targetList);
    expect(afterUnpatch.size).toBe(0);

    if (existsSync(vcfFile)) unlinkSync(vcfFile);
    if (existsSync(targetList)) unlinkSync(targetList);
  });
});

describe("Room Store and Management", () => {
  it("saves, retrieves, renames, and deletes rooms properly", async () => {
    const {
      saveRoom,
      getRoomById,
      renameRoomId,
      deleteRoom,
      resolveListFilePath,
    } = await import("../src/services/wape-store");
    const { writeFileSync, existsSync, unlinkSync } = await import("node:fs");

    const testRoom = {
      id: "test-room-1",
      groupJidRowIds: [1270, 2738],
      groupNames: ["Dev Team Alpha", "Example University Devs"],
      targetList: "test-room-1.txt",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    saveRoom(testRoom);
    const found = getRoomById("test-room-1");
    expect(found).not.toBeNull();
    expect(found?.groupJidRowIds?.length).toBe(2);

    // Create a mock list file
    const oldPath = resolveListFilePath("test-room-1.txt");
    const newPath = resolveListFilePath("renamed-room-1.txt");
    mkdirSync(join(oldPath, ".."), { recursive: true });
    writeFileSync(oldPath, "08031234567\n08091234567\n");

    const renameRes = renameRoomId("test-room-1", "renamed-room-1");
    expect(renameRes.success).toBe(true);
    expect(renameRes.listRenamed).toBe(true);
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(newPath)).toBe(true);

    const renamedRoom = getRoomById("renamed-room-1");
    expect(renamedRoom).not.toBeNull();
    expect(renamedRoom?.targetList).toBe("renamed-room-1");

    // Clean up
    deleteRoom("renamed-room-1");
    if (existsSync(newPath)) unlinkSync(newPath);
    expect(getRoomById("renamed-room-1")).toBeNull();
  });

  it("resets room groups and clears contact list properly", async () => {
    const {
      saveRoom,
      getRoomById,
      deleteRoom,
      saveContactsToList,
      getContactsFromList,
      clearListContacts,
      clearRoomGroups,
    } = await import("../src/services/wape-store");

    const roomId = "test-reset-room";
    saveRoom({
      id: roomId,
      groupIds: ["12036301@g.us", "12036302@g.us"],
      groupNames: ["Group A", "Group B"],
      targetList: roomId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    saveContactsToList(
      roomId,
      new Set(["08012345678", "08098765432", "07011223344"]),
    );

    const roomBefore = getRoomById(roomId);
    expect(roomBefore).not.toBeNull();
    expect(roomBefore?.groupIds?.length).toBe(2);
    expect(getContactsFromList(roomId).size).toBe(3);

    // Clear room groups
    const groupRes = clearRoomGroups(roomId);
    expect(groupRes.success).toBe(true);
    expect(groupRes.clearedGroupsCount).toBe(2);

    const roomAfterGroupClear = getRoomById(roomId);
    expect(roomAfterGroupClear?.groupIds?.length).toBe(0);

    // Clear list contacts
    const listRes = clearListContacts(roomId);
    expect(listRes.success).toBe(true);
    expect(listRes.clearedCount).toBe(3);
    expect(getContactsFromList(roomId).size).toBe(0);

    // Clean up
    deleteRoom(roomId);
  });

  it("resolves contacts for removed group JIDs and removes them from the room list", async () => {
    const {
      saveRoom,
      deleteRoom,
      saveContactsToList,
      getContactsFromList,
      getContactsForGroupJids,
      removeContactsFromList,
      recordScanProvenance,
      clearListContacts,
    } = await import("../src/services/wape-store");

    const roomId = "test-remove-group-contacts-room";
    const groupAJid = "1203639901@g.us";
    const groupBJid = "1203639902@g.us";

    saveRoom({
      id: roomId,
      groupIds: [groupAJid, groupBJid],
      groupNames: ["Wrong Group", "Right Group"],
      targetList: roomId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    saveContactsToList(
      roomId,
      new Set(["08011111111", "08022222222", "08033333333"]),
    );

    recordScanProvenance({
      type: "primary",
      label: "Test Backup",
      groups: [
        {
          jid: groupAJid,
          subject: "Wrong Group",
          communityName: null,
          phones: ["08011111111", "08022222222"],
        },
        {
          jid: groupBJid,
          subject: "Right Group",
          communityName: null,
          phones: ["08033333333"],
        },
      ],
    });

    const contactsToRemove = getContactsForGroupJids([groupAJid]);
    expect(contactsToRemove.size).toBe(2);

    const removeRes = removeContactsFromList(roomId, contactsToRemove);
    expect(removeRes.removedCount).toBe(2);
    expect(removeRes.totalCount).toBe(1);

    const remaining = getContactsFromList(roomId);
    expect(remaining.size).toBe(1);

    clearListContacts(roomId);
    deleteRoom(roomId);
  });

  it("searches and ranks groups scanned via one-off backups", async () => {
    const { recordScanProvenance, searchOneoffGroups } =
      await import("../src/services/wape-store");

    recordScanProvenance({
      type: "oneoff",
      label: "Unit Test Source Alpha",
      ownerPhone: "08012345678",
      groups: [
        {
          jid: "120363999001@g.us",
          subject: "Alpha Tech Community",
          communityName: "Alpha Network",
          phones: ["08011111111", "08022222222"],
        },
        {
          jid: "120363999002@g.us",
          subject: "Alpha Discussion Forum",
          communityName: null,
          phones: ["08033333333"],
        },
      ],
    });

    // Search by group subject keyword
    const matchSubject = searchOneoffGroups("Discussion");
    expect(matchSubject.some((g) => g.jid === "120363999002@g.us")).toBe(true);

    // Search by parent community name
    const matchCommunity = searchOneoffGroups("Alpha Network");
    expect(matchCommunity.some((g) => g.jid === "120363999001@g.us")).toBe(
      true,
    );

    // Search with ranking
    const ranked = searchOneoffGroups("Alpha", { rank: true });
    const alphaTech = ranked.find((g) => g.jid === "120363999001@g.us");
    const alphaForum = ranked.find((g) => g.jid === "120363999002@g.us");
    expect(alphaTech).toBeDefined();
    expect(alphaForum).toBeDefined();
    expect(alphaTech!.memberCount).toBeGreaterThanOrEqual(
      alphaForum!.memberCount,
    );
  });

  it("saves and loads app config in WAPE_HOME config.json", async () => {
    const originalHome = process.env.WAPE_HOME;
    const testWapeDir = join(tmpdir(), "test_wape_" + Date.now());
    process.env.WAPE_HOME = testWapeDir;

    const { saveAppConfig, getAppConfig } =
      await import("../src/services/wape-store");
    saveAppConfig({
      key: "test-hex-key-123",
      backupPath: "/custom/path/msgstore.db.crypt15",
    });
    const cfg = getAppConfig();
    expect(cfg.key).toBe("test-hex-key-123");
    expect(cfg.backupPath).toBe("/custom/path/msgstore.db.crypt15");

    const { rmSync, existsSync } = await import("node:fs");
    if (existsSync(testWapeDir))
      rmSync(testWapeDir, { recursive: true, force: true });
    process.env.WAPE_HOME = originalHome;
  });

  it("saves, retrieves, and deduplicates WhatsApp group links in links.json", async () => {
    const { saveLinks, getSavedLinks, getSavedLinksFile } =
      await import("../src/services/wape-store");
    const { unlinkSync, existsSync } = await import("node:fs");

    const linksFile = getSavedLinksFile();
    if (existsSync(linksFile)) unlinkSync(linksFile);

    const res1 = saveLinks([
      "https://chat.whatsapp.com/DEF456",
      "https://chat.whatsapp.com/ABC123",
    ]);
    expect(res1.addedCount).toBe(2);
    expect(res1.totalCount).toBe(2);

    // Second save with duplicate and 1 new
    const res2 = saveLinks([
      "https://chat.whatsapp.com/ABC123",
      "https://chat.whatsapp.com/GHI789",
    ]);
    expect(res2.addedCount).toBe(1);
    expect(res2.totalCount).toBe(3);

    const links = getSavedLinks();
    expect(links).toEqual([
      "https://chat.whatsapp.com/ABC123",
      "https://chat.whatsapp.com/DEF456",
      "https://chat.whatsapp.com/GHI789",
    ]);

    // Test last filter
    const last2 = getSavedLinks({ last: 2 });
    expect(last2.length).toBe(2);

    // Test since filter
    const sinceLinks = getSavedLinks({ since: "1h" });
    expect(sinceLinks.length).toBe(3);

    if (existsSync(linksFile)) unlinkSync(linksFile);
  });

  it("saves, retrieves, deduplicates, and removes ignored groups in ignored-groups.json", async () => {
    const {
      addIgnoredGroups,
      getIgnoredGroups,
      getIgnoredJidSet,
      getIgnoredGroupsConfigFile,
      isGroupIgnored,
      removeIgnoredGroups,
    } = await import("../src/services/wape-store");
    const { unlinkSync, existsSync } = await import("node:fs");

    const ignoredFile = getIgnoredGroupsConfigFile();
    if (existsSync(ignoredFile)) unlinkSync(ignoredFile);

    const addRes1 = addIgnoredGroups([
      {
        jid: "120363011111111111@g.us",
        subject: "Family Circle",
        communityName: null,
      },
      {
        jid: "120363022222222222@g.us",
        subject: "Gaming Squad",
        communityName: "Gamers Hub",
      },
    ]);
    expect(addRes1.addedCount).toBe(2);
    expect(addRes1.totalCount).toBe(2);

    // Duplicate JID should be skipped
    const addRes2 = addIgnoredGroups([
      {
        jid: "120363011111111111@g.us",
        subject: "Family Circle Duplicate",
      },
      {
        jid: "120363033333333333@g.us",
        subject: "Neighborhood Watch",
      },
    ]);
    expect(addRes2.addedCount).toBe(1);
    expect(addRes2.totalCount).toBe(3);

    expect(isGroupIgnored("120363011111111111@g.us")).toBe(true);
    expect(isGroupIgnored("120363099999999999@g.us")).toBe(false);

    const jidSet = getIgnoredJidSet();
    expect(jidSet.has("120363011111111111@g.us")).toBe(true);
    expect(jidSet.has("120363022222222222@g.us")).toBe(true);
    expect(jidSet.has("120363033333333333@g.us")).toBe(true);

    const allIgnored = getIgnoredGroups();
    expect(allIgnored.length).toBe(3);

    // Remove one group
    const removeRes = removeIgnoredGroups(["120363022222222222@g.us"]);
    expect(removeRes.removedCount).toBe(1);
    expect(removeRes.totalCount).toBe(2);
    expect(isGroupIgnored("120363022222222222@g.us")).toBe(false);

    if (existsSync(ignoredFile)) unlinkSync(ignoredFile);
  });
});

describe("WhatsApp Group Link Extractor", () => {
  it("normalizes and strips search params from whatsapp group invite links", async () => {
    const { normalizeWhatsAppGroupLink } =
      await import("../src/services/extractor");
    expect(
      normalizeWhatsAppGroupLink(
        "https://chat.whatsapp.com/Cgh2VBRsPVLAUlAVpnkOjU?s=cl&p=a&mlu=4",
      ),
    ).toBe("https://chat.whatsapp.com/Cgh2VBRsPVLAUlAVpnkOjU");
    expect(
      normalizeWhatsAppGroupLink("chat.whatsapp.com/BlwHjpJmY9yI9wUA8pXXll"),
    ).toBe("https://chat.whatsapp.com/BlwHjpJmY9yI9wUA8pXXll");
    expect(
      normalizeWhatsAppGroupLink(
        "https://chat.whatsapp.com/DQdObCaowLG1vHHHF7Rz3N?mode=gi_t",
      ),
    ).toBe("https://chat.whatsapp.com/DQdObCaowLG1vHHHF7Rz3N");
  });

  it("extracts and filters whatsapp group links by date range", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { extractWhatsAppGroupLinks } =
      await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
    `);

    const t1 = new Date("2026-01-10T10:00:00Z").getTime();
    const t2 = new Date("2026-02-15T12:00:00Z").getTime();
    const t3 = new Date("2026-03-20T15:00:00Z").getTime();

    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES
        (1, 'Join here: https://chat.whatsapp.com/LinkOne123?s=test', ?),
        (1, 'Check this group: https://chat.whatsapp.com/LinkTwo456', ?),
        (2, 'Another one https://chat.whatsapp.com/LinkThree789', ?);`,
      [t1, t2, t3],
    );

    const db = drizzle(sqlite, { schema }) as unknown as AppDatabase;

    // All links without filter
    const allLinks = await extractWhatsAppGroupLinks(db);
    expect(allLinks).toEqual([
      "https://chat.whatsapp.com/LinkOne123",
      "https://chat.whatsapp.com/LinkThree789",
      "https://chat.whatsapp.com/LinkTwo456",
    ]);

    // Filter from 2026-02-01
    const fromLinks = await extractWhatsAppGroupLinks(db, {
      from: "2026-02-01",
    });
    expect(fromLinks).toEqual([
      "https://chat.whatsapp.com/LinkThree789",
      "https://chat.whatsapp.com/LinkTwo456",
    ]);

    // Filter to 2026-02-28
    const toLinks = await extractWhatsAppGroupLinks(db, {
      to: "2026-02-28",
    });
    expect(toLinks).toEqual([
      "https://chat.whatsapp.com/LinkOne123",
      "https://chat.whatsapp.com/LinkTwo456",
    ]);

    // Filter bounded range
    const rangeLinks = await extractWhatsAppGroupLinks(db, {
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(rangeLinks).toEqual(["https://chat.whatsapp.com/LinkTwo456"]);

    // Limit to the last 1 most recent link (t3: LinkThree789)
    const lastOneLink = await extractWhatsAppGroupLinks(db, {
      last: 1,
    });
    expect(lastOneLink).toEqual(["https://chat.whatsapp.com/LinkThree789"]);

    // Limit to the last 2 most recent links (t3: LinkThree789, t2: LinkTwo456) sorted alphabetically
    const lastTwoLinks = await extractWhatsAppGroupLinks(db, {
      last: 2,
    });
    expect(lastTwoLinks).toEqual([
      "https://chat.whatsapp.com/LinkThree789",
      "https://chat.whatsapp.com/LinkTwo456",
    ]);

    sqlite.close();
  });

  it("extracts whatsapp group links with source provenance distinguishing rooms, direct chats, and unassigned groups", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { extractWhatsAppGroupLinksWithSources } =
      await import("../src/services/extractor");
    const { formatExtractedLinkGroups, formatExtractedLinkWithSource } =
      await import("../src/cli/room-manager");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY, user TEXT, server TEXT, raw_string TEXT);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
    `);

    // JIDs:
    // 1: Room group Alpha (g.us)
    // 2: Group Beta in multiple rooms (g.us)
    // 3: Unassigned standalone group (g.us)
    // 4: Direct Chat / DM (s.whatsapp.net)
    sqlite.run(`
      INSERT INTO jid (_id, user, server, raw_string) VALUES
        (1, 'group1', 'g.us', 'group1@g.us'),
        (2, 'group2', 'g.us', 'group2@g.us'),
        (3, 'group3', 'g.us', 'group3@g.us'),
        (4, '2348011112222', 's.whatsapp.net', '2348011112222@s.whatsapp.net');
    `);

    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (10, 1, 'Group Alpha', 1),
        (20, 2, 'Group Beta', 1),
        (30, 3, 'Group Gamma', 1),
        (40, 4, NULL, NULL);
    `);

    sqlite.run(`
      INSERT INTO message (chat_row_id, text_data, timestamp) VALUES
        (10, 'Link in Alpha: https://chat.whatsapp.com/AlphaLink111', 1000),
        (20, 'Link in Beta: https://chat.whatsapp.com/BetaLink222', 2000),
        (30, 'Link in Gamma: https://chat.whatsapp.com/GammaLink333', 3000),
        (40, 'Link in DM: https://chat.whatsapp.com/DirectLink444', 4000);
    `);

    const db = drizzle(sqlite, { schema }) as unknown as AppDatabase;
    const results = await extractWhatsAppGroupLinksWithSources(db);

    expect(results.length).toBe(4);

    const testRooms: Room[] = [
      {
        id: "room_one",
        groupIds: ["group1@g.us", "group2@g.us"],
        groupNames: ["Group Alpha", "Group Beta"],
        targetList: "room_one.txt",
        groupJidRowIds: [],
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: "room_two",
        groupIds: ["group2@g.us"],
        groupNames: ["Group Beta"],
        targetList: "room_two.txt",
        groupJidRowIds: [],
        createdAt: 0,
        updatedAt: 0,
      },
    ];

    const alphaItem = results.find((r) => r.link.includes("AlphaLink111"))!;
    const betaItem = results.find((r) => r.link.includes("BetaLink222"))!;
    const gammaItem = results.find((r) => r.link.includes("GammaLink333"))!;
    const dmItem = results.find((r) => r.link.includes("DirectLink444"))!;

    expect(alphaItem.sources[0]?.isGroup).toBe(true);
    expect(dmItem.sources[0]?.isGroup).toBe(false);

    const alphaFormatted = formatExtractedLinkWithSource(
      alphaItem.link,
      alphaItem.sources,
      testRooms,
    );
    const betaFormatted = formatExtractedLinkWithSource(
      betaItem.link,
      betaItem.sources,
      testRooms,
    );
    const gammaFormatted = formatExtractedLinkWithSource(
      gammaItem.link,
      gammaItem.sources,
      testRooms,
    );
    const dmFormatted = formatExtractedLinkWithSource(
      dmItem.link,
      dmItem.sources,
      testRooms,
    );

    // Alpha is in room_one
    expect(alphaFormatted).toContain("[Room: room_one]");
    // Beta is in both room_one and room_two, comma-separated
    expect(betaFormatted).toContain("[Rooms: room_one, room_two]");
    // Gamma is a group not in any room
    expect(gammaFormatted).toContain("[No Room]");
    // DM is a direct message
    expect(dmFormatted).toContain("[Direct Chat • No Room]");

    // Test section-grouped link formatting
    const sections = formatExtractedLinkGroups(results, testRooms);
    expect(sections.length).toBe(3);
    expect(sections[0]).toBe(
      `[room_one]\nhttps://chat.whatsapp.com/AlphaLink111`,
    );
    expect(sections[1]).toBe(
      `[others]\nhttps://chat.whatsapp.com/DirectLink444\nhttps://chat.whatsapp.com/GammaLink333`,
    );
    expect(sections[2]).toBe(
      `https://chat.whatsapp.com/BetaLink222 [room_one, room_two]`,
    );

    // Verify case-insensitive alphabetical ordering within sections
    const unsortedItems = [
      {
        link: "https://chat.whatsapp.com/zebra",
        sources: alphaItem.sources,
      },
      {
        link: "https://chat.whatsapp.com/Apple",
        sources: alphaItem.sources,
      },
      {
        link: "https://chat.whatsapp.com/banana",
        sources: alphaItem.sources,
      },
    ];
    const roomOneSections = formatExtractedLinkGroups(unsortedItems, testRooms);
    expect(roomOneSections[0]).toBe(
      `[room_one]\nhttps://chat.whatsapp.com/Apple\nhttps://chat.whatsapp.com/banana\nhttps://chat.whatsapp.com/zebra`,
    );

    sqlite.close();
  });
});

describe("Group and Community Extractor", () => {
  it("correctly resolves standalone groups, direct node parent links, and containment communities", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { fetchAllGroups, fetchCommunities, collapseCommunityGroups } =
      await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER UNIQUE, subject TEXT, group_type INTEGER, hidden INTEGER, archived INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER NOT NULL, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      CREATE TABLE message_system_with_group_nodes (message_row_id INTEGER PRIMARY KEY, group_jid_row_id INTEGER, group_node_type INTEGER, group_subject TEXT, version INTEGER);
    `);

    // Insert JIDs
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (100, 'tech-comm', 'g.us'), (101, 'tech-ann', 'g.us'), (200, 'frontend', 'g.us'), (300, 'backend', 'g.us'), (400, 'family', 'g.us')`,
    );

    // Insert Community parent (type 1) and announcement (type 3)
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (1, 100, 'Tech Community', 1)`,
    );
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (2, 101, 'Tech Community Announcements', 3)`,
    );

    // Insert Subgroup A (type 2) which has members belonging to Tech Community Announcements
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (3, 200, 'Frontend Devs', 2)`,
    );

    // Insert Subgroup B (type 2) linked via message_system_with_group_nodes
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (4, 300, 'Backend Devs', 2)`,
    );
    sqlite.run(`INSERT INTO message (_id, chat_row_id) VALUES (10, 4)`);
    sqlite.run(
      `INSERT INTO message_system_with_group_nodes (message_row_id, group_jid_row_id, group_subject) VALUES (10, 100, 'Tech Community')`,
    );

    // Insert Standalone group (type 0)
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (5, 400, 'Family Group', 0)`,
    );

    // Add participants:
    // Tech Community has user 1
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (100, 1)`,
    );
    // Tech Community Announcements has users 1, 2, 3, 4
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (101, 1), (101, 2), (101, 3), (101, 4)`,
    );
    // Frontend Devs has users 1, 2, 3 (all 3 in Tech Community -> 100% overlap)
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (200, 1), (200, 2), (200, 3)`,
    );
    // Backend Devs has user 4
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (300, 4)`,
    );
    // Family Group has users 5, 6
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (400, 5), (400, 6)`,
    );

    const db = drizzle({ client: sqlite, schema });
    const groups = await fetchAllGroups(db);

    expect(groups.length).toBe(5);

    const root = groups.find((g) => g.subject === "Tech Community");
    expect(root?.isCommunityRoot).toBe(true);
    // The root reports the announcement group's full membership, not the
    // single visible member stored against the root chat.
    expect(root?.participantCount).toBe(4);
    expect(root?.communityName).toBe("Tech Community");

    const ann = groups.find(
      (g) => g.subject === "Tech Community Announcements",
    );
    expect(ann?.isAnnouncement).toBe(true);
    expect(ann?.communityName).toBe("Tech Community");

    const frontend = groups.find((g) => g.subject === "Frontend Devs");
    expect(frontend?.communityName).toBe("Tech Community");
    expect(frontend?.isSubgroup).toBe(true);

    const backend = groups.find((g) => g.subject === "Backend Devs");
    expect(backend?.communityName).toBe("Tech Community");
    expect(backend?.isSubgroup).toBe(true);

    const family = groups.find((g) => g.subject === "Family Group");
    expect(family?.communityName).toBeNull();
    expect(family?.isStandalone).toBe(true);

    const communities = await fetchCommunities(db);
    expect(communities).toHaveLength(1);
    // The announcement group is the community's identity and full count,
    // while the root supplies the displayed name.
    expect(communities[0]?.jidRowId).toBe(101);
    expect(communities[0]?.subject).toBe("Tech Community");
    expect(communities[0]?.memberCount).toBe(4);

    const collapsed = collapseCommunityGroups(groups);
    expect(collapsed.some((group) => group.isAnnouncement)).toBe(false);
    expect(
      collapsed.find((group) => group.isCommunityRoot)?.participantCount,
    ).toBe(4);
  });

  it("ranks a community root from its announcement record and keeps one row per community", async () => {
    const { resolveCommunityRankGroups } =
      await import("../src/services/extractor");

    const root = {
      jidRowId: 1,
      jidString: "120363000000000001@g.us",
      subject: "Tech Community",
      groupType: 1,
      communityName: "Tech Community",
      participantCount: 1,
      isCommunityRoot: true,
    };
    const announcement = {
      jidRowId: 2,
      jidString: "120363000000000002@g.us",
      subject: "Tech Community Announcements",
      groupType: 3,
      communityName: "Tech Community",
      participantCount: 250,
      isAnnouncement: true,
    };
    const subgroup = {
      jidRowId: 3,
      jidString: "120363000000000003@g.us",
      subject: "Frontend Devs",
      groupType: 2,
      communityName: "Tech Community",
      participantCount: 30,
      isSubgroup: true,
    };
    const standalone = {
      jidRowId: 4,
      jidString: "120363000000000004@g.us",
      subject: "Family Group",
      groupType: 0,
      communityName: null,
      participantCount: 6,
      isStandalone: true,
    };
    const allGroups = [root, announcement, subgroup, standalone];

    const resolved = resolveCommunityRankGroups(allGroups, allGroups);
    // The announcement duplicate is folded into the root, which keeps its
    // own identity but reads its numbers from the announcement.
    expect(resolved.map((group) => group.subject)).toEqual([
      "Tech Community",
      "Frontend Devs",
      "Family Group",
    ]);
    const rankedRoot = resolved.find(
      (group) => group.subject === "Tech Community",
    );
    expect(rankedRoot?.jidRowId).toBe(1);
    expect(rankedRoot?.statsJidRowId).toBe(2);

    // The announcement is still found when only the root is in the room.
    const rootOnly = resolveCommunityRankGroups([root], allGroups);
    expect(rootOnly).toHaveLength(1);
    expect(rootOnly[0]?.statsJidRowId).toBe(2);
  });

  it("dynamically resolves all storage paths relative to custom WAPE_HOME", async () => {
    const originalHome = process.env.WAPE_HOME;
    const customHome = join(tmpdir(), "custom_wape_env_test_" + Date.now());
    process.env.WAPE_HOME = customHome;

    const {
      getWapeDir,
      getWapeConfigFile,
      getWapeListsDir,
      getMainListPath,
      getLockListPath,
      getRoomsConfigFile,
      getSavedLinksFile,
      resolveListFilePath,
    } = await import("../src/services/wape-store");

    expect(getWapeDir()).toBe(customHome);
    expect(getWapeConfigFile()).toBe(join(customHome, "config.json"));
    expect(getWapeListsDir()).toBe(join(customHome, "lists"));
    expect(getMainListPath()).toBe(join(customHome, "lists", "main.txt"));
    expect(getLockListPath()).toBe(join(customHome, "lists", "lock.txt"));
    expect(getRoomsConfigFile()).toBe(join(customHome, "rooms.json"));
    expect(getSavedLinksFile()).toBe(join(customHome, "links.json"));
    expect(resolveListFilePath("leads")).toBe(
      join(customHome, "lists", "leads.txt"),
    );
    expect(resolveListFilePath("main")).toBe(
      join(customHome, "lists", "main.txt"),
    );

    const { rmSync, existsSync } = await import("node:fs");
    // Verify lists folder is NOT created on disk
    expect(existsSync(join(customHome, "lists"))).toBe(false);

    if (existsSync(customHome)) {
      rmSync(customHome, { recursive: true, force: true });
    }
    process.env.WAPE_HOME = originalHome;
  });

  it("resolves one-off backup credentials and environment variables without overwriting config.json", async () => {
    const { resolveBackupCredentials } =
      await import("../src/services/decryptor");
    const { getAppConfig, saveAppConfig } =
      await import("../src/services/wape-store");

    // Baseline config
    saveAppConfig({ key: "saved-config-key-111" });

    // Dummy db file for discovery/path test
    const dummyDb = join(tmpdir(), "oneoff_test_db_" + Date.now() + ".db");
    const { writeFileSync, unlinkSync } = await import("node:fs");
    writeFileSync(dummyDb, Buffer.from("SQLite format 3\0"));

    // 1. One-off options override config
    const creds1 = await resolveBackupCredentials({
      backupPath: dummyDb,
      backupKey: "one-off-hex-key-999",
    });
    expect(creds1.backupKey).toBe("one-off-hex-key-999");
    expect(creds1.backupPath).toBe(dummyDb);

    // Config remains unchanged
    expect(getAppConfig().key).toBe("saved-config-key-111");

    // 2. WAPE_KEY and WAPE_BACKUP env vars override config
    process.env.WAPE_KEY = "env-hex-key-777";
    process.env.WAPE_BACKUP = dummyDb;

    const creds2 = await resolveBackupCredentials();
    expect(creds2.backupKey).toBe("env-hex-key-777");
    expect(creds2.backupPath).toBe(dummyDb);

    // Config still remains unchanged
    expect(getAppConfig().key).toBe("saved-config-key-111");

    delete process.env.WAPE_KEY;
    delete process.env.WAPE_BACKUP;
    unlinkSync(dummyDb);
  });

  it("extracts phone numbers from both current and past group participants", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const {
      extractNigerianNumbersFromGroups,
      extractNigerianNumbersWithGroupMapping,
    } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER UNIQUE, subject TEXT, group_type INTEGER, hidden INTEGER, archived INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      CREATE TABLE group_past_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL);
    `);

    // Insert phone JIDs
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (1, '2348011111111', 's.whatsapp.net')`,
    );
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (2, '2348022222222', 's.whatsapp.net')`,
    );
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (3, '2348033333333', 's.whatsapp.net')`,
    );
    // LID JID for user 4 mapped to phone JID 5
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (4, '123456789012345', 'lid')`,
    );
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (5, '2348044444444', 's.whatsapp.net')`,
    );
    sqlite.run(`INSERT INTO jid_map (lid_row_id, jid_row_id) VALUES (4, 5)`);

    // Group 100:
    // Current participants: user 1, user 4 (lid mapped to 5)
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (100, 1), (100, 4)`,
    );
    // Past participants: user 2, user 3
    sqlite.run(
      `INSERT INTO group_past_participant_user (group_jid_row_id, user_jid_row_id) VALUES (100, 2), (100, 3)`,
    );

    const db = drizzle({ client: sqlite, schema });
    const numbers = await extractNigerianNumbersFromGroups(db, [100]);

    expect(numbers.size).toBe(4);
    expect(numbers.has("+2348011111111")).toBe(true);
    expect(numbers.has("+2348022222222")).toBe(true);
    expect(numbers.has("+2348033333333")).toBe(true);
    expect(numbers.has("+2348044444444")).toBe(true);

    const { groupCurrentPhonesMap } =
      await extractNigerianNumbersWithGroupMapping(db, [100]);
    expect(Array.from(groupCurrentPhonesMap.get(100) ?? []).sort()).toEqual([
      "+2348011111111",
      "+2348044444444",
    ]);
  });

  it("ranks room groups by members and calculates recent Nigerian join growth", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server) VALUES
        (1, '2348011111111', 's.whatsapp.net'),
        (2, '2348022222222', 's.whatsapp.net'),
        (3, '14155552671', 's.whatsapp.net');
    `);

    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 10 * 24 * 60 * 60;
    const oldSeconds = nowSeconds - 60 * 24 * 60 * 60;
    sqlite.run(`
      INSERT INTO group_participant_user
        (group_jid_row_id, user_jid_row_id, add_timestamp)
      VALUES
        (101, 1, ${recentSeconds}),
        (101, 2, ${oldSeconds}),
        (101, 3, ${recentSeconds}),
        (102, 1, ${oldSeconds}),
        (102, 2, ${oldSeconds});
    `);
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Larger Group', 0),
        (202, 102, 'Smaller Group', 0);
      INSERT INTO message (_id, chat_row_id, text_data, timestamp) VALUES
        (1, 201, 'Join: https://chat.whatsapp.com/SharedLink', ${recentSeconds * 1000}),
        (2, 201, 'Again: https://chat.whatsapp.com/SharedLink', ${recentSeconds * 1000}),
        (3, 201, 'Also: https://chat.whatsapp.com/OtherLink', ${oldSeconds * 1000}),
        (4, 202, 'Join: https://chat.whatsapp.com/SharedLink', ${recentSeconds * 1000});
    `);

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        {
          jidRowId: 102,
          subject: "Smaller Group",
          communityName: "Campus Community",
        },
        { jidRowId: 101, subject: "Larger Group", communityName: null },
        {
          jidRowId: 103,
          subject: "Campus Root",
          communityName: "Campus Community",
          isCommunityRoot: true,
        },
      ],
      30,
      nowSeconds * 1000,
    );

    expect(ranks.map((rank) => rank.subject)).toEqual([
      "Larger Group",
      "Smaller Group",
      "Campus Root",
    ]);
    // Community membership rides along so groups inside a community stay
    // identifiable, while the root flag marks the community's own row, which
    // is what the rank table colours blue.
    expect(ranks[0]?.communityName).toBeNull();
    expect(ranks[1]?.communityName).toBe("Campus Community");
    expect(ranks[1]?.isCommunityRoot).toBeUndefined();
    expect(ranks[1]?.isAnnouncement).toBeUndefined();
    const communityRoot = ranks.find((rank) => rank.subject === "Campus Root");
    expect(communityRoot?.isCommunityRoot).toBe(true);
    expect(communityRoot?.isAnnouncement).toBeUndefined();
    expect(ranks[0]?.totalMembers).toBe(3);
    expect(ranks[0]?.nigerianCount).toBe(2);
    expect(ranks[0]?.nigerianPercentage).toBe(66.7);
    expect(ranks[0]?.newMembers).toBe(2);
    expect(ranks[0]?.joinRatePerDay).toBe(0.07);
    expect(ranks[0]?.newNigerianCount).toBe(1);
    expect(ranks[0]?.newNigerianPercentage).toBe(50);
    // The invite posted 60 days ago is outside the 30 day window.
    expect(ranks[0]?.uniqueInviteLinks).toBe(1);
    expect(ranks[0]?.messagesPerDay).toBe(0.07);
    // Tiny groups earn a small, non-zero score instead of being scaled
    // against the best group in the room.
    expect(ranks[0]?.acceptanceScore).toBeGreaterThan(0);
    expect(ranks[0]?.acceptanceScore).toBeLessThan(1);
    expect(ranks[0]!.acceptanceScore).toBeGreaterThanOrEqual(
      ranks[1]!.acceptanceScore,
    );
    expect(ranks[1]?.uniqueInviteLinks).toBe(1);
    expect(ranks[1]?.messagesPerDay).toBe(0.03);
  });

  it("counts only conversation and discounts spam-heavy traffic", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, sender_jid_row_id INTEGER, from_me INTEGER, message_type INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE message_system (message_row_id INTEGER PRIMARY KEY, action_type INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server) VALUES
        (1, '2348011111111', 's.whatsapp.net'),
        (2, '2348022222222', 's.whatsapp.net'),
        (3, '2348033333333', 's.whatsapp.net');
      INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id)
        VALUES (101, 1), (101, 2), (101, 3), (102, 1), (102, 2), (102, 3);
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Spammy Group', 0),
        (202, 102, 'Honest Group', 0);
    `);

    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const values: string[] = [];
    let messageId = 1;
    // Spammy: one sender blasts the same long text, plus system rows and our
    // own messages that must not count as group activity.
    for (let i = 0; i < 60; i++) {
      values.push(
        `(${messageId++}, 201, 1, 0, 0, 'Buy followers now at a discount, dm me for details', ${recentSeconds * 1000})`,
      );
    }
    for (let i = 0; i < 40; i++) {
      values.push(
        `(${messageId++}, 201, NULL, 0, 7, NULL, ${recentSeconds * 1000})`,
      );
      sqlite.run(
        `INSERT INTO message_system (message_row_id) VALUES (${messageId - 1});`,
      );
    }
    for (let i = 0; i < 5; i++) {
      values.push(
        `(${messageId++}, 201, 1, 1, 0, 'my own message', ${recentSeconds * 1000})`,
      );
    }
    // Honest: ten senders each talk with varied text.
    const topics = [
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
    ];
    for (let sender = 1; sender <= 10; sender++) {
      for (let i = 0; i < 10; i++) {
        values.push(
          `(${messageId++}, 202, ${sender}, 0, 0, '${topics[i]} is worth discussing in detail today', ${recentSeconds * 1000})`,
        );
      }
    }
    sqlite.run(
      `INSERT INTO message (_id, chat_row_id, sender_jid_row_id, from_me, message_type, text_data, timestamp) VALUES ${values.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 101, subject: "Spammy Group" },
        { jidRowId: 102, subject: "Honest Group" },
      ],
      30,
      nowSeconds * 1000,
    );

    const spammy = ranks.find((rank) => rank.subject === "Spammy Group")!;
    const honest = ranks.find((rank) => rank.subject === "Honest Group")!;
    // 60 conversation messages over 30 days: system rows and own messages
    // are not group activity.
    expect(spammy.messagesPerDay).toBe(2);
    expect(spammy.spamShare).toBeGreaterThan(0.9);
    expect(spammy.effectiveMessagesPerDay).toBeLessThan(spammy.messagesPerDay);
    expect(honest.spamShare).toBe(0);
    expect(honest.acceptanceScore).toBeGreaterThan(spammy.acceptanceScore);
  });

  it("caps invite credit by the number of distinct invite senders", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, sender_jid_row_id INTEGER, from_me INTEGER, message_type INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server) VALUES
        (1, '2348011111111', 's.whatsapp.net'),
        (2, '2348022222222', 's.whatsapp.net'),
        (3, '2348033333333', 's.whatsapp.net'),
        (4, '2348044444444', 's.whatsapp.net'),
        (5, '2348055555555', 's.whatsapp.net');
      INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id)
        VALUES (101, 1), (101, 2), (101, 3), (101, 4), (101, 5),
               (102, 1), (102, 2), (102, 3), (102, 4), (102, 5);
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Blaster Group', 0),
        (202, 102, 'Sharer Group', 0);
    `);

    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const values: string[] = [];
    let messageId = 1;
    // One sender posts ten different invite codes.
    for (let i = 0; i < 10; i++) {
      values.push(
        `(${messageId++}, 201, 1, 0, 0, 'join https://chat.whatsapp.com/Blast${i}', ${recentSeconds * 1000})`,
      );
    }
    // Five senders post two different invite codes each.
    for (let sender = 1; sender <= 5; sender++) {
      for (let i = 0; i < 2; i++) {
        values.push(
          `(${messageId++}, 202, ${sender}, 0, 0, 'join https://chat.whatsapp.com/Share${sender}${i}', ${recentSeconds * 1000})`,
        );
      }
    }
    sqlite.run(
      `INSERT INTO message (_id, chat_row_id, sender_jid_row_id, from_me, message_type, text_data, timestamp) VALUES ${values.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 101, subject: "Blaster Group" },
        { jidRowId: 102, subject: "Sharer Group" },
      ],
      30,
      nowSeconds * 1000,
      {
        noveltyByGroup: new Map([
          [101, { novelPhones: 0, novelLinks: 10 }],
          [102, { novelPhones: 0, novelLinks: 10 }],
        ]),
      },
    );

    const blaster = ranks.find((rank) => rank.subject === "Blaster Group")!;
    const sharer = ranks.find((rank) => rank.subject === "Sharer Group")!;
    expect(blaster.inviteSenderCount).toBe(1);
    expect(sharer.inviteSenderCount).toBe(5);
    // Both groups saw ten novel links, but only the sharer's links come from
    // several members, so the blaster cannot claim the full invite signal.
    expect(sharer.acceptanceScore).toBeGreaterThan(blaster.acceptanceScore);
  });

  it("charges cross-group campaign copies to every group in the room", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, sender_jid_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server) VALUES
        (101, '120363000000000101', 'g.us'),
        (102, '120363000000000102', 'g.us'),
        (103, '120363000000000103', 'g.us'),
        (104, '120363000000000104', 'g.us'),
        (1, '2348011111111', 's.whatsapp.net'),
        (2, '2348022222222', 's.whatsapp.net'),
        (3, '2348033333333', 's.whatsapp.net'),
        (4, '2348044444444', 's.whatsapp.net'),
        (5, '2348055555555', 's.whatsapp.net');
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Campaign A', 0),
        (202, 102, 'Campaign B', 0),
        (203, 103, 'Campaign C', 0),
        (204, 104, 'Quiet Group', 0);
    `);
    for (const groupJid of [101, 102, 103, 104]) {
      for (let user = 1; user <= 5; user++) {
        sqlite.run(
          `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (?, ?)`,
          [groupJid, user],
        );
      }
    }

    const nowSeconds = 1_800_000_000;
    const base = nowSeconds - 2 * 24 * 60 * 60;
    // Sender 1 broadcasts one pitch into three groups within an hour.
    sqlite.run(
      `INSERT INTO message (chat_row_id, sender_jid_row_id, text_data, timestamp) VALUES
        (201, 1, 'Instant loan approval, no collateral, dm me on telegram now', ${base * 1000}),
        (202, 1, 'Instant loan approval, no collateral, dm me on telegram now', ${(base + 600) * 1000}),
        (203, 1, 'Instant loan approval, no collateral, dm me on telegram now', ${(base + 1800) * 1000}),
        (201, 2, 'Please I need friends around ikorodu, dm me', ${base * 1000}),
        (202, 2, 'Please I need friends around ikorodu, dm me', ${(base + 300) * 1000});`,
    );
    // Each group also has ordinary varied conversation so it is not empty.
    const topics = [
      "school",
      "market",
      "football",
      "weather",
      "music",
      "family",
      "work",
      "travel",
      "food",
      "movies",
    ];
    for (let i = 0; i < 10; i++) {
      sqlite.run(
        `INSERT INTO message (chat_row_id, sender_jid_row_id, text_data, timestamp) VALUES (?, ?, ?, ?)`,
        [
          201 + (i % 4),
          3 + (i % 3),
          `ordinary conversation about ${topics[i]} with some detail`,
          (base + i) * 1000,
        ],
      );
    }

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [101, 102, 103, 104].map((jidRowId) => ({
        jidRowId,
        subject: `Group ${jidRowId}`,
      })),
      30,
      nowSeconds * 1000,
    );
    const byJid = new Map(ranks.map((rank) => [rank.groupJidRowId, rank]));
    // Three groups in a day is a campaign; two groups is ordinary reposting.
    expect(byJid.get(101)!.spamShare).toBeGreaterThan(0);
    expect(byJid.get(102)!.spamShare).toBeGreaterThan(0);
    expect(byJid.get(103)!.spamShare).toBeGreaterThan(0);
    expect(byJid.get(104)!.spamShare).toBe(0);
    expect(byJid.get(101)!.effectiveMessagesPerDay).toBeLessThan(
      byJid.get(101)!.messagesPerDay,
    );
  });

  it("uses a community root's announcement record for its rank statistics", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server) VALUES
        (1, '2348011111111', 's.whatsapp.net'),
        (2, '2348022222222', 's.whatsapp.net'),
        (3, '14155552671', 's.whatsapp.net');
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Tech Community', 1),
        (202, 102, 'Tech Community Announcements', 3);
    `);
    const nowSeconds = 1_800_000_000;
    const oldSeconds = nowSeconds - 60 * 24 * 60 * 60;
    sqlite.run(`
      INSERT INTO group_participant_user
        (group_jid_row_id, user_jid_row_id, add_timestamp)
      VALUES
        (101, 1, ${oldSeconds}),
        (102, 1, ${oldSeconds}),
        (102, 2, ${oldSeconds}),
        (102, 3, ${oldSeconds});
    `);

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        {
          jidRowId: 101,
          subject: "Tech Community",
          communityName: "Tech Community",
          statsJidRowId: 102,
        },
      ],
      30,
      nowSeconds * 1000,
    );

    expect(ranks).toHaveLength(1);
    expect(ranks[0]?.groupJidRowId).toBe(101);
    expect(ranks[0]?.totalMembers).toBe(3);
    expect(ranks[0]?.nigerianCount).toBe(2);
    expect(ranks[0]?.nigerianPercentage).toBe(66.7);
  });

  it("recovers tenure from a join system message when the owner row is missing", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      CREATE TABLE message_system_group (message_row_id INTEGER PRIMARY KEY, is_me_joined INTEGER, group_history_last_counted_message_timestamp_ms INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server, type) VALUES
        (1, '2348011111111', 's.whatsapp.net', 11),
        (2, '2348022222222', 's.whatsapp.net', 0);
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Linked Community Group', 2);
      INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id)
        VALUES (101, 2);
    `);
    const nowSeconds = 1_800_000_000;
    const joinedSeconds = nowSeconds - 5 * 24 * 60 * 60;
    sqlite.run(`
      INSERT INTO message (_id, chat_row_id, text_data, timestamp)
        VALUES (1, 201, NULL, ${joinedSeconds * 1000});
      INSERT INTO message_system_group (message_row_id, is_me_joined)
        VALUES (1, 1);
    `);

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        {
          jidRowId: 101,
          subject: "Linked Community Group",
          communityName: null,
        },
      ],
      30,
      nowSeconds * 1000,
    );

    expect(ranks).toHaveLength(1);
    expect(ranks[0]?.tenureDays).not.toBeNull();
    expect(ranks[0]?.tenureDays).toBeCloseTo(5, 1);
  });

  it("handles scoring edge cases for tiny groups, large non-Nigerian groups, and stagnant rooms", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const oldSeconds = nowSeconds - 60 * 24 * 60 * 60;

    // JIDs 1..150 Nigerian, 151..350 non-Nigerian
    const jidValues: string[] = [];
    for (let i = 1; i <= 150; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net')`,
      );
    }
    for (let i = 151; i <= 350; i++) {
      jidValues.push(
        `(${i}, '14155${String(i).padStart(6, "0")}', 's.whatsapp.net')`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES ${jidValues.join(",")};`,
    );

    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (1, 1001, 'Elite Active', 0),
        (2, 1002, 'Stagnant Pool', 0),
        (3, 1003, 'Tiny 2-Member', 0),
        (4, 1004, 'Huge Non-NG Spam', 0),
        (5, 1005, 'Zero Members', 0);
    `);

    const participantValues: string[] = [];
    // 1001: 120 Nigerian (80 recent), 5 non-Nigerian -> high purity, strong growth
    for (let i = 1; i <= 120; i++) {
      participantValues.push(
        `(1001, ${i}, ${i <= 80 ? recentSeconds : oldSeconds})`,
      );
    }
    for (let i = 151; i <= 155; i++) {
      participantValues.push(`(1001, ${i}, ${oldSeconds})`);
    }
    // 1002: 120 Nigerian (only 2 recent), 5 non-Nigerian -> stagnant
    for (let i = 1; i <= 120; i++) {
      participantValues.push(
        `(1002, ${i}, ${i <= 2 ? recentSeconds : oldSeconds})`,
      );
    }
    for (let i = 151; i <= 155; i++) {
      participantValues.push(`(1002, ${i}, ${oldSeconds})`);
    }
    // 1003: 2 Nigerian, both recent -> tiny sample size
    participantValues.push(
      `(1003, 1, ${recentSeconds})`,
      `(1003, 2, ${recentSeconds})`,
    );
    // 1004: 20 Nigerian, 200 non-Nigerian -> mostly non-Nigerian
    for (let i = 1; i <= 20; i++) {
      participantValues.push(`(1004, ${i}, ${recentSeconds})`);
    }
    for (let i = 151; i <= 350; i++) {
      participantValues.push(`(1004, ${i}, ${recentSeconds})`);
    }
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${participantValues.join(",")};`,
    );

    const messageValues: string[] = [];
    for (let i = 1; i <= 60; i++) {
      messageValues.push(`(1, 'hello ${i}', ${recentSeconds * 1000})`);
      messageValues.push(`(2, 'hello ${i}', ${recentSeconds * 1000})`);
    }
    for (let i = 1; i <= 300; i++) {
      messageValues.push(
        `(4, 'spam https://chat.whatsapp.com/Code${i}', ${recentSeconds * 1000})`,
      );
    }
    messageValues.push(
      `(5, 'ghost https://chat.whatsapp.com/Ghost', ${recentSeconds * 1000})`,
    );
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 1005, subject: "Zero Members" },
        { jidRowId: 1003, subject: "Tiny 2-Member" },
        { jidRowId: 1004, subject: "Huge Non-NG Spam" },
        { jidRowId: 1002, subject: "Stagnant Pool" },
        { jidRowId: 1001, subject: "Elite Active" },
      ],
      30,
      nowSeconds * 1000,
    );

    expect(ranks.map((r) => r.subject)).toEqual([
      "Elite Active",
      "Stagnant Pool",
      "Tiny 2-Member",
      "Huge Non-NG Spam",
      "Zero Members",
    ]);
    // A pure but tiny group beats a large group that is overwhelmingly
    // non-Nigerian, because purity gates the whole score.
    expect(ranks[0]!.acceptanceScore).toBeGreaterThanOrEqual(4.5);
    expect(ranks[1]!.acceptanceScore).toBeGreaterThan(1.0);
    expect(ranks[1]!.acceptanceScore).toBeLessThan(4.5);
    expect(ranks[2]!.acceptanceScore).toBeLessThan(1.0);
    expect(ranks[3]!.acceptanceScore).toBe(0);
    expect(ranks[4]!.acceptanceScore).toBe(0);
  });

  it("treats hidden phones as unknown members instead of non-Nigerian ones", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const jidValues: string[] = [];
    const participantValues: string[] = [];
    // Hidden Phones: 200 members whose phone is not identifiable.
    for (let i = 1; i <= 200; i++) {
      jidValues.push(`(${i}, '200000${String(i).padStart(6, "0")}', 'lid')`);
      participantValues.push(`(101, ${i})`);
    }
    // Observed Mixed: 10 Nigerian and 190 non-Nigerian identifiable members.
    for (let i = 201; i <= 390; i++) {
      jidValues.push(
        `(${i}, '14155${String(i).padStart(6, "0")}', 's.whatsapp.net')`,
      );
      participantValues.push(`(102, ${i})`);
    }
    for (let i = 391; i <= 400; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net')`,
      );
      participantValues.push(`(102, ${i})`);
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES ${jidValues.join(",")};`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES ${participantValues.join(",")};`,
    );
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Hidden Phones', 0),
        (202, 102, 'Observed Mixed', 0);
    `);
    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const messageValues: string[] = [];
    for (let i = 1; i <= 20; i++) {
      messageValues.push(`(201, 'hello ${i}', ${recentSeconds * 1000})`);
      messageValues.push(`(202, 'hello ${i}', ${recentSeconds * 1000})`);
    }
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 101, subject: "Hidden Phones" },
        { jidRowId: 102, subject: "Observed Mixed" },
      ],
      30,
      nowSeconds * 1000,
    );

    const hidden = ranks.find((rank) => rank.subject === "Hidden Phones")!;
    const mixed = ranks.find((rank) => rank.subject === "Observed Mixed")!;
    // Unidentifiable members are uncertain, not observed non-Nigerian: the
    // hidden group keeps a non-zero score while a clearly mixed one earns 0.
    expect(hidden.acceptanceScore).toBeGreaterThan(0);
    expect(hidden.acceptanceScore).toBeGreaterThan(mixed.acceptanceScore);
    expect(mixed.acceptanceScore).toBe(0);
  });

  it("discounts members who are already saved contacts from audience reach", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const jidValues: string[] = [];
    const participantValues: string[] = [];
    const nigerianPhonesByGroup = new Map<number, string[]>();
    let jidRowId = 1;
    // Both groups have 90 Nigerian and 10 other members, but they share no
    // members, so saving one group's contacts cannot discount the other.
    for (const groupJidRowId of [101, 102]) {
      const nigerianPhones: string[] = [];
      for (let i = 0; i < 90; i++) {
        const phone = `23480${String(jidRowId).padStart(8, "0")}`;
        jidValues.push(`(${jidRowId}, '${phone}', 's.whatsapp.net')`);
        participantValues.push(
          `(${groupJidRowId}, ${jidRowId}, ${recentSeconds})`,
        );
        nigerianPhones.push(phone);
        jidRowId++;
      }
      for (let i = 0; i < 10; i++) {
        jidValues.push(
          `(${jidRowId}, '14155${String(jidRowId).padStart(6, "0")}', 's.whatsapp.net')`,
        );
        participantValues.push(
          `(${groupJidRowId}, ${jidRowId}, ${recentSeconds})`,
        );
        jidRowId++;
      }
      nigerianPhonesByGroup.set(groupJidRowId, nigerianPhones);
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES ${jidValues.join(",")};`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${participantValues.join(",")};`,
    );
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Saved Group', 0),
        (202, 102, 'Fresh Group', 0);
    `);
    const messageValues: string[] = [];
    for (let i = 1; i <= 20; i++) {
      messageValues.push(`(201, 'hello ${i}', ${recentSeconds * 1000})`);
      messageValues.push(`(202, 'hello ${i}', ${recentSeconds * 1000})`);
    }
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const groups = [
      { jidRowId: 101, subject: "Saved Group" },
      { jidRowId: 102, subject: "Fresh Group" },
    ];
    // Without the saved corpus the two groups are identical.
    const unsaved = await rankRoomGroups(db, groups, 30, nowSeconds * 1000);
    expect(unsaved[0]!.acceptanceScore).toBe(unsaved[1]!.acceptanceScore);

    // Every Nigerian member of Saved Group is already a saved contact.
    const savedPhones = new Set(
      nigerianPhonesByGroup.get(101)!.map((phone) => `+234${phone.slice(3)}`),
    );
    const ranks = await rankRoomGroups(db, groups, 30, nowSeconds * 1000, {
      savedPhones,
    });
    const saved = ranks.find((rank) => rank.subject === "Saved Group")!;
    const fresh = ranks.find((rank) => rank.subject === "Fresh Group")!;
    // The default score ignores the saved corpus, so both groups still match.
    expect(saved.acceptanceScore).toBe(fresh.acceptanceScore);
    // The strict score removes saved members from audience reach.
    expect(saved.strictAcceptanceScore!).toBeLessThan(
      fresh.strictAcceptanceScore!,
    );
    // The displayed percentage stays raw and honest.
    expect(saved.nigerianPercentage).toBe(fresh.nigerianPercentage);
  });

  it("keeps a group's score stable when other groups enter the room", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    const jidValues: string[] = [];
    for (let i = 1; i <= 60; i++) {
      // Members 26 to 30 are non-Nigerian, so the judged group is 25 of 30.
      jidValues.push(
        i >= 26 && i <= 30
          ? `(${i}, '14155${String(i).padStart(6, "0")}', 's.whatsapp.net')`
          : `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net')`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES ${jidValues.join(",")};`,
    );
    const participantValues: string[] = [];
    // 101 is the group being judged: 30 members, 25 Nigerian.
    for (let i = 1; i <= 25; i++) {
      participantValues.push(`(101, ${i})`);
    }
    for (let i = 26; i <= 30; i++) {
      participantValues.push(`(101, ${i})`);
    }
    // 102 is a much stronger group that only exists in the second call.
    for (let i = 1; i <= 60; i++) {
      participantValues.push(`(102, ${i})`);
    }
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES ${participantValues.join(",")};`,
    );
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (201, 101, 'Judged Group', 0),
        (202, 102, 'Stronger Group', 0);
    `);
    const nowSeconds = 1_800_000_000;
    const recentSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const messageValues: string[] = [];
    for (let i = 1; i <= 30; i++) {
      messageValues.push(`(201, 'hello ${i}', ${recentSeconds * 1000})`);
      messageValues.push(`(202, 'hello ${i}', ${recentSeconds * 1000})`);
    }
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const judgedAlone = await rankRoomGroups(
      db,
      [{ jidRowId: 101, subject: "Judged Group" }],
      30,
      nowSeconds * 1000,
    );
    const judgedTogether = await rankRoomGroups(
      db,
      [
        { jidRowId: 101, subject: "Judged Group" },
        { jidRowId: 102, subject: "Stronger Group" },
      ],
      30,
      nowSeconds * 1000,
    );

    // Absolute scales: the stronger group must not change the judged score.
    expect(
      judgedTogether.find((rank) => rank.subject === "Judged Group")!
        .acceptanceScore,
    ).toBe(judgedAlone[0]!.acceptanceScore);
  });

  it("normalizes window rates by how long the owner has been in each group", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const jidValues = [
      `(1, '2348011111111', 's.whatsapp.net', 11)`,
      `(100, '100000000000001', 'lid', NULL)`,
    ];
    for (let i = 2; i <= 17; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net', NULL)`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server, type) VALUES ${jidValues.join(",")};`,
    );
    sqlite.run(
      `INSERT INTO jid_map (lid_row_id, jid_row_id, sort_id) VALUES (100, 1, 1);`,
    );

    const nowSeconds = 1_800_000_000;
    const newJoinedSeconds = nowSeconds - 3 * 24 * 60 * 60;
    const lidJoinedSeconds = nowSeconds - 5 * 24 * 60 * 60;
    const oldJoinedSeconds = nowSeconds - 60 * 24 * 60 * 60;
    const recentJoinSeconds = nowSeconds - 1 * 24 * 60 * 60;
    const preJoinSeconds = nowSeconds - 20 * 24 * 60 * 60;

    const participantValues: string[] = [];
    // New Group: owner joined 3 days ago. Six members joined after the
    // owner, ten joined in the 30 day window before the owner joined.
    participantValues.push(`(201, 1, ${newJoinedSeconds})`);
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(201, ${i}, ${recentJoinSeconds})`);
    }
    for (let i = 8; i <= 17; i++) {
      participantValues.push(`(201, ${i}, ${preJoinSeconds})`);
    }
    // Old Group: owner joined 60 days ago, same recent join counts.
    participantValues.push(`(202, 1, ${oldJoinedSeconds})`);
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(202, ${i}, ${recentJoinSeconds})`);
    }
    for (let i = 8; i <= 17; i++) {
      participantValues.push(`(202, ${i}, ${oldJoinedSeconds})`);
    }
    // Unknown Tenure Group: no owner participant row at all.
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(203, ${i}, ${recentJoinSeconds})`);
    }
    for (let i = 8; i <= 17; i++) {
      participantValues.push(`(203, ${i}, ${preJoinSeconds})`);
    }
    // Lid Owner Group: the owner participant row uses the LID jid row
    // that jid_map links to the owner's phone jid row.
    participantValues.push(`(204, 100, ${lidJoinedSeconds})`);
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(204, ${i}, ${recentJoinSeconds})`);
    }
    for (let i = 8; i <= 11; i++) {
      participantValues.push(`(204, ${i}, ${preJoinSeconds})`);
    }
    // Zero and future owner timestamps are unusable and stay unknown.
    participantValues.push(`(205, 1, 0)`);
    participantValues.push(`(206, 1, ${nowSeconds + 10 * 24 * 60 * 60})`);
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(205, ${i}, ${recentJoinSeconds})`);
      participantValues.push(`(206, ${i}, ${recentJoinSeconds})`);
    }
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${participantValues.join(",")};`,
    );

    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (301, 201, 'New Group', 0),
        (302, 202, 'Old Group', 0),
        (303, 203, 'Unknown Tenure Group', 0),
        (304, 204, 'Lid Owner Group', 0),
        (305, 205, 'Zero Timestamp Group', 0),
        (306, 206, 'Future Timestamp Group', 0);
    `);

    const messageValues: string[] = [];
    for (let i = 1; i <= 29; i++) {
      messageValues.push(`(301, 'hello ${i}', ${recentJoinSeconds * 1000})`);
    }
    messageValues.push(
      `(301, 'join https://chat.whatsapp.com/ObservedLink', ${recentJoinSeconds * 1000})`,
    );
    for (let i = 1; i <= 5; i++) {
      messageValues.push(
        `(301, 'old https://chat.whatsapp.com/PreJoinLink${i}', ${preJoinSeconds * 1000})`,
      );
    }
    for (let i = 1; i <= 30; i++) {
      messageValues.push(`(302, 'hello ${i}', ${recentJoinSeconds * 1000})`);
      messageValues.push(`(303, 'hello ${i}', ${recentJoinSeconds * 1000})`);
    }
    messageValues.push(
      `(302, 'old https://chat.whatsapp.com/BeforeOldJoin', ${(nowSeconds - 70 * 24 * 60 * 60) * 1000})`,
    );
    for (let i = 1; i <= 10; i++) {
      messageValues.push(`(304, 'hello ${i}', ${recentJoinSeconds * 1000})`);
    }
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 201, subject: "New Group" },
        { jidRowId: 202, subject: "Old Group" },
        { jidRowId: 203, subject: "Unknown Tenure Group" },
        { jidRowId: 204, subject: "Lid Owner Group" },
        { jidRowId: 205, subject: "Zero Timestamp Group" },
        { jidRowId: 206, subject: "Future Timestamp Group" },
      ],
      30,
      nowSeconds * 1000,
    );

    expect(ranks.map((rank) => rank.subject)).toEqual([
      "New Group",
      "Unknown Tenure Group",
      "Lid Owner Group",
      "Old Group",
      "Future Timestamp Group",
      "Zero Timestamp Group",
    ]);

    const newGroup = ranks.find((rank) => rank.subject === "New Group")!;
    expect(newGroup.joinedAtMs).toBe(newJoinedSeconds * 1000);
    expect(newGroup.tenureDays).toBe(3);
    expect(newGroup.observationDays).toBe(7);
    expect(newGroup.newMembers).toBe(6);
    expect(newGroup.newNigerianCount).toBe(6);
    expect(newGroup.joinRatePerDay).toBe(0.86);
    expect(newGroup.messagesPerDay).toBe(4.29);
    expect(newGroup.uniqueInviteLinks).toBe(1);
    expect(newGroup.acceptanceScore).toBeGreaterThan(1);
    expect(newGroup.acceptanceScore).toBeGreaterThan(
      ranks.find((rank) => rank.subject === "Old Group")!.acceptanceScore,
    );

    const oldGroup = ranks.find((rank) => rank.subject === "Old Group")!;
    expect(oldGroup.joinedAtMs).toBe(oldJoinedSeconds * 1000);
    expect(oldGroup.tenureDays).toBe(60);
    expect(oldGroup.observationDays).toBe(30);
    expect(oldGroup.newMembers).toBe(6);
    expect(oldGroup.joinRatePerDay).toBe(0.2);
    expect(oldGroup.messagesPerDay).toBe(1);
    expect(oldGroup.uniqueInviteLinks).toBe(0);

    const unknownGroup = ranks.find(
      (rank) => rank.subject === "Unknown Tenure Group",
    )!;
    expect(unknownGroup.joinedAtMs).toBeNull();
    expect(unknownGroup.tenureDays).toBeNull();
    expect(unknownGroup.observationDays).toBe(30);
    expect(unknownGroup.newMembers).toBe(16);
    expect(unknownGroup.joinRatePerDay).toBe(0.53);
    expect(unknownGroup.messagesPerDay).toBe(1);

    const lidGroup = ranks.find((rank) => rank.subject === "Lid Owner Group")!;
    expect(lidGroup.joinedAtMs).toBe(lidJoinedSeconds * 1000);
    expect(lidGroup.tenureDays).toBe(5);
    expect(lidGroup.observationDays).toBe(7);
    expect(lidGroup.newMembers).toBe(6);
    expect(lidGroup.joinRatePerDay).toBe(0.86);
    expect(lidGroup.messagesPerDay).toBe(1.43);

    for (const subject of ["Zero Timestamp Group", "Future Timestamp Group"]) {
      const unusableGroup = ranks.find((rank) => rank.subject === subject)!;
      expect(unusableGroup.joinedAtMs).toBeNull();
      expect(unusableGroup.tenureDays).toBeNull();
      expect(unusableGroup.observationDays).toBe(30);
      expect(unusableGroup.newMembers).toBe(6);
    }

    const weekRanks = await rankRoomGroups(
      db,
      [
        { jidRowId: 201, subject: "New Group" },
        { jidRowId: 202, subject: "Old Group" },
        { jidRowId: 203, subject: "Unknown Tenure Group" },
        { jidRowId: 204, subject: "Lid Owner Group" },
        { jidRowId: 205, subject: "Zero Timestamp Group" },
        { jidRowId: 206, subject: "Future Timestamp Group" },
      ],
      7,
      nowSeconds * 1000,
    );
    const weekNewGroup = weekRanks.find(
      (rank) => rank.subject === "New Group",
    )!;
    expect(weekNewGroup.tenureDays).toBe(3);
    expect(weekNewGroup.observationDays).toBe(7);
    expect(weekNewGroup.newMembers).toBe(6);
    expect(weekNewGroup.joinRatePerDay).toBe(0.86);
    expect(weekNewGroup.messagesPerDay).toBe(4.29);
    expect(weekNewGroup.uniqueInviteLinks).toBe(1);
  });

  it("does not count the roster burst right after the owner joins as new members", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const jidValues = [`(1, '2348011111111', 's.whatsapp.net', 11)`];
    for (let i = 2; i <= 18; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net', NULL)`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server, type) VALUES ${jidValues.join(",")};`,
    );

    const nowSeconds = 1_800_000_000;
    const joinedSeconds = nowSeconds - 4 * 24 * 60 * 60;
    const burstFirstMs = (joinedSeconds + 2) * 1000;
    const laterSeconds = nowSeconds - 1 * 24 * 60 * 60;
    const values: string[] = [];
    // Burst Only: owner plus ten members written in the join burst.
    values.push(`(301, 1, ${joinedSeconds * 1000})`);
    for (let i = 2; i <= 11; i++)
      values.push(`(301, ${i}, ${burstFirstMs + i})`);
    // Burst Then Joins: the same burst plus two genuine joins a day ago.
    values.push(`(302, 1, ${joinedSeconds * 1000})`);
    for (let i = 2; i <= 11; i++)
      values.push(`(302, ${i}, ${burstFirstMs + i})`);
    values.push(`(302, 12, ${laterSeconds})`);
    values.push(`(302, 13, ${laterSeconds})`);
    // Real Growth: no burst near the join, five joins a day ago.
    values.push(`(303, 1, ${joinedSeconds * 1000})`);
    for (let i = 2; i <= 6; i++) values.push(`(303, ${i}, ${laterSeconds})`);
    // Late First Row: one join five minutes after the owner, outside the
    // burst start window, so it still counts.
    values.push(`(304, 1, ${joinedSeconds * 1000})`);
    values.push(`(304, 7, ${(joinedSeconds + 300) * 1000})`);
    // Boundary Group: a 2,000 ms gap stays in the burst, 2,001 ms ends it.
    values.push(`(305, 1, ${joinedSeconds * 1000})`);
    values.push(`(305, 8, ${joinedSeconds * 1000 + 2000})`);
    values.push(`(305, 9, ${joinedSeconds * 1000 + 4000})`);
    values.push(`(305, 10, ${joinedSeconds * 1000 + 6001})`);
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${values.join(",")};`,
    );

    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (401, 301, 'Burst Only', 0),
        (402, 302, 'Burst Then Joins', 0),
        (403, 303, 'Real Growth', 0),
        (404, 304, 'Late First Row', 0),
        (405, 305, 'Boundary Group', 0);
    `);

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 301, subject: "Burst Only" },
        { jidRowId: 302, subject: "Burst Then Joins" },
        { jidRowId: 303, subject: "Real Growth" },
        { jidRowId: 304, subject: "Late First Row" },
        { jidRowId: 305, subject: "Boundary Group" },
      ],
      30,
      nowSeconds * 1000,
    );
    const bySubject = (subject: string) =>
      ranks.find((rank) => rank.subject === subject)!;

    // The ten burst rows are real members, but they joined with the owner.
    const burstOnly = bySubject("Burst Only");
    expect(burstOnly.totalMembers).toBe(11);
    expect(burstOnly.nigerianCount).toBe(11);
    expect(burstOnly.newMembers).toBe(0);
    expect(burstOnly.newNigerianCount).toBe(0);
    expect(burstOnly.joinRatePerDay).toBe(0);
    expect(burstOnly.acceptanceScore).toBeLessThan(1);

    const burstThenJoins = bySubject("Burst Then Joins");
    expect(burstThenJoins.newMembers).toBe(2);
    expect(burstThenJoins.newNigerianCount).toBe(2);

    expect(bySubject("Real Growth").newMembers).toBe(5);
    expect(bySubject("Late First Row").newMembers).toBe(1);
    expect(bySubject("Boundary Group").newMembers).toBe(1);
  });

  it("drops burst members from joiner novelty and keeps real novel joiners", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const jidValues = [`(1, '2348011111111', 's.whatsapp.net', 11)`];
    for (let i = 2; i <= 13; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net', NULL)`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server, type) VALUES ${jidValues.join(",")};`,
    );

    const nowSeconds = 1_800_000_000;
    const joinedSeconds = nowSeconds - 4 * 24 * 60 * 60;
    const burstFirstMs = (joinedSeconds + 2) * 1000;
    const laterSeconds = nowSeconds - 1 * 24 * 60 * 60;
    const values: string[] = [];
    for (const gid of [306, 307]) {
      values.push(`(${gid}, 1, ${joinedSeconds * 1000})`);
      for (let i = 2; i <= 11; i++) {
        values.push(`(${gid}, ${i}, ${burstFirstMs + i})`);
      }
      values.push(`(${gid}, 12, ${laterSeconds})`);
      values.push(`(${gid}, 13, ${laterSeconds})`);
    }
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${values.join(",")};`,
    );
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (406, 306, 'Novel After Burst', 0),
        (407, 307, 'Novel In Burst', 0);
    `);

    const db = drizzle({ client: sqlite, schema });
    // Both groups have two novel phones. In the first they belong to the two
    // real joiners; in the second they belong to burst members, so they must
    // not survive as joiner novelty.
    const noveltyByGroup = new Map([
      [
        306,
        {
          novelPhones: 2,
          novelLinks: 0,
          novelPhoneKeys: new Set(["+2348000000012", "+2348000000013"]),
        },
      ],
      [
        307,
        {
          novelPhones: 2,
          novelLinks: 0,
          novelPhoneKeys: new Set(["+2348000000002", "+2348000000003"]),
        },
      ],
    ]);
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 306, subject: "Novel After Burst" },
        { jidRowId: 307, subject: "Novel In Burst" },
      ],
      30,
      nowSeconds * 1000,
      { noveltyByGroup },
    );

    const afterBurst = ranks.find(
      (rank) => rank.subject === "Novel After Burst",
    )!;
    const inBurst = ranks.find((rank) => rank.subject === "Novel In Burst")!;
    expect(afterBurst.newMembers).toBe(2);
    expect(inBurst.newMembers).toBe(2);
    expect(afterBurst.novelNigerianCount).toBe(2);
    expect(inBurst.novelNigerianCount).toBe(0);
    expect(afterBurst.acceptanceScore).toBeGreaterThan(inBurst.acceptanceScore);
  });

  it("resolves owner tenure from the props phone when no type 11 row exists", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE props (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);

    const jidValues: string[] = [
      `(1, '2348011111111', 's.whatsapp.net', NULL)`,
    ];
    for (let i = 2; i <= 11; i++) {
      jidValues.push(
        `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net', NULL)`,
      );
    }
    sqlite.run(
      `INSERT INTO jid (_id, user, server, type) VALUES ${jidValues.join(",")};`,
    );
    sqlite.run(
      `INSERT INTO props (key, value) VALUES ('my_jid', '2348011111111@s.whatsapp.net');`,
    );

    const nowSeconds = 1_800_000_000;
    const ownerJoinedSeconds = nowSeconds - 4 * 24 * 60 * 60;
    const recentJoinSeconds = nowSeconds - 1 * 24 * 60 * 60;
    const preJoinSeconds = nowSeconds - 20 * 24 * 60 * 60;

    const participantValues: string[] = [`(201, 1, ${ownerJoinedSeconds})`];
    for (let i = 2; i <= 7; i++) {
      participantValues.push(`(201, ${i}, ${recentJoinSeconds})`);
    }
    for (let i = 8; i <= 11; i++) {
      participantValues.push(`(201, ${i}, ${preJoinSeconds})`);
    }
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${participantValues.join(",")};`,
    );
    sqlite.run(`
      INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES
        (301, 201, 'Phone Owner Group', 0);
    `);
    const messageValues: string[] = [];
    for (let i = 1; i <= 14; i++) {
      messageValues.push(`(301, 'hello ${i}', ${recentJoinSeconds * 1000})`);
    }
    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
    );

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [{ jidRowId: 201, subject: "Phone Owner Group" }],
      30,
      nowSeconds * 1000,
    );

    expect(ranks[0]?.joinedAtMs).toBe(ownerJoinedSeconds * 1000);
    expect(ranks[0]?.tenureDays).toBe(4);
    expect(ranks[0]?.observationDays).toBe(7);
    expect(ranks[0]?.newMembers).toBe(6);
    expect(ranks[0]?.joinRatePerDay).toBe(0.86);
    expect(ranks[0]?.messagesPerDay).toBe(2);
  });

  it("applies observed starts in the parallel worker on a file backed database", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const testDbPath = join(tmpdir(), `rank_worker_tenure_${Date.now()}.db`);
    const nowSeconds = 1_800_000_000;
    const newJoinedSeconds = nowSeconds - 3 * 24 * 60 * 60;
    const oldJoinedSeconds = nowSeconds - 60 * 24 * 60 * 60;
    const recentJoinSeconds = nowSeconds - 1 * 24 * 60 * 60;
    const preJoinSeconds = nowSeconds - 20 * 24 * 60 * 60;
    let sqlite: InstanceType<typeof Database> | null = null;

    try {
      const rawDb = new Database(testDbPath, { create: true });
      rawDb.run(`
        CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
        CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
        CREATE TABLE chat (_id INTEGER PRIMARY KEY, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
        CREATE TABLE message (_id INTEGER PRIMARY KEY, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
        CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      `);

      const jidValues = [`(1, '2348011111111', 's.whatsapp.net', 11)`];
      for (let i = 2; i <= 17; i++) {
        jidValues.push(
          `(${i}, '23480${String(i).padStart(8, "0")}', 's.whatsapp.net', NULL)`,
        );
      }
      rawDb.run(
        `INSERT INTO jid (_id, user, server, type) VALUES ${jidValues.join(",")};`,
      );

      const workerGroups = [{ jidRowId: 1000, subject: "Worker New Group" }];
      const chatValues: string[] = [`(2000, 1000, 'Worker New Group', 0)`];
      for (let i = 1; i <= 31; i++) {
        workerGroups.push({
          jidRowId: 1000 + i,
          subject: `Filler Group ${i}`,
        });
        chatValues.push(`(${2000 + i}, ${1000 + i}, 'Filler Group ${i}', 0)`);
      }
      rawDb.run(
        `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES ${chatValues.join(",")};`,
      );

      const participantValues: string[] = [`(1000, 1, ${newJoinedSeconds})`];
      for (let i = 2; i <= 7; i++) {
        participantValues.push(`(1000, ${i}, ${recentJoinSeconds})`);
      }
      for (let i = 8; i <= 17; i++) {
        participantValues.push(`(1000, ${i}, ${preJoinSeconds})`);
      }
      for (let groupIndex = 1; groupIndex <= 31; groupIndex++) {
        const groupJidRowId = 1000 + groupIndex;
        participantValues.push(`(${groupJidRowId}, 1, ${oldJoinedSeconds})`);
        for (let i = 2; i <= 4; i++) {
          participantValues.push(
            `(${groupJidRowId}, ${i}, ${recentJoinSeconds})`,
          );
        }
      }
      rawDb.run(
        `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, add_timestamp) VALUES ${participantValues.join(",")};`,
      );

      const messageValues: string[] = [];
      for (let i = 1; i <= 29; i++) {
        messageValues.push(`(2000, 'hello ${i}', ${recentJoinSeconds * 1000})`);
      }
      messageValues.push(
        `(2000, 'join https://chat.whatsapp.com/ObservedLink', ${recentJoinSeconds * 1000})`,
      );
      for (let i = 1; i <= 5; i++) {
        messageValues.push(
          `(2000, 'old https://chat.whatsapp.com/PreJoinLink${i}', ${preJoinSeconds * 1000})`,
        );
      }
      rawDb.run(
        `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES ${messageValues.join(",")};`,
      );
      rawDb.close();

      sqlite = new Database(testDbPath);
      const db = drizzle({ client: sqlite, schema });
      const ranks = await rankRoomGroups(
        db,
        workerGroups,
        30,
        nowSeconds * 1000,
      );

      const workerNewGroup = ranks.find(
        (rank) => rank.subject === "Worker New Group",
      )!;
      expect(workerNewGroup.joinedAtMs).toBe(newJoinedSeconds * 1000);
      expect(workerNewGroup.tenureDays).toBe(3);
      expect(workerNewGroup.observationDays).toBe(7);
      expect(workerNewGroup.newMembers).toBe(6);
      expect(workerNewGroup.newNigerianCount).toBe(6);
      expect(workerNewGroup.joinRatePerDay).toBe(0.86);
      expect(workerNewGroup.messagesPerDay).toBe(4.29);
      expect(workerNewGroup.uniqueInviteLinks).toBe(1);
    } finally {
      sqlite?.close();
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        rmSync(`${testDbPath}${suffix}`, { force: true });
      }
    }
  });

  it("detects exited groups by participation status and exit system messages", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { getExitedGroupJids } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER UNIQUE, subject TEXT, group_type INTEGER, hidden INTEGER, archived INTEGER, participation_status INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER NOT NULL, from_me INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE message_system (message_row_id INTEGER PRIMARY KEY, action_type INTEGER);
    `);

    // JIDs:
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (1, '2348011111111', 's.whatsapp.net')`,
    );
    sqlite.run(
      `INSERT INTO jid (_id, user, server) VALUES (2, '14155552671', 's.whatsapp.net')`,
    );

    // Group 201: Active group (participation_status = 2)
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, participation_status) VALUES (1, 201, 'Active Group', 2)`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (201, 1), (201, 2)`,
    );

    // Group 202: Exited group via participation_status = 3
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, participation_status) VALUES (2, 202, 'Exited Status Group', 3)`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (202, 2)`,
    );

    // Group 203: Exited group via message_system action_type = 5 (from_me = 1)
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, participation_status) VALUES (3, 203, 'Exited Message Group', 2)`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id) VALUES (203, 2)`,
    );
    sqlite.run(
      `INSERT INTO message (_id, chat_row_id, from_me) VALUES (10, 3, 1)`,
    );
    sqlite.run(
      `INSERT INTO message_system (message_row_id, action_type) VALUES (10, 5)`,
    );

    const db = drizzle({ client: sqlite, schema });

    const exitedSet = getExitedGroupJids(db, [201, 202, 203]);
    expect(exitedSet.has(201)).toBe(false);
    expect(exitedSet.has(202)).toBe(true);
    expect(exitedSet.has(203)).toBe(true);
  });

  it("marks groups you left or were removed from as exited in room ranks", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { rankRoomGroups } = await import("../src/services/extractor");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, server TEXT NOT NULL, agent INTEGER, device INTEGER, type INTEGER, raw_string TEXT);
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER UNIQUE, subject TEXT, group_type INTEGER, participation_status INTEGER);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER NOT NULL, sender_jid_row_id INTEGER, from_me INTEGER, message_type INTEGER, text_data TEXT, timestamp INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER NOT NULL, user_jid_row_id INTEGER NOT NULL, rank INTEGER, pending INTEGER, add_timestamp INTEGER);
    `);
    sqlite.run(`
      INSERT INTO jid (_id, user, server, type) VALUES
        (1, '2348000000000', 's.whatsapp.net', 11),
        (2, '2348011111111', 's.whatsapp.net', 0),
        (3, '2348022222222', 's.whatsapp.net', 0);
      INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id)
        VALUES (101, 1), (101, 2), (101, 3), (102, 2), (102, 3);
      INSERT INTO chat (_id, jid_row_id, subject, group_type, participation_status) VALUES
        (1, 101, 'Still In', 0, 2),
        (2, 102, 'Left Behind', 0, 3);
    `);

    const db = drizzle({ client: sqlite, schema });
    const ranks = await rankRoomGroups(
      db,
      [
        { jidRowId: 101, subject: "Still In" },
        { jidRowId: 102, subject: "Left Behind" },
      ],
      30,
      1_800_000_000_000,
    );

    const bySubject = new Map(ranks.map((rank) => [rank.subject, rank]));
    // The owner is a participant of 101, so it stays a candidate. For 102
    // the chat says the group was left, so it is listed but not a candidate.
    expect(bySubject.get("Still In")?.isExited).toBe(false);
    expect(bySubject.get("Left Behind")?.isExited).toBe(true);
  });

  it("silently migrates legacy group rowIds to unique WhatsApp JIDs when reliably resolvable", async () => {
    const { resolveRoomGroups } = await import("../src/services/extractor");
    const { getRoomById, saveRoom } =
      await import("../src/services/wape-store");

    const availableGroups = [
      {
        jidRowId: 10,
        jidString: "120363011111111111@g.us",
        subject: "Exact Match Group",
        groupType: 0,
        communityName: null,
        participantCount: 15,
      },
      {
        jidRowId: 20, // Row ID 20 in new DB
        jidString: "120363022222222222@g.us",
        subject: "Displaced Subject Match",
        groupType: 0,
        communityName: null,
        participantCount: 8,
      },
      {
        jidRowId: 30,
        jidString: "120363033333333333@g.us",
        subject: "Duplicate Name",
        groupType: 0,
        communityName: null,
        participantCount: 5,
      },
      {
        jidRowId: 31,
        jidString: "120363044444444444@g.us",
        subject: "Duplicate Name",
        groupType: 0,
        communityName: null,
        participantCount: 12,
      },
    ];

    const testRoom = {
      id: "migration-test-room",
      // Entry 0: 10 + "Exact Match Group" -> should resolve to 120363011111111111@g.us
      // Entry 1: 999 (old row ID) + "Displaced Subject Match" -> should resolve to 120363022222222222@g.us
      // Entry 2: 888 (old row ID) + "Duplicate Name" -> ambiguous, should remain 888
      // Entry 3: "120363011111111111@g.us" -> already string JID
      groupIds: [10, 999, 888, "120363011111111111@g.us"],
      groupNames: [
        "Exact Match Group",
        "Displaced Subject Match",
        "Duplicate Name",
        "Exact Match Group",
      ],
      targetList: "migration-test-room.txt",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    saveRoom(testRoom);

    const result = resolveRoomGroups(testRoom, availableGroups);

    expect(result.hasMigrated).toBe(true);
    expect(result.activeCount).toBe(3); // Entry 0, 1, 3 active
    expect(result.missingCount).toBe(1); // Entry 2 missing (ambiguous row 888 not in DB)

    // Verify room in-memory migration
    expect(testRoom.groupIds[0]).toBe("120363011111111111@g.us");
    expect(testRoom.groupIds[1]).toBe("120363022222222222@g.us");
    expect(testRoom.groupIds[2]).toBe(888); // Unreliable match kept as number
    expect(testRoom.groupIds[3]).toBe("120363011111111111@g.us");

    // Verify persisted room in rooms.json
    const persisted = getRoomById("migration-test-room");
    expect(persisted).not.toBeNull();
    expect(persisted?.groupIds?.[0]).toBe("120363011111111111@g.us");
    expect(persisted?.groupIds?.[1]).toBe("120363022222222222@g.us");
    expect(persisted?.groupIds?.[2]).toBe(888);
  });

  it("discovers backups and sorts them by date landed on drive (newest first)", () => {
    const wapeDir = getWapeDir();

    const olderFile = join(wapeDir, "msgstore-2023-01-01.1.db.crypt14");
    const newerFile = join(wapeDir, "msgstore-2023-06-01.1.db.crypt14");

    writeFileSync(olderFile, "fake backup 1");
    // sleep tiny bit or touch mtime
    const now = Date.now();
    const olderTime = new Date(now - 100000);
    const newerTime = new Date(now);

    utimesSync(olderFile, olderTime, olderTime);

    writeFileSync(newerFile, "fake backup 2");
    utimesSync(newerFile, newerTime, newerTime);

    const discovered = discoverMsgstoreBackups();
    expect(discovered.length).toBeGreaterThanOrEqual(2);
    const olderIdx = discovered.indexOf(olderFile);
    const newerIdx = discovered.indexOf(newerFile);

    expect(newerIdx).toBeLessThan(olderIdx);

    unlinkSync(olderFile);
    unlinkSync(newerFile);
  });

  it("handles copyToClipboard without throwing error in any environment", async () => {
    const res = await copyToClipboard(
      "0801 234 5678  [NEW]\n0802 345 6789  [NEW]",
    );
    expect(typeof res).toBe("boolean");
  });

  it("guarantees WhatsApp owner phone identification via JID type 11", async () => {
    const { getDatabase } = await import("../src/db");
    const { detectWhatsAppOwnerPhone } =
      await import("../src/services/extractor");
    const { Database } = await import("bun:sqlite");

    const testDbPath = join(tmpdir(), `owner_test_${Date.now()}.db`);
    const rawDb = new Database(testDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE jid (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT NOT NULL,
        server TEXT NOT NULL,
        agent INTEGER,
        device INTEGER,
        type INTEGER,
        raw_string TEXT
      );
      INSERT INTO jid (user, server, type) VALUES ('2348039876543', 's.whatsapp.net', 11);
      INSERT INTO jid (user, server, type) VALUES ('2348011111111', 's.whatsapp.net', 0);
    `);
    rawDb.close();

    const db = getDatabase(testDbPath);
    const owner = await detectWhatsAppOwnerPhone(db);
    expect(owner).toBe("+2348039876543");

    unlinkSync(testDbPath);
  });

  it("identifies the backup owner from a lid_me self row resolved through jid_map", async () => {
    const { getDatabase } = await import("../src/db");
    const { detectWhatsAppOwnerIdentity, detectWhatsAppOwnerPhone } =
      await import("../src/services/extractor");
    const { Database } = await import("bun:sqlite");

    const testDbPath = join(tmpdir(), `owner_lid_me_${Date.now()}.db`);
    const rawDb = new Database(testDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE jid (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT NOT NULL,
        server TEXT NOT NULL,
        agent INTEGER,
        device INTEGER,
        type INTEGER,
        raw_string TEXT
      );
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      INSERT INTO jid (_id, user, server, type) VALUES (1, '2348000000000', 'status_me', 0);
      INSERT INTO jid (_id, user, server, type) VALUES (2, '123456789012345', 'lid_me', 11);
      INSERT INTO jid (_id, user, server, type) VALUES (3, '2348055555555', 's.whatsapp.net', 0);
      INSERT INTO jid_map (lid_row_id, jid_row_id) VALUES (2, 3);
    `);
    rawDb.close();

    const db = getDatabase(testDbPath);
    const identity = await detectWhatsAppOwnerIdentity(db);
    expect(identity.lid).toBe("123456789012345");
    expect(identity.phone).toBe("+2348055555555");
    expect(await detectWhatsAppOwnerPhone(db)).toBe("+2348055555555");

    unlinkSync(testDbPath);
  });

  it("pairs a type 11 phone owner with its LID through the reverse jid_map", async () => {
    const { getDatabase } = await import("../src/db");
    const { detectWhatsAppOwnerIdentity } =
      await import("../src/services/extractor");
    const { Database } = await import("bun:sqlite");

    const testDbPath = join(tmpdir(), `owner_reverse_lid_${Date.now()}.db`);
    const rawDb = new Database(testDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE jid (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT NOT NULL,
        server TEXT NOT NULL,
        agent INTEGER,
        device INTEGER,
        type INTEGER,
        raw_string TEXT
      );
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      INSERT INTO jid (_id, user, server, type) VALUES (1, '198765432109876', 'lid', 0);
      INSERT INTO jid (_id, user, server, type) VALUES (2, '2348066666666', 's.whatsapp.net', 11);
      INSERT INTO jid_map (lid_row_id, jid_row_id) VALUES (1, 2);
    `);
    rawDb.close();

    const db = getDatabase(testDbPath);
    const identity = await detectWhatsAppOwnerIdentity(db);
    expect(identity.phone).toBe("+2348066666666");
    expect(identity.lid).toBe("198765432109876");

    unlinkSync(testDbPath);
  });

  it("treats a props my_jid on the lid namespace as a LID, not a phone number", async () => {
    const { getDatabase } = await import("../src/db");
    const { detectWhatsAppOwnerIdentity } =
      await import("../src/services/extractor");
    const { Database } = await import("bun:sqlite");

    const testDbPath = join(tmpdir(), `owner_props_lid_${Date.now()}.db`);
    const rawDb = new Database(testDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE jid (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT NOT NULL,
        server TEXT NOT NULL,
        agent INTEGER,
        device INTEGER,
        type INTEGER,
        raw_string TEXT
      );
      CREATE TABLE jid_map (lid_row_id INTEGER PRIMARY KEY, jid_row_id INTEGER NOT NULL, sort_id INTEGER);
      CREATE TABLE props (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO jid (_id, user, server, type) VALUES (1, '999888777666555', 'lid', 0);
      INSERT INTO jid (_id, user, server, type) VALUES (2, '2348077777777', 's.whatsapp.net', 0);
      INSERT INTO jid_map (lid_row_id, jid_row_id) VALUES (1, 2);
      INSERT INTO props (key, value) VALUES ('my_jid', '999888777666555@lid');
    `);
    rawDb.close();

    const db = getDatabase(testDbPath);
    const identity = await detectWhatsAppOwnerIdentity(db);
    expect(identity.lid).toBe("999888777666555");
    expect(identity.phone).toBe("+2348077777777");

    unlinkSync(testDbPath);
  });

  it("reuses a one-off label for the same owner matched by phone or by LID", async () => {
    const { recordScanProvenance, findKnownOneoffLabel } =
      await import("../src/services/wape-store");

    const ownerPhone = "+2348090001111";
    const ownerLid = "112233445566778";

    // The owner's own primary collection never counts as a known one-off.
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      ownerPhone,
      groups: [
        {
          jid: "120363900000@g.us",
          subject: "Primary Fingerprint Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });
    expect(findKnownOneoffLabel({ ownerPhone })).toBeNull();

    recordScanProvenance({
      type: "oneoff",
      label: "Peter Fingerprint Test",
      ownerPhone,
      ownerLid,
      groups: [
        {
          jid: "120363900001@g.us",
          subject: "Peter Fingerprint Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });

    expect(findKnownOneoffLabel({ ownerPhone })).toBe("Peter Fingerprint Test");
    expect(findKnownOneoffLabel({ ownerLid })).toBe("Peter Fingerprint Test");
    // A later backup after a phone number change still matches on the LID.
    expect(
      findKnownOneoffLabel({
        ownerPhone: "+2348090002222",
        ownerLid,
      }),
    ).toBe("Peter Fingerprint Test");
    expect(findKnownOneoffLabel({ ownerPhone: "+2348090009999" })).toBeNull();
    expect(findKnownOneoffLabel({})).toBeNull();

    // A generic unlabeled scan recorded afterwards must not hide the label.
    recordScanProvenance({
      type: "oneoff",
      label: "One-off Backup",
      ownerPhone,
      ownerLid,
      groups: [
        {
          jid: "120363900002@g.us",
          subject: "Peter Generic Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });
    expect(findKnownOneoffLabel({ ownerPhone })).toBe("Peter Fingerprint Test");

    // A backup carrying Peter's old number with an unknown LID must not
    // resolve to Peter: numbers get recycled, LIDs stay with the account.
    expect(
      findKnownOneoffLabel({
        ownerPhone,
        ownerLid: "999000111222333",
      }),
    ).toBeNull();

    // When phone and LID point at different people, the LID wins.
    recordScanProvenance({
      type: "oneoff",
      label: "Other Fingerprint Test",
      ownerPhone: "+2348090005555",
      ownerLid: "667788990011223",
      groups: [
        {
          jid: "120363900004@g.us",
          subject: "Other Fingerprint Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });
    expect(
      findKnownOneoffLabel({
        ownerPhone,
        ownerLid: "667788990011223",
      }),
    ).toBe("Other Fingerprint Test");
  });

  it("backfills the owner LID onto a legacy one-off source recorded by phone only", async () => {
    const { recordScanProvenance, findKnownOneoffLabel } =
      await import("../src/services/wape-store");

    const ownerPhone = "+2348090003333";
    const ownerLid = "223344556677889";

    // Recorded in national format, as older scans stored it verbatim. The
    // international form detected in a later backup must still match.
    recordScanProvenance({
      type: "oneoff",
      label: "Legacy Peter Fingerprint",
      ownerPhone: "08090003333",
      groups: [
        {
          jid: "120363900003@g.us",
          subject: "Legacy Peter Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });
    expect(findKnownOneoffLabel({ ownerPhone })).toBe(
      "Legacy Peter Fingerprint",
    );
    expect(findKnownOneoffLabel({ ownerLid })).toBeNull();

    // The next scan of the same source carries the LID the old row lacked.
    recordScanProvenance({
      type: "oneoff",
      label: "Legacy Peter Fingerprint",
      ownerPhone,
      ownerLid,
      groups: [
        {
          jid: "120363900003@g.us",
          subject: "Legacy Peter Group",
          communityName: null,
          phones: ["+2348090007777"],
        },
      ],
    });
    expect(findKnownOneoffLabel({ ownerLid })).toBe("Legacy Peter Fingerprint");
  });

  it("stores the owner LID for batch room scans so later backups resolve by LID", async () => {
    const { syncRoomsBatchToStore, findKnownOneoffLabel } =
      await import("../src/services/wape-store");

    syncRoomsBatchToStore({
      scanType: "oneoff",
      sourceLabel: "Batch Peter Fingerprint",
      ownerPhone: null,
      ownerLid: "334455667788990",
      rooms: [],
      provenanceGroups: [],
    });

    expect(findKnownOneoffLabel({ ownerLid: "334455667788990" })).toBe(
      "Batch Peter Fingerprint",
    );
    expect(findKnownOneoffLabel({ ownerPhone: "+2348090004444" })).toBeNull();
  });

  it("records and retrieves contact group provenance across multiple backups and one-offs", async () => {
    const {
      recordScanProvenance,
      getContactProvenance,
      saveContactsToList,
      saveRoom,
    } = await import("../src/services/wape-store");

    saveContactsToList("main", new Set(["+2348012345678"]));
    saveContactsToList("real-estate", new Set(["+2348012345678"]));

    saveRoom({
      id: "investors-room",
      groupIds: ["120363011111111111@g.us"],
      groupNames: ["Landlords Forum"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // 1. Primary scan
    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      ownerPhone: "+2348031112222",
      groups: [
        {
          jid: "120363011111111111@g.us",
          subject: "Landlords Forum",
          communityName: "Real Estate Hub",
          phones: ["+2348012345678", "+2348099999999"],
        },
        {
          jid: "120363022222222222@g.us",
          subject: "Lekki Residents",
          communityName: null,
          phones: ["+2348012345678"],
        },
      ],
    });

    // 2. One-off scan for Alice
    recordScanProvenance({
      type: "oneoff",
      label: "Alice Work Phone",
      ownerPhone: "+2348039876543",
      groups: [
        {
          jid: "120363033333333333@g.us",
          subject: "Crypto Traders Lagos",
          communityName: null,
          phones: ["+2348012345678"],
        },
        {
          jid: "120363044444444444@g.us",
          subject: "Tech Founders Hub",
          communityName: "Tech Hub",
          phones: ["+2348012345678"],
        },
      ],
    });

    const provenance = getContactProvenance("08012345678");
    expect(provenance).not.toBeNull();
    expect(provenance?.phone).toBe("+2348012345678");
    expect(provenance?.totalGroupsCount).toBe(4);
    expect(provenance?.sources.length).toBe(2);

    const oneoffSource = provenance?.sources.find(
      (s) => s.sourceType === "oneoff",
    );
    expect(oneoffSource).toBeDefined();
    expect(oneoffSource?.sourceLabel).toBe("Alice Work Phone");
    expect(oneoffSource?.ownerPhone).toBe("+2348039876543");
    expect(oneoffSource?.groups.length).toBe(2);

    expect(provenance?.lists).toContain("main");
    expect(provenance?.lists).toContain("real-estate");

    const landlordsGroup = provenance?.groups.find(
      (g) => g.subject === "Landlords Forum",
    );
    expect(landlordsGroup?.rooms).toContain("investors-room");
    expect(provenance?.rooms).toContain("investors-room");

    const unassignedGroup = provenance?.groups.find(
      (g) => g.subject === "Crypto Traders Lagos",
    );
    expect(unassignedGroup?.rooms).toEqual([]);
  });

  it("does not attribute a contact group to a room by subject name when the group JID is not in that room", async () => {
    const { recordScanProvenance, getContactProvenance, saveRoom } =
      await import("../src/services/wape-store");

    saveRoom({
      id: "gunner",
      groupIds: ["120363000000000001@g.us"],
      groupNames: ["Developers Hub"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    recordScanProvenance({
      type: "primary",
      label: "Primary Backup",
      ownerPhone: "+2348000000000",
      groups: [
        {
          jid: "120363000000000001@g.us",
          subject: "Developers Hub",
          communityName: null,
          phones: ["+2347071673743"],
        },
        {
          jid: "120363000000000999@g.us",
          subject: "Developers Hub",
          communityName: null,
          phones: ["+2347071673743"],
        },
      ],
    });

    const provenance = getContactProvenance("07071673743");
    expect(provenance).not.toBeNull();

    const inRoom = provenance?.groups.find(
      (g) => g.jid === "120363000000000001@g.us",
    );
    expect(inRoom?.rooms).toEqual(["gunner"]);

    const notInRoom = provenance?.groups.find(
      (g) => g.jid === "120363000000000999@g.us",
    );
    expect(notInRoom?.rooms).toEqual([]);
    expect(provenance?.rooms).toEqual(["gunner"]);
  });

  it("migrates all legacy text lists, rooms, links, and ignored groups to SQLite on first run", async () => {
    const originalHome = process.env.WAPE_HOME;
    const migrationDir = join(tmpdir(), `test_migration_${Date.now()}`);
    mkdirSync(join(migrationDir, "lists"), { recursive: true });

    // Seed legacy text lists
    writeFileSync(
      join(migrationDir, "lists", "main.txt"),
      "08031111111\n08032222222\n",
    );
    writeFileSync(
      join(migrationDir, "lists", "vip.txt"),
      "08032222222\n08033333333\n",
    );

    // Seed legacy rooms.json
    writeFileSync(
      join(migrationDir, "rooms.json"),
      JSON.stringify({
        version: "1.0.0",
        rooms: [
          {
            id: "migrated-room",
            groupNames: ["Group A"],
            groupIds: ["120363011111111111@g.us"],
            targetList: "migrated-room.txt",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      }),
    );

    // Seed legacy links.json
    writeFileSync(
      join(migrationDir, "links.json"),
      JSON.stringify({
        version: "1.0.0",
        links: ["https://chat.whatsapp.com/TEST12345"],
      }),
    );

    // Seed legacy ignored-groups.json
    writeFileSync(
      join(migrationDir, "ignored-groups.json"),
      JSON.stringify({
        version: "1.0.0",
        groups: [
          {
            jid: "120363099999999999@g.us",
            subject: "Spam Group",
            ignoredAt: Date.now(),
          },
        ],
      }),
    );

    process.env.WAPE_HOME = migrationDir;
    const { getContactsFromList, getRooms, getSavedLinks, getIgnoredGroups } =
      await import("../src/services/wape-store");

    const mainContacts = getContactsFromList("main");
    expect(mainContacts.size).toBe(2);
    expect(mainContacts.has("+2348031111111")).toBe(true);

    const vipContacts = getContactsFromList("vip");
    expect(vipContacts.size).toBe(2);
    expect(vipContacts.has("+2348033333333")).toBe(true);

    const rooms = getRooms();
    expect(rooms.length).toBe(1);
    expect(rooms[0]?.id).toBe("migrated-room");

    const links = getSavedLinks();
    expect(links).toContain("https://chat.whatsapp.com/TEST12345");

    const ignored = getIgnoredGroups();
    expect(ignored.length).toBe(1);
    expect(ignored[0]?.jid).toBe("120363099999999999@g.us");

    // Clean up
    rmSync(migrationDir, { recursive: true, force: true });
    process.env.WAPE_HOME = originalHome;
  });

  it("stores, retrieves, and clears defaultCompareRooms in config.json", async () => {
    const { saveAppConfig, getAppConfig } =
      await import("../src/services/wape-store");

    saveAppConfig({
      defaultCompareRooms: ["room-alpha", "room-beta"],
    });

    let cfg = getAppConfig();
    expect(cfg.defaultCompareRooms).toEqual(["room-alpha", "room-beta"]);

    saveAppConfig({
      clearDefaultCompare: true,
    });

    cfg = getAppConfig();
    expect(cfg.defaultCompareRooms).toBeUndefined();
  });

  it("identifies international (non-Nigerian) WhatsApp account owners", async () => {
    const { getDatabase } = await import("../src/db");
    const { detectWhatsAppOwnerPhone } =
      await import("../src/services/extractor");
    const { normalizeOwnerPhoneNumber } = await import("../src/services/phone");
    const { Database } = await import("bun:sqlite");

    expect(normalizeOwnerPhoneNumber("14155552671")).toBe("+14155552671");
    expect(normalizeOwnerPhoneNumber("+447911123456")).toBe("+447911123456");
    expect(normalizeOwnerPhoneNumber("08031234567")).toBe("+2348031234567");

    const testDbPath = join(tmpdir(), `intl_owner_test_${Date.now()}.db`);
    const rawDb = new Database(testDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE jid (
        _id INTEGER PRIMARY KEY AUTOINCREMENT,
        user TEXT NOT NULL,
        server TEXT NOT NULL,
        agent INTEGER,
        device INTEGER,
        type INTEGER,
        raw_string TEXT
      );
      INSERT INTO jid (user, server, type) VALUES ('14155552671', 's.whatsapp.net', 11);
    `);
    rawDb.close();

    const db = getDatabase(testDbPath);
    const owner = await detectWhatsAppOwnerPhone(db);
    expect(owner).toBe("+14155552671");

    unlinkSync(testDbPath);
  });

  it("normalizes list file paths properly and preserves total contact counts across scans", async () => {
    const { normalizeListName, resolveListFilePath, getWapeListsDir } =
      await import("../src/services/wape-store");
    const { mergeContactsIntoFile, readContactsFromFile } =
      await import("../src/services/file-manager");

    const listsDir = getWapeListsDir();
    const fullNormPath = join(listsDir, "norm.txt");

    expect(normalizeListName(fullNormPath)).toBe("norm");
    expect(normalizeListName("norm.txt")).toBe("norm");
    expect(normalizeListName("norm")).toBe("norm");
    expect(normalizeListName(join(listsDir, "main.txt"))).toBe("main");

    // Seed list 'sample' with 3 contacts
    const samplePath = resolveListFilePath("sample.txt");
    mergeContactsIntoFile(
      samplePath,
      new Set(["08031111111", "08032222222", "08033333333"]),
    );

    const read1 = readContactsFromFile(samplePath);
    expect(read1.size).toBe(3);

    // Scan again with an overlapping number using absolute path
    const report = mergeContactsIntoFile(
      samplePath,
      new Set(["08033333333", "08034444444"]),
    );

    expect(report.uniqueExtractsCount).toBe(2);
    expect(report.addedCount).toBe(1);
    expect(report.totalCount).toBe(4);

    const read2 = readContactsFromFile(samplePath);
    expect(read2.size).toBe(4);
  });

  it("formats provenance group items with communities and one-off source metadata", async () => {
    const { formatProvenanceGroupItem } =
      await import("../src/cli/room-manager");

    // 1. Standalone group from primary backup
    const standaloneGroup = {
      jid: "120363011111111111@g.us",
      subject: "Lekki Residents",
      communityName: null,
      sources: [
        {
          sourceType: "primary",
          sourceLabel: "Primary Backup",
          ownerPhone: null,
          scannedAt: Date.now(),
        },
      ],
    };
    const standaloneResult = formatProvenanceGroupItem(standaloneGroup);
    expect(standaloneResult).toContain("Lekki Residents");
    expect(standaloneResult).toContain("[Standalone]");

    // 2. Group with parent community
    const communityGroup = {
      jid: "120363022222222222@g.us",
      subject: "Landlords Forum",
      communityName: "Real Estate Hub",
      sources: [
        {
          sourceType: "primary",
          sourceLabel: "Primary Backup",
          ownerPhone: null,
          scannedAt: Date.now(),
        },
      ],
    };
    const communityResult = formatProvenanceGroupItem(communityGroup);
    expect(communityResult).toContain("Landlords Forum");
    expect(communityResult).toContain("Real Estate Hub");

    // 3. Group with one-off source and owner phone
    const oneoffGroup = {
      jid: "120363033333333333@g.us",
      subject: "Tech Founders Hub",
      communityName: "Tech Hub",
      sources: [
        {
          sourceType: "oneoff",
          sourceLabel: "Alice Work Phone",
          ownerPhone: "+2348039876543",
          scannedAt: Date.now(),
        },
      ],
    };
    const oneoffResult = formatProvenanceGroupItem(oneoffGroup);
    expect(oneoffResult).toContain("Tech Founders Hub");
    expect(oneoffResult).toContain("Tech Hub");
    expect(oneoffResult).toContain("One-off: Alice Work Phone");
    expect(oneoffResult).toContain("0803 987 6543");

    // 4. Group with single room
    const singleRoomGroup = {
      ...standaloneGroup,
      rooms: ["gunner"],
    };
    const singleRoomResult = formatProvenanceGroupItem(singleRoomGroup);
    expect(singleRoomResult).toContain("[Room: gunner]");

    // 5. Group with multiple rooms
    const multiRoomGroup = {
      ...standaloneGroup,
      rooms: ["gunner", "norm"],
    };
    const multiRoomResult = formatProvenanceGroupItem(multiRoomGroup);
    expect(multiRoomResult).toContain("[Rooms: gunner, norm]");

    // 6. Group with no rooms
    const noRoomGroup = {
      ...standaloneGroup,
      rooms: [],
    };
    const noRoomResult = formatProvenanceGroupItem(noRoomGroup);
    expect(noRoomResult).toContain("[No Room]");

    // 7. Suppress rooms with showRooms: false
    const suppressedResult = formatProvenanceGroupItem(singleRoomGroup, {
      showRooms: false,
    });
    expect(suppressedResult).not.toContain("[Room: gunner]");
  });

  it("prints contact source report correctly", async () => {
    const { printContactSourceReport } =
      await import("../src/cli/room-manager");

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    try {
      printContactSourceReport(
        {
          phone: "+2348012345678",
          totalGroupsCount: 1,
          groups: [
            {
              jid: "120363011111111111@g.us",
              subject: "Real Estate VIP",
              communityName: "Real Estate Community",
              sources: [
                {
                  sourceType: "primary",
                  sourceLabel: "Primary Backup",
                  ownerPhone: null,
                  scannedAt: Date.now(),
                },
              ],
            },
          ],
          rooms: ["investors"],
          lists: ["main"],
          sources: [],
        },
        "+2348012345678",
      );

      const output = logs.join("\n");
      expect(output).toContain("CONTACT SOURCE REPORT");
      expect(output).toContain("0801 234 5678");
      expect(output).toContain("Real Estate VIP");
      expect(output).toContain("Real Estate Community");
      expect(output).toContain("investors");
      expect(output).toContain("main");
    } finally {
      console.log = originalLog;
    }
  });

  it("identifies whether a group belongs to a room by stable group ID only", async () => {
    const { isGroupInRoom } = await import("../src/services/wape-store");

    const sampleRoom = {
      id: "investors",
      groupIds: ["120363011111111111@g.us"],
      groupNames: ["Lekki Landlords"],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Match by JID
    expect(isGroupInRoom({ jid: "120363011111111111@g.us" }, sampleRoom)).toBe(
      true,
    );

    // Same subject but different JID must not match (prevents false room attribution)
    expect(isGroupInRoom({ jid: "120363099999999999@g.us" }, sampleRoom)).toBe(
      false,
    );

    // No match
    expect(isGroupInRoom({ jid: "120363088888888888@g.us" }, sampleRoom)).toBe(
      false,
    );
  });
});

describe("Chat Exporter & Search Service", () => {
  it("parses relative and absolute date ranges correctly", async () => {
    const { parseDateRange } = await import("../src/services/chat-exporter");

    const fixedNow = new Date("2026-10-08T12:00:00Z").getTime();

    // --since 30m
    const res30m = parseDateRange({ since: "30m" }, fixedNow);
    expect(res30m.startTime).toBe(fixedNow - 30 * 60 * 1000);

    // --since 3d
    const res3d = parseDateRange({ since: "3d" }, fixedNow);
    expect(res3d.startTime).toBe(fixedNow - 3 * 24 * 60 * 60 * 1000);

    // --from and --to
    const resFromTo = parseDateRange(
      { from: "2026-01-01", to: "2026-02-01" },
      fixedNow,
    );
    expect(resFromTo.startTime).toBe(new Date("2026-01-01").getTime());
    expect(resFromTo.endTime).toBeDefined();

    // --from as single-element array (Commander variadic with one value)
    const resSingleArr = parseDateRange({ from: ["2026-03-15"] }, fixedNow);
    expect(resSingleArr.startTime).toBe(new Date("2026-03-15").getTime());
    expect(resSingleArr.endTime).toBeUndefined();

    // --from 2020-10-01 to 2020-10-30 (inline to via variadic)
    const resInlineTo = parseDateRange(
      { from: ["2020-10-01", "to", "2020-10-30"] },
      fixedNow,
    );
    expect(resInlineTo.startTime).toBe(new Date("2020-10-01").getTime());
    const expectedEnd = new Date("2020-10-30");
    expectedEnd.setHours(23, 59, 59, 999);
    expect(resInlineTo.endTime).toBe(expectedEnd.getTime());

    // Explicit --to overrides inline to
    const resExplicitTo = parseDateRange(
      { from: ["2020-10-01", "to", "2020-10-30"], to: "2020-12-31" },
      fixedNow,
    );
    const expectedExplicitEnd = new Date("2020-12-31");
    expectedExplicitEnd.setHours(23, 59, 59, 999);
    expect(resExplicitTo.endTime).toBe(expectedExplicitEnd.getTime());

    // --last-month
    const resLastMonth = parseDateRange({ lastMonth: true }, fixedNow);
    expect(resLastMonth.startTime).toBeDefined();
    expect(resLastMonth.endTime).toBeDefined();
    expect(resLastMonth.startTime!).toBeLessThan(resLastMonth.endTime!);
  });

  it("formats messages into the standard WhatsApp copied transcript format", async () => {
    const { formatExportedChat, formatSenderPhone } =
      await import("../src/services/chat-exporter");

    expect(formatSenderPhone("+2348076488738")).toBe("08076488738");
    expect(formatSenderPhone("2347013930157")).toBe("07013930157");

    const sampleDate = new Date("2026-10-08T14:26:00").getTime();
    const formatted = formatExportedChat([
      {
        id: 1,
        chatRowId: 100,
        fromMe: false,
        timestamp: sampleDate,
        textData: "Hello world",
        senderNameOrPhone: "07013930157",
      },
      {
        id: 2,
        chatRowId: 100,
        fromMe: true,
        timestamp: sampleDate + 60000,
        textData: "Hi there",
        senderNameOrPhone: "Winner Edwin",
      },
    ]);

    expect(formatted).toContain("[08/10, 14:26] 07013930157: Hello world");
    expect(formatted).toContain("[08/10, 14:27] Winner Edwin: Hi there");
  });

  it("counts messages matching query accurately", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { countMessages } = await import("../src/services/chat-exporter");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, text_data TEXT, timestamp INTEGER);
    `);

    const t1 = new Date("2026-01-10T10:00:00Z").getTime();
    const t2 = new Date("2026-02-15T12:00:00Z").getTime();

    sqlite.run(
      `INSERT INTO message (chat_row_id, text_data, timestamp) VALUES
        (1, 'Join here: https://chat.whatsapp.com/LinkOne123', ?),
        (1, 'No link here', ?),
        (2, 'Another https://chat.whatsapp.com/LinkTwo456', ?);`,
      [t1, t2, t2],
    );

    const db = drizzle(sqlite, { schema }) as unknown as AppDatabase;

    const countAll = await countMessages(db, "chat.whatsapp.com", {});
    expect(countAll).toBe(2);

    const countSince = await countMessages(db, "chat.whatsapp.com", {
      from: "2026-02-01",
    });
    expect(countSince).toBe(1);
  });

  it("formats and prints groups in standard community mode and ranked mode", async () => {
    const { formatGroupLabel, printGroups } =
      await import("../src/cli/room-manager");

    const sampleGroups = [
      {
        jidRowId: 1,
        jidString: "100@g.us",
        subject: "Backend Devs",
        groupType: 2,
        communityName: "Tech Hub",
        participantCount: 45,
      },
      {
        jidRowId: 2,
        jidString: "200@g.us",
        subject: "Frontend Devs",
        groupType: 2,
        communityName: "Tech Hub",
        participantCount: 150,
      },
      {
        jidRowId: 3,
        jidString: "300@g.us",
        subject: "General Discussion",
        groupType: 0,
        communityName: null,
        participantCount: 200,
      },
      {
        jidRowId: 4,
        jidString: "400@g.us",
        subject: "Casual Hangout",
        groupType: 0,
        communityName: null,
        participantCount: 10,
      },
    ];

    // Check formatGroupLabel
    const labelWithComm = formatGroupLabel(sampleGroups[0]!);
    expect(labelWithComm).toContain("[🏛️ Tech Hub]");
    expect(labelWithComm).toContain("Backend Devs");
    expect(labelWithComm).toContain("(45 members)");

    const labelStandalone = formatGroupLabel(sampleGroups[2]!);
    expect(labelStandalone).toContain("[Standalone]");
    expect(labelStandalone).toContain("General Discussion");
    expect(labelStandalone).toContain("(200 members)");

    // Capture console output
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    try {
      // 1. Standard mode
      printGroups(sampleGroups);
      const standardOutput = logs.join("\n");
      expect(standardOutput).toContain("ACTIVE WHATSAPP GROUPS");
      expect(standardOutput).toContain("Tech Hub");
      expect(standardOutput).toContain("Backend Devs");
      expect(standardOutput).toContain("Frontend Devs");
      expect(standardOutput).toContain("Standalone Groups");
      expect(standardOutput).toContain("General Discussion");

      logs.length = 0;

      // 2. Rank mode (should sort: General Discussion (200) -> Frontend Devs (150) -> Backend Devs (45) -> Casual Hangout (10))
      printGroups(sampleGroups, { rank: true });
      const rankOutput = logs.join("\n");
      expect(rankOutput).toContain("RANKED WHATSAPP GROUPS");

      const idxGen = rankOutput.indexOf("General Discussion");
      const idxFront = rankOutput.indexOf("Frontend Devs");
      const idxBack = rankOutput.indexOf("Backend Devs");
      const idxCasual = rankOutput.indexOf("Casual Hangout");

      expect(idxGen).toBeLessThan(idxFront);
      expect(idxFront).toBeLessThan(idxBack);
      expect(idxBack).toBeLessThan(idxCasual);

      // Verify community names are still indicated in ranked mode
      expect(rankOutput).toContain("[🏛️ Tech Hub]");
      expect(rankOutput).toContain("[Standalone]");

      logs.length = 0;

      // 3. Room-scoped mode (standard and rank)
      printGroups(sampleGroups.slice(0, 2), { roomId: "dev-team" });
      const roomOutput = logs.join("\n");
      expect(roomOutput).toContain("ACTIVE WHATSAPP GROUPS IN ROOM 'dev-team'");
      expect(roomOutput).toContain("Tech Hub");
      expect(roomOutput).toContain("Frontend Devs");

      logs.length = 0;

      printGroups(sampleGroups.slice(0, 2), { rank: true, roomId: "dev-team" });
      const roomRankOutput = logs.join("\n");
      expect(roomRankOutput).toContain(
        "RANKED WHATSAPP GROUPS IN ROOM 'dev-team'",
      );

      logs.length = 0;

      // 4. Empty groups
      printGroups([]);
      expect(logs.join("\n")).toContain("No active group chats found");

      logs.length = 0;

      // 5. Empty groups in room
      printGroups([], { roomId: "empty-room" });
      expect(logs.join("\n")).toContain(
        "No active group chats found in room 'empty-room'",
      );
    } finally {
      console.log = origLog;
    }
  });

  it("maps acceptance scores to shrinking colour tiers", async () => {
    const { getAcceptanceScoreTier } = await import("../src/cli/room-manager");

    expect(getAcceptanceScoreTier(0)).toBe("red");
    expect(getAcceptanceScoreTier(3.9)).toBe("red");
    expect(getAcceptanceScoreTier(4.0)).toBe("yellow");
    expect(getAcceptanceScoreTier(6.9)).toBe("yellow");
    expect(getAcceptanceScoreTier(7.0)).toBe("white");
    expect(getAcceptanceScoreTier(8.9)).toBe("white");
    expect(getAcceptanceScoreTier(9.0)).toBe("green");
    expect(getAcceptanceScoreTier(10.0)).toBe("green");
  });

  it("prints room rank data with console.table columns", async () => {
    const { printRoomRank } = await import("../src/cli/room-manager");
    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      value: 60,
    });
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };

    try {
      printRoomRank(
        {
          id: "test",
          groupNames: [],
          createdAt: 0,
          updatedAt: 0,
        },
        [
          {
            groupJidRowId: 1,
            subject:
              "A very long\ngroup\r\nname that must be shortened to fit the terminal",
            totalMembers: 1234,
            nigerianCount: 900,
            nigerianPercentage: 72.9,
            newMembers: 123,
            joinRatePerDay: 4.1,
            newNigerianCount: 100,
            newNigerianPercentage: 81.3,
            uniqueInviteLinks: 3,
            messagesPerDay: 12.5,
            effectiveMessagesPerDay: 12.5,
            spamShare: 0,
            acceptanceScore: 8.4,
          },
        ],
        30,
      );

      expect(logs.join("\n")).toContain("ROOM RANK: TEST");
      expect(logs.join("\n")).toContain("A very …");
      expect(logs.join("\n")).not.toContain("\nname that must be shortened");
      expect(logs.join("\n")).not.toContain(
        "A very long group name that must be shortened to fit the terminal",
      );
      expect(logs.join("\n")).toContain("New Nigerian");
      expect(logs.join("\n")).toContain("1234");
      expect(logs.join("\n")).toContain("900 (72.9%)");
      expect(logs.join("\n")).toContain('"New Nigerian":"100 (81.3%)"');
      expect(logs.join("\n")).toContain('"Novel (N/L)":"100 / 3"');
      expect(logs.join("\n")).toContain('"Msgs/day":"12.50"');
      expect(logs.join("\n")).toContain("8.4");
      expect(logs.join("\n")).toContain('"In Group":"unknown"');
      // The row number column counts from 1, matching the phone picker.
      expect(logs.join("\n")).toContain('{"1":{');
      expect(logs.join("\n")).not.toContain("Provisional");
    } finally {
      console.log = originalLog;
      console.table = originalTable;
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: originalColumns,
      });
    }
  });

  it("marks under threshold tenure scores as provisional", async () => {
    const { printRoomRank } = await import("../src/cli/room-manager");
    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      value: 220,
    });
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };

    const makeRank = (
      subject: string,
      tenureDays: number | null | undefined,
      acceptanceScore: number,
    ) => ({
      groupJidRowId: 1,
      subject,
      totalMembers: 100,
      nigerianCount: 90,
      nigerianPercentage: 90,
      newMembers: 10,
      joinRatePerDay: 1,
      newNigerianCount: 9,
      newNigerianPercentage: 90,
      uniqueInviteLinks: 0,
      messagesPerDay: 5,
      effectiveMessagesPerDay: 5,
      spamShare: 0,
      acceptanceScore,
      tenureDays,
    });

    try {
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [
          makeRank("ScoreEightUnknown", undefined, 8),
          makeRank("ScoreSevenSettled", 7, 7),
          makeRank("ScoreSixProvisional", 6.9, 6.9),
          makeRank("ScoreThreeNull", null, 3),
          makeRank("ScoreHalfProvisional", 0.5, 0.5),
        ],
        30,
      );

      let output = logs.join("\n");
      expect(output).toContain("0.5*");
      expect(output).toContain("6.9*");
      expect(output).not.toContain("7.0*");
      expect(output).not.toContain("8.0*");
      expect(output).not.toContain("3.0*");
      expect(output).toContain("* Provisional (<7d in group)");
      expect(output.indexOf("ScoreEightUnknown")).toBeLessThan(
        output.indexOf("ScoreSevenSettled"),
      );
      expect(output.indexOf("ScoreSevenSettled")).toBeLessThan(
        output.indexOf("ScoreSixProvisional"),
      );
      expect(output.indexOf("ScoreSixProvisional")).toBeLessThan(
        output.indexOf("ScoreThreeNull"),
      );
      expect(output.indexOf("ScoreThreeNull")).toBeLessThan(
        output.indexOf("ScoreHalfProvisional"),
      );

      logs.length = 0;
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [
          makeRank("WeekTwo", 2, 2),
          makeRank("WeekThree", 3, 3),
          makeRank("WeekFour", 4, 4),
        ],
        3,
      );

      output = logs.join("\n");
      expect(output).toContain("2.0*");
      expect(output).not.toContain("3.0*");
      expect(output).not.toContain("4.0*");
      expect(output).toContain("* Provisional (<3d in group)");

      logs.length = 0;
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [makeRank("SettledOnly", 19, 5)],
        30,
      );

      output = logs.join("\n");
      expect(output).not.toContain("Provisional");
      expect(output).not.toContain("5.0*");
    } finally {
      console.log = originalLog;
      console.table = originalTable;
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: originalColumns,
      });
    }
  });

  it("marks low phone coverage in the rank table without changing the score", async () => {
    const { formatRankChoiceLabel, hasLowPhoneCoverage, printRoomRank } =
      await import("../src/cli/room-manager");
    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      value: 220,
    });
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };

    const makeRank = (subject: string, identifiableMembers?: number) => ({
      groupJidRowId: 1,
      subject,
      totalMembers: 100,
      identifiableMembers,
      nigerianCount: identifiableMembers === 0 ? 0 : 90,
      nigerianPercentage: identifiableMembers === 0 ? 0 : 90,
      newMembers: 10,
      joinRatePerDay: 1,
      newNigerianCount: 9,
      newNigerianPercentage: 90,
      uniqueInviteLinks: 0,
      messagesPerDay: 5,
      effectiveMessagesPerDay: 5,
      spamShare: 0,
      acceptanceScore: 8.4,
    });

    try {
      expect(hasLowPhoneCoverage(makeRank("Hidden", 0))).toBe(true);
      expect(hasLowPhoneCoverage(makeRank("Thin", 10))).toBe(true);
      expect(hasLowPhoneCoverage(makeRank("Settled", 90))).toBe(false);
      // Missing coverage data is not evidence of low coverage.
      expect(hasLowPhoneCoverage(makeRank("Unknown", undefined))).toBe(false);

      expect(formatRankChoiceLabel(makeRank("Hidden", 0), 0, 30)).toContain(
        "low phone coverage",
      );
      expect(
        formatRankChoiceLabel(makeRank("Settled", 90), 0, 30),
      ).not.toContain("low phone coverage");

      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [makeRank("Hidden", 0), makeRank("Settled", 90)],
        30,
      );

      const output = logs.join("\n");
      expect(output).toContain("8.4?");
      expect(output).toContain("n/a");
      expect(output).toContain("Low phone coverage");
    } finally {
      console.log = originalLog;
      console.table = originalTable;
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: originalColumns,
      });
    }
  });

  it("shows normal and strict scores side by side in compare mode", async () => {
    const { getRankScore, printRoomRank, sortRoomRanks } =
      await import("../src/cli/room-manager");
    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      value: 220,
    });
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };

    const makeRank = (
      subject: string,
      acceptanceScore: number,
      strictAcceptanceScore: number,
    ) => ({
      groupJidRowId: 1,
      subject,
      totalMembers: 100,
      identifiableMembers: 90,
      nigerianCount: 90,
      nigerianPercentage: 90,
      newMembers: 10,
      joinRatePerDay: 1,
      newNigerianCount: 9,
      newNigerianPercentage: 90,
      uniqueInviteLinks: 0,
      messagesPerDay: 5,
      effectiveMessagesPerDay: 5,
      spamShare: 0,
      acceptanceScore,
      strictAcceptanceScore,
    });
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

    try {
      const olderContacts = makeRank("OlderContacts", 8, 2);
      const fresher = makeRank("Fresher", 5, 4);
      expect(getRankScore(olderContacts, "normal")).toBe(8);
      expect(getRankScore(olderContacts, "strict")).toBe(2);
      // Sorting by the strict field reorders groups the normal score hides.
      expect(
        sortRoomRanks(
          [olderContacts, fresher],
          "strict-acceptance-score",
          "desc",
        ).map((rank) => rank.subject),
      ).toEqual(["Fresher", "OlderContacts"]);

      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [olderContacts, fresher],
        30,
        { scoreMode: "compare" },
      );
      const compared = stripAnsi(logs.join("\n"));
      expect(compared).toContain("COMPARE");
      expect(compared).toContain('"Score":"8.0"');
      expect(compared).toContain('"Strict":"2.0"');
      expect(compared).toContain('"Score":"5.0"');
      expect(compared).toContain('"Strict":"4.0"');
      expect(compared).toContain("Strict removes members already saved");

      logs.length = 0;
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [olderContacts, fresher],
        30,
        { scoreMode: "strict" },
      );
      const strictOnly = stripAnsi(logs.join("\n"));
      expect(strictOnly).toContain("STRICT");
      expect(strictOnly).toContain('"Strict":"2.0"');
      expect(strictOnly).not.toContain('"Score":');
      // The strict view sorts by the strict score by default.
      expect(strictOnly.indexOf("Fresher")).toBeLessThan(
        strictOnly.indexOf("OlderContacts"),
      );

      logs.length = 0;
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [olderContacts, fresher],
        30,
        { scoreMode: "strict", sortBy: "acceptance-score" },
      );
      const strictWithSortOverride = stripAnsi(logs.join("\n"));
      // An explicit --sort-by still wins over the view's default.
      expect(strictWithSortOverride.indexOf("OlderContacts")).toBeLessThan(
        strictWithSortOverride.indexOf("Fresher"),
      );
    } finally {
      console.log = originalLog;
      console.table = originalTable;
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: originalColumns,
      });
    }
  });

  it("shows exited groups in the red tier with exit instead of a score", async () => {
    const {
      filterRoomRanks,
      formatRankChoiceLabel,
      getScoreDisplayColor,
      isProvisionalRank,
      printRoomRank,
      sortRoomRanks,
    } = await import("../src/cli/room-manager");

    const makeRank = (
      subject: string,
      acceptanceScore: number,
      isExited?: boolean,
    ) => ({
      groupJidRowId: 1,
      subject,
      totalMembers: isExited ? 500 : 100,
      identifiableMembers: 90,
      nigerianCount: 90,
      nigerianPercentage: 90,
      newMembers: 10,
      joinRatePerDay: 1,
      newNigerianCount: 9,
      newNigerianPercentage: 90,
      uniqueInviteLinks: 0,
      messagesPerDay: 5,
      effectiveMessagesPerDay: 5,
      spamShare: 0,
      acceptanceScore,
      tenureDays: 1,
      isExited,
    });
    const stripAnsi = (value: string) =>
      value
        .replace(/\\u001b\[[0-9;]*m/g, "")
        .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");

    const active = makeRank("Active Group", 2.1);
    const exited = makeRank("Exited Group", 9.8, true);

    // Exit is a red-tier fact, not a provisional estimate, so it is never
    // dimmed with an asterisk or hidden by the provisional filter.
    expect(getScoreDisplayColor(9.8, { exited: true })).toBe("red");
    expect(isProvisionalRank(exited, 30)).toBe(false);
    // Neither default filter hides an exited group, even a community one:
    // the exit is the point of the row.
    expect(
      filterRoomRanks([{ ...exited, communityName: "Campus Community" }], {
        days: 30,
      }).map((rank) => rank.subject),
    ).toEqual(["Exited Group"]);

    // Exited groups sit at the bottom of every sort, whatever their stats.
    expect(
      sortRoomRanks([exited, active], "acceptance-score", "desc").map(
        (rank) => rank.subject,
      ),
    ).toEqual(["Active Group", "Exited Group"]);
    expect(
      sortRoomRanks([active, exited], "acceptance-score", "asc").map(
        (rank) => rank.subject,
      ),
    ).toEqual(["Active Group", "Exited Group"]);
    expect(
      sortRoomRanks([exited, active], "members", "desc").map(
        (rank) => rank.subject,
      ),
    ).toEqual(["Active Group", "Exited Group"]);

    const label = stripAnsi(formatRankChoiceLabel(exited, 0, 30));
    expect(label).toContain("score exit (exited)");
    expect(label).not.toContain("9.8");
    expect(label).not.toContain("provisional");

    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, "columns", {
      configurable: true,
      value: 220,
    });
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };
    try {
      printRoomRank(
        { id: "test", groupNames: [], createdAt: 0, updatedAt: 0 },
        [active, exited],
        30,
      );
      const output = stripAnsi(logs.join("\n"));
      expect(output).toContain('"Score":"exit"');
      expect(output).not.toContain('"Score":"9.8"');
      expect(output).toContain("exit marks groups you are no longer in");
    } finally {
      console.log = originalLog;
      console.table = originalTable;
      Object.defineProperty(process.stdout, "columns", {
        configurable: true,
        value: originalColumns,
      });
    }
  });

  it("leaves communities and provisional groups out of room rank by default", async () => {
    const { filterRoomRanks } = await import("../src/cli/room-manager");
    const makeRank = (
      subject: string,
      communityName: string | null,
      tenureDays: number | null,
    ) => ({
      groupJidRowId: 1,
      subject,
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
      tenureDays,
    });
    const ranks = [
      makeRank("Standalone Settled", null, 30),
      makeRank("Community Settled", "Campus Community", 30),
      makeRank("Standalone Provisional", null, 3),
      makeRank("Community Provisional", "Campus Community", 3),
      makeRank("Standalone Unknown Tenure", null, null),
    ];
    const subjects = (filtered: { subject: string }[]) =>
      filtered.map((rank) => rank.subject);

    expect(subjects(filterRoomRanks(ranks, { days: 30 }))).toEqual([
      "Standalone Settled",
      "Standalone Unknown Tenure",
    ]);
    expect(
      subjects(filterRoomRanks(ranks, { days: 30, includeCommunities: true })),
    ).toEqual([
      "Standalone Settled",
      "Community Settled",
      "Standalone Unknown Tenure",
    ]);
    expect(
      subjects(filterRoomRanks(ranks, { days: 30, includeProvisional: true })),
    ).toEqual([
      "Standalone Settled",
      "Standalone Provisional",
      "Standalone Unknown Tenure",
    ]);
    expect(
      subjects(
        filterRoomRanks(ranks, {
          days: 30,
          includeCommunities: true,
          includeProvisional: true,
        }),
      ),
    ).toEqual(ranks.map((rank) => rank.subject));
  });

  it("names only the missing flags when every rank is filtered out", async () => {
    const { formatAllRanksHiddenMessage } =
      await import("../src/cli/room-manager");
    const base = { roomId: "norm", rankedCount: 12 };

    const bothMissing = formatAllRanksHiddenMessage(base);
    expect(bothMissing).toContain("all 12 are hidden");
    expect(bothMissing).toContain(
      "Pass --include-communities or --include-provisional to include them.",
    );

    const communitiesIncluded = formatAllRanksHiddenMessage({
      ...base,
      includeCommunities: true,
    });
    expect(communitiesIncluded).not.toContain("--include-communities");
    expect(communitiesIncluded).toContain(
      "Pass --include-provisional to include them.",
    );

    const provisionalIncluded = formatAllRanksHiddenMessage({
      ...base,
      includeProvisional: true,
    });
    expect(provisionalIncluded).not.toContain("--include-provisional");
    expect(provisionalIncluded).toContain(
      "Pass --include-communities to include them.",
    );
  });

  it("sorts room rank rows by a selected numeric metric and direction", async () => {
    const { printRoomRank } = await import("../src/cli/room-manager");
    const logs: string[] = [];
    const originalLog = console.log;
    const originalTable = console.table;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    console.table = (data: unknown) => {
      logs.push(JSON.stringify(data));
    };

    try {
      printRoomRank(
        {
          id: "test",
          groupNames: [],
          createdAt: 0,
          updatedAt: 0,
        },
        [
          {
            groupJidRowId: 1,
            subject: "HighPct",
            totalMembers: 100,
            nigerianCount: 80,
            nigerianPercentage: 80,
            newMembers: 10,
            joinRatePerDay: 1,
            newNigerianCount: 8,
            newNigerianPercentage: 80,
            uniqueInviteLinks: 3,
            messagesPerDay: 5,
            effectiveMessagesPerDay: 5,
            spamShare: 0,
            acceptanceScore: 8.2,
          },
          {
            groupJidRowId: 2,
            subject: "LowPct",
            totalMembers: 50,
            nigerianCount: 10,
            nigerianPercentage: 20,
            newMembers: 5,
            joinRatePerDay: 0.5,
            newNigerianCount: 1,
            newNigerianPercentage: 20,
            uniqueInviteLinks: 1,
            messagesPerDay: 1,
            effectiveMessagesPerDay: 1,
            spamShare: 0,
            acceptanceScore: 3.1,
          },
        ],
        10,
        { sortBy: "new-nigerian-percent", sortOrder: "asc" },
      );

      const table = logs.at(-1) ?? "";
      expect(table.indexOf("LowPct")).toBeLessThan(table.indexOf("HighPct"));

      logs.length = 0;
      printRoomRank(
        {
          id: "test",
          groupNames: [],
          createdAt: 0,
          updatedAt: 0,
        },
        [
          {
            groupJidRowId: 2,
            subject: "LowScore",
            totalMembers: 500,
            nigerianCount: 10,
            nigerianPercentage: 2,
            newMembers: 5,
            joinRatePerDay: 0.5,
            newNigerianCount: 1,
            newNigerianPercentage: 20,
            uniqueInviteLinks: 1,
            messagesPerDay: 1,
            effectiveMessagesPerDay: 1,
            spamShare: 0,
            acceptanceScore: 2.5,
          },
          {
            groupJidRowId: 1,
            subject: "HighScore",
            totalMembers: 100,
            nigerianCount: 80,
            nigerianPercentage: 80,
            newMembers: 10,
            joinRatePerDay: 1,
            newNigerianCount: 8,
            newNigerianPercentage: 80,
            uniqueInviteLinks: 3,
            messagesPerDay: 5,
            effectiveMessagesPerDay: 5,
            spamShare: 0,
            acceptanceScore: 8.2,
          },
        ],
        10,
      );
      const defaultTable = logs.at(-1) ?? "";
      expect(defaultTable.indexOf("HighScore")).toBeLessThan(
        defaultTable.indexOf("LowScore"),
      );
    } finally {
      console.log = originalLog;
      console.table = originalTable;
    }
  });

  it("resolves and exports group chats with exact match, fuzzy match, and group JID", async () => {
    const { Database } = await import("bun:sqlite");
    const { drizzle } = await import("drizzle-orm/bun-sqlite");
    const schema = await import("../src/db/schema");
    const { findMatchingChats, resolveTargetChat, exportChatMessages } =
      await import("../src/services/chat-exporter");

    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE props (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE jid (_id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, server TEXT, raw_string TEXT, type INTEGER);
      CREATE TABLE jid_map (lid_row_id INTEGER, jid_row_id INTEGER);
      CREATE TABLE lid_display_name (lid_row_id INTEGER PRIMARY KEY, username TEXT);
      CREATE TABLE chat (_id INTEGER PRIMARY KEY AUTOINCREMENT, jid_row_id INTEGER, subject TEXT, group_type INTEGER);
      CREATE TABLE group_participant_user (_id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid_row_id INTEGER, user_jid_row_id INTEGER, label TEXT);
      CREATE TABLE message (_id INTEGER PRIMARY KEY AUTOINCREMENT, chat_row_id INTEGER, sender_jid_row_id INTEGER, from_me INTEGER, timestamp INTEGER, text_data TEXT);
    `);

    sqlite.run(
      `INSERT INTO props (key, value) VALUES ('user_push_name', 'Edwin');`,
    );

    // Group 1: Design
    sqlite.run(
      `INSERT INTO jid (_id, user, server, raw_string, type) VALUES (1, '120363011111111111', 'g.us', '120363011111111111@g.us', 1);`,
    );
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (10, 1, 'Design', 0);`,
    );

    // Group 2: Design Team
    sqlite.run(
      `INSERT INTO jid (_id, user, server, raw_string, type) VALUES (2, '120363022222222222', 'g.us', '120363022222222222@g.us', 1);`,
    );
    sqlite.run(
      `INSERT INTO chat (_id, jid_row_id, subject, group_type) VALUES (20, 2, 'Design Team', 0);`,
    );

    // Participant user: Alex
    sqlite.run(
      `INSERT INTO jid (_id, user, server, raw_string, type) VALUES (3, '2348012345678', 's.whatsapp.net', '2348012345678@s.whatsapp.net', 0);`,
    );
    sqlite.run(
      `INSERT INTO group_participant_user (group_jid_row_id, user_jid_row_id, label) VALUES (1, 3, 'Alex Designer');`,
    );

    // Messages in Design group (chat_row_id = 10)
    const t1 = new Date("2026-10-01T10:00:00Z").getTime();
    const t2 = new Date("2026-10-01T10:05:00Z").getTime();
    sqlite.run(
      `INSERT INTO message (chat_row_id, sender_jid_row_id, from_me, timestamp, text_data) VALUES
        (10, 3, 0, ?, 'Reviewing design mocks'),
        (10, 0, 1, ?, 'Looks awesome!');`,
      [t1, t2],
    );

    const db = drizzle(sqlite, { schema }) as unknown as AppDatabase;

    // 1. Exact match for "Design" should ONLY match "Design" (not "Design Team")
    const exactDesign = await resolveTargetChat(db, "Design");
    expect(exactDesign).not.toBeNull();
    expect(exactDesign?.chatId).toBe(10);
    expect(exactDesign?.subject).toBe("Design");
    expect(exactDesign?.isGroup).toBe(true);

    // Exact match is case-insensitive
    const caseDesign = await resolveTargetChat(db, "design");
    expect(caseDesign?.chatId).toBe(10);

    // Non-existent exact match returns null without --fuzzy
    const exactPartial = await resolveTargetChat(db, "Des");
    expect(exactPartial).toBeNull();

    // 2. Fuzzy match for "Des" returns both groups
    const fuzzyMatches = await findMatchingChats(db, "Des", { fuzzy: true });
    expect(fuzzyMatches.length).toBe(2);
    expect(fuzzyMatches.map((m) => m.subject)).toEqual([
      "Design",
      "Design Team",
    ]);

    // 3. JID string matching
    const jidMatch = await resolveTargetChat(db, "120363022222222222@g.us");
    expect(jidMatch?.chatId).toBe(20);
    expect(jidMatch?.subject).toBe("Design Team");

    // 4. Scoped matching via allowedJidRowIds
    const scopedMatch = await findMatchingChats(db, "Design", {
      fuzzy: true,
      allowedJidRowIds: new Set([2]),
    });
    expect(scopedMatch.length).toBe(1);
    expect(scopedMatch[0]?.subject).toBe("Design Team");

    // 5. Group chat export format verification with participant label and owner name
    const exported = await exportChatMessages(db, exactDesign!, {});
    expect(exported.messageCount).toBe(2);
    expect(exported.text).toContain("Alex Designer: Reviewing design mocks");
    expect(exported.text).toContain("Edwin: Looks awesome!");
  });

  it("marks out community records vs subgroups and preserves community flags in room resolution", async () => {
    const { formatGroupLabel } = await import("../src/cli/room-manager");
    const now = Date.now();

    const groups = [
      {
        jidRowId: 10,
        jidString: "10@g.us",
        subject: "Designers Hub",
        groupType: 1,
        communityName: "Designers Hub",
        participantCount: 300,
        isCommunityRoot: true,
        isAnnouncement: false,
        isSubgroup: false,
        isStandalone: false,
      },
      {
        jidRowId: 20,
        jidString: "20@g.us",
        subject: "Designers Hub Announcements",
        groupType: 3,
        communityName: "Designers Hub",
        participantCount: 300,
        isCommunityRoot: false,
        isAnnouncement: true,
        isSubgroup: false,
        isStandalone: false,
      },
      {
        jidRowId: 30,
        jidString: "30@g.us",
        subject: "UI/UX Chat",
        groupType: 2,
        communityName: "Designers Hub",
        participantCount: 100,
        isCommunityRoot: false,
        isAnnouncement: false,
        isSubgroup: true,
        isStandalone: false,
      },
      {
        jidRowId: 40,
        jidString: "40@g.us",
        subject: "Weekend Hangout",
        groupType: 0,
        communityName: null,
        participantCount: 2,
        isCommunityRoot: false,
        isAnnouncement: false,
        isSubgroup: false,
        isStandalone: true,
      },
    ];

    // 1. Verify formatGroupLabel calls out Community
    const rootLabel = formatGroupLabel(groups[0]!);
    expect(rootLabel).toContain("[🏛️ Community]");
    expect(rootLabel).toContain("Designers Hub");
    expect(rootLabel).toContain("300 members");

    // 2. Verify Announcement label
    const annLabel = formatGroupLabel(groups[1]!);
    expect(annLabel).toContain("[🏛️ Designers Hub]");
    expect(annLabel).toContain("[Announcement]");
    expect(annLabel).toContain("Designers Hub Announcements");
    expect(annLabel).toContain("300 members");

    // 3. Verify Subgroup label
    const subLabel = formatGroupLabel(groups[2]!);
    expect(subLabel).toContain("[🏛️ Designers Hub]");
    expect(subLabel).toContain("UI/UX Chat");
    expect(subLabel).toContain("100 members");

    // 4. Verify Standalone label
    const standLabel = formatGroupLabel(groups[3]!);
    expect(standLabel).toContain("[Standalone]");
    expect(standLabel).toContain("Weekend Hangout");

    // 5. Verify resolveRoomGroups preserves community flags
    const { resolveRoomGroups } = await import("../src/services/extractor");
    const testRoom = {
      id: "test-comm-room",
      groupIds: ["10@g.us", "20@g.us", "30@g.us", "40@g.us"],
      groupNames: [
        "Designers Hub",
        "Designers Hub Announcements",
        "UI/UX Chat",
        "Weekend Hangout",
      ],
      createdAt: now,
      updatedAt: now,
    };
    const resolved = resolveRoomGroups(testRoom, groups);
    expect(resolved.resolvedItems[0]!.isCommunityRoot).toBe(true);
    expect(resolved.resolvedItems[0]!.groupType).toBe(1);
    expect(resolved.resolvedItems[1]!.isAnnouncement).toBe(true);
    expect(resolved.resolvedItems[2]!.isSubgroup).toBe(true);
    expect(resolved.resolvedItems[3]!.isStandalone).toBe(true);
  });
});
