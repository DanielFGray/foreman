import { describe, expect, test } from "bun:test";
import { slotsLine, stallLines, stallText } from "./stalls.js";

const AT = "2026-12-19T03:00:00.000Z";
const CLOCK = new Date(AT).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

describe("stallText", () => {
  test("says each kind of stall in the web floor's words", () => {
    expect(stallText({ _tag: "working" })).toBe("working");
    expect(stallText({ _tag: "no-input", waiting: 0, why: null })).toBe("no input");
    expect(stallText({ _tag: "no-input", waiting: 2, why: "the checkout is held" })).toBe(
      "no input: 2 held, the checkout is held",
    );
    expect(stallText({ _tag: "output-full", waitsOn: "review" })).toBe(
      "output full: waits on review",
    );
    expect(stallText({ _tag: "no-power", accounts: ["acct-a", "acct-b"], freeAt: null })).toBe(
      "no power: acct-a, acct-b, return unknown",
    );
    expect(stallText({ _tag: "no-power", accounts: ["acct-a"], freeAt: AT })).toBe(
      `no power: acct-a, back ${CLOCK}`,
    );
  });
});

describe("stallLines", () => {
  test("says each stage with work or a reason, in order, and marks the ones that hold work back", () => {
    const lines = stallLines({
      queue: { _tag: "output-full", waitsOn: "author" },
      author: { _tag: "no-power", accounts: ["acct-a"], freeAt: null },
      review: { _tag: "working" },
      proof: { _tag: "no-input", waiting: 0, why: null },
      landing: { _tag: "no-input", waiting: 1, why: "the checkout is held" },
    });
    expect(lines.map((line) => [line.text, line.stopped])).toEqual([
      ["queue: output full: waits on author", true],
      ["author: no power: acct-a, return unknown", true],
      ["review: working", false],
      ["landing: no input: 1 held, the checkout is held", false],
    ]);
  });

  test("gives a project with no work and nothing held no lines", () => {
    const idle = { _tag: "no-input", waiting: 0, why: null };
    expect(stallLines({ queue: idle, author: idle, review: idle })).toEqual([]);
  });
});

describe("slotsLine", () => {
  const working = { _tag: "working" };
  const spent = { _tag: "no-power", accounts: ["acct-a"], freeAt: AT };

  test("says how many slots are free and why, and each slot in the tip", () => {
    expect(
      slotsLine([
        { task: "ts-a", stall: working },
        { task: null, stall: spent },
        { task: null, stall: spent },
      ]),
    ).toEqual({
      text: `2 free: no power: acct-a, back ${CLOCK}`,
      tip: `slot 1: ts-a\nslot 2: no power: acct-a, back ${CLOCK}\nslot 3: no power: acct-a, back ${CLOCK}`,
      stopped: true,
    });
  });

  test("a free slot with nothing to take does not hold work back", () => {
    expect(slotsLine([{ task: null, stall: { _tag: "no-input", waiting: 0, why: null } }])).toEqual(
      { text: "1 free: no input", tip: "slot 1: no input", stopped: false },
    );
  });

  test("a full fleet says every slot works, and keeps each slot's task in the tip", () => {
    expect(
      slotsLine([
        { task: "ts-a", stall: working },
        { task: "ts-b", stall: working },
      ]),
    ).toEqual({ text: "all working", tip: "slot 1: ts-a\nslot 2: ts-b", stopped: false });
  });
});
