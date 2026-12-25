import { describe, expect, it } from "bun:test";
import { stripAnsiCodes } from "../src/cli/commands/compare";
import { formatContactSourceReport } from "../src/cli/room-manager";
import type { ContactProvenance } from "../src/services/wape-store";

const esc = String.fromCharCode(27);

describe("bundle clipboard output", () => {
  it("strips terminal colour codes from printed text", () => {
    const printed = `${esc}[36m${esc}[1m0801 234 5678${esc}[22m${esc}[39m`;
    expect(stripAnsiCodes(printed)).toBe("0801 234 5678");
  });

  it("keeps the number in its source report without a [NEW] line", () => {
    const provenance: ContactProvenance = {
      phone: "+2348012345678",
      groups: [
        {
          jid: "120363011111111111@g.us",
          subject: "Example Group",
          communityName: null,
          rooms: ["room-a"],
          sources: [],
        },
      ],
      sources: [],
      rooms: ["room-a"],
      lists: [],
      totalGroupsCount: 1,
    };

    const report = formatContactSourceReport(provenance, "+2348012345678");
    const outputText = [
      report,
      "[room-a]\nhttps://chat.whatsapp.com/example",
    ].join("\n\n");
    const clipboardText = stripAnsiCodes(outputText).trim();

    expect(clipboardText).toContain("0801 234 5678");
    expect(clipboardText).toContain("Example Group");
    expect(clipboardText).toContain("https://chat.whatsapp.com/example");
    expect(clipboardText).not.toContain("[NEW]");
    expect(clipboardText).not.toContain(esc);
  });

  it("keeps the lists section and can omit only the closing separator line", () => {
    const provenance: ContactProvenance = {
      phone: "+2348012345678",
      groups: [],
      sources: [],
      rooms: ["room-a"],
      lists: ["some-list"],
      totalGroupsCount: 0,
    };
    const separator = "=".repeat(66);
    const countSeparators = (text: string) =>
      text.split("\n").filter((line) => line === separator).length;

    const withClosing = stripAnsiCodes(
      formatContactSourceReport(provenance, "+2348012345678"),
    );
    const withoutClosing = stripAnsiCodes(
      formatContactSourceReport(provenance, "+2348012345678", {
        includeClosingSeparator: false,
      }),
    );

    expect(withClosing).toContain("PRESENT IN LISTS");
    expect(withoutClosing).toContain("PRESENT IN LISTS");
    expect(withoutClosing).toContain("some-list");
    expect(countSeparators(withClosing)).toBe(3);
    expect(countSeparators(withoutClosing)).toBe(2);
  });
});
