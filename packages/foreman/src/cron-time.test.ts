import { describe, expect, test } from "bun:test";
import { isCron, matches, parseCron, slotAtOrBefore } from "./cron-time.ts";

const at = (text: string) => new Date(text);

describe("parseCron", () => {
  test("reads five fields", () => {
    expect(parseCron("0 9 * * 1-5")).toMatchObject({
      everyDayOfMonth: true,
      everyDayOfWeek: false,
    });
  });

  test("refuses the wrong shape", () => {
    for (const bad of [
      "",
      "0 9 * *",
      "0 9 * * * *",
      "* * * *",
      "0 9 * * MON",
      "60 9 * * *",
      "0 24 * * *",
      "0 9 0 * *",
      "0 9 * 13 *",
      "0 9 * * 8",
      "0 9 * * */0",
      "0 9 * * 1,-",
      "0 9 * * 5-2x",
      "1 2 3 4",
    ]) {
      expect(parseCron(bad)).toBeUndefined();
    }
  });

  test("accepts every spelling of the bounds", () => {
    for (const good of [
      "* * * * *",
      "0 0 1 1 0",
      "59 23 31 12 7",
      "*/5 * * * *",
      "1-30/2 * * * *",
      "0 9,18 1,15 1-6 0,6",
      "0 9 * * 7",
    ]) {
      expect(parseCron(good)).toBeDefined();
    }
  });

  test("a lone number with a step walks to the field's high end", () => {
    const evenFromTen = [10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56, 58];
    expect([...(parseCron("10/2 * * * *")?.minute ?? [])].sort((a, b) => a - b)).toEqual(evenFromTen);
    expect([...(parseCron("* 5/2 * * *")?.hour ?? [])].sort((a, b) => a - b)).toEqual([5, 7, 9, 11, 13, 15, 17, 19, 21, 23]);
    // A range with a step stops at the range's own end.
    expect([...(parseCron("10-20/3 * * * *")?.minute ?? [])].sort((a, b) => a - b)).toEqual([10, 13, 16, 19]);
  });

  test("refuses a second slash and a step that is not digits", () => {
    for (const bad of ["*/2/3 * * * *", "*/1e1 * * * *", "*/+2 * * * *", "10/ * * * *", "*/0 * * * *", "5/2x * * * *"]) {
      expect(parseCron(bad)).toBeUndefined();
    }
  });
});

describe("matches", () => {
  test("fires on the minute and hour, local time", () => {
    const fields = parseCron("30 14 * * *")!;
    expect(matches(fields, at("2026-07-01T14:30:00"))).toBe(true);
    expect(matches(fields, at("2026-07-01T14:31:00"))).toBe(false);
    expect(matches(fields, at("2026-07-01T15:30:00"))).toBe(false);
  });

  test("a list and a range both fire", () => {
    const fields = parseCron("0 9,18 1,15 1-6 *")!;
    expect(matches(fields, at("2026-03-01T09:00:00"))).toBe(true);
    expect(matches(fields, at("2026-03-15T18:00:00"))).toBe(true);
    expect(matches(fields, at("2026-07-01T09:00:00"))).toBe(false);
    expect(matches(fields, at("2026-03-02T09:00:00"))).toBe(false);
  });

  test("a step fires every nth value", () => {
    const fields = parseCron("*/15 * * * *")!;
    expect(matches(fields, at("2026-07-01T09:15:00"))).toBe(true);
    expect(matches(fields, at("2026-07-01T09:16:00"))).toBe(false);
  });

  test("a lone number's step fires through the field's high end", () => {
    const fields = parseCron("10/2 * * * *")!;
    expect(matches(fields, at("2026-07-01T00:10:00"))).toBe(true);
    expect(matches(fields, at("2026-07-01T00:12:00"))).toBe(true);
    expect(matches(fields, at("2026-07-01T00:11:00"))).toBe(false);
    expect(matches(fields, at("2026-07-01T00:09:00"))).toBe(false);
    expect(matches(fields, at("2026-07-01T00:58:00"))).toBe(true);
  });

  test("7 in the day-of-week field is Sunday, like 0", () => {
    const fields = parseCron("0 9 * * 7")!;
    expect(matches(fields, at("2026-07-05T09:00:00"))).toBe(true);
    expect(matches(fields, at("2026-07-06T09:00:00"))).toBe(false);
  });

  test("both day fields restricted is OR", () => {
    // The 1st of July 2026 is a Wednesday; the 3rd a Friday.
    const fields = parseCron("0 9 1 * 5")!;
    expect(matches(fields, at("2026-07-01T09:00:00"))).toBe(true);
    expect(matches(fields, at("2026-07-03T09:00:00"))).toBe(true);
    expect(matches(fields, at("2026-07-02T09:00:00"))).toBe(false);
  });

  test("one day field a plain star is the other alone", () => {
    const domOnly = parseCron("0 9 1 * *")!;
    expect(matches(domOnly, at("2026-07-01T09:00:00"))).toBe(true);
    expect(matches(domOnly, at("2026-07-03T09:00:00"))).toBe(false);
    const dowOnly = parseCron("0 9 * * 5")!;
    expect(matches(dowOnly, at("2026-07-03T09:00:00"))).toBe(true);
    expect(matches(dowOnly, at("2026-07-01T09:00:00"))).toBe(false);
  });
});

describe("slotAtOrBefore", () => {
  test("answers the most recent slot, down to the minute", () => {
    const slot = slotAtOrBefore("0 9 * * *", at("2026-07-01T09:07:13"))!;
    expect(slot).toEqual(at("2026-07-01T09:00:00"));
    expect(slotAtOrBefore("0 9 * * *", at("2026-07-01T09:00:00"))).toEqual(
      at("2026-07-01T09:00:00"),
    );
    expect(slotAtOrBefore("0 9 * * *", at("2026-07-01T08:59:59"))).toEqual(
      at("2026-06-30T09:00:00"),
    );
  });

  test("a late tick after a missed night still answers once", () => {
    expect(slotAtOrBefore("0 9 * * *", at("2026-07-06T07:00:00"))).toEqual(
      at("2026-07-05T09:00:00"),
    );
  });

  test("an expression no minute satisfies has no slot", () => {
    expect(slotAtOrBefore("0 9 30 2 *", at("2026-07-01T09:00:00"))).toBeUndefined();
  });

  test("an expression that is not cron has no slot", () => {
    expect(slotAtOrBefore("every morning", at("2026-07-01T09:00:00"))).toBeUndefined();
  });
});

describe("isCron", () => {
  test("reads what parseCron reads", () => {
    expect(isCron("0 9 * * 1-5")).toBe(true);
    expect(isCron("tomorrow")).toBe(false);
  });
});
