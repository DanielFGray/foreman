import { describe, expect, test } from "bun:test";
import { type FiringRow, firingDue } from "./schedule-firing.ts";

const row = (over: Partial<FiringRow> = {}): FiringRow => ({
  id: 1,
  project: "app",
  schedule: "nightly",
  slot: "2026-07-01T09:00:00.000Z",
  startedAt: "2026-07-01T09:00:02.000Z",
  endedAt: "2026-07-01T09:05:00.000Z",
  pid: 100,
  exitCode: 0,
  signature: null,
  detail: null,
  output: null,
  task: null,
  ...over,
});

const slot = "2026-07-01T09:00:00.000Z";
const later = "2026-07-02T09:00:00.000Z";
const alive = (pid: number) => pid === 100;
// The dispatcher deciding: its own pid is 200, so pid 100 is another process.
const self = 200;

describe("firingDue", () => {
  test("a schedule with no firings is due", () => {
    expect(firingDue([], slot, alive, self)).toBe(true);
  });

  test("the slot the last recorded firing covered is not due again", () => {
    expect(firingDue([row()], slot, alive, self)).toBe(false);
  });

  test("a missed slot is due once, whatever nights were missed", () => {
    expect(firingDue([row()], later, alive, self)).toBe(true);
    expect(firingDue([row({ slot: "2026-06-01T09:00:00.000Z" })], later, alive, self)).toBe(true);
  });

  test("an unfinished firing another live process holds is not due", () => {
    expect(firingDue([row({ endedAt: null, exitCode: null })], later, alive, self)).toBe(false);
  });

  test("an unfinished firing the reader's own process left is due again", () => {
    // Ticks are serial within one process, so a row the reader's own pid
    // claims is an attempt whose outcome write failed or whose run died —
    // never a run in flight. The next tick runs the command once more,
    // whether the slot has moved on or not.
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: self })], slot, alive, self)).toBe(
      true,
    );
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: self })], later, alive, self)).toBe(
      true,
    );
  });

  test("an unfinished firing whose process died is due again, once on the next tick", () => {
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: 101 })], later, alive, self)).toBe(
      true,
    );
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: 101 })], slot, alive, self)).toBe(
      true,
    );
  });

  test("a recorded firing outranks the dead attempt beside it", () => {
    const rows = [
      row({ id: 1, endedAt: null, exitCode: null, pid: 101 }),
      row({ id: 2, pid: 200 }),
    ];
    expect(firingDue(rows, slot, alive, self)).toBe(false);
  });

  test("a failed firing covers its slot like a passing one", () => {
    expect(
      firingDue([row({ exitCode: 1, signature: "abc123def456", task: "ts-1" })], slot, alive, self),
    ).toBe(false);
  });
});
