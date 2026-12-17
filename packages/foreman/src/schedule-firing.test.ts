import { describe, expect, test } from "@effect/vitest";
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

const slot = new Date("2026-07-01T09:00:00.000Z");
const later = new Date("2026-07-02T09:00:00.000Z");
/** A start long before every slot here, so only the ledger decides. */
const from = new Date("2026-01-01T00:00:00.000Z");

describe("firingDue", () => {
  test("a schedule with no firings is due at a slot at or after its start", () => {
    expect(firingDue([], slot, from)).toBe(true);
    expect(firingDue([], slot, slot)).toBe(true);
  });

  test("a slot before the start is not due, so a new schedule waits for its next slot", () => {
    // Added at 14:00 with a 09:00 cron: the morning's slot passed before the
    // schedule existed, and the next morning's is its first.
    const added = new Date("2026-07-01T14:00:00.000Z");
    expect(firingDue([], slot, added)).toBe(false);
    expect(firingDue([], later, added)).toBe(true);
  });

  test("a start renewed by adding the schedule again waits past the old rows", () => {
    // The rows of the schedule this one replaced cover only their own slots;
    // the latest past slot is before the new start, so it waits.
    const readded = new Date("2026-07-02T12:00:00.000Z");
    expect(firingDue([row()], later, readded)).toBe(false);
  });

  test("the slot the last recorded firing covered is not due again", () => {
    expect(firingDue([row()], slot, from)).toBe(false);
  });

  test("a missed slot is due once, whatever nights were missed", () => {
    expect(firingDue([row()], later, from)).toBe(true);
    expect(firingDue([row({ slot: "2026-06-01T09:00:00.000Z" })], later, from)).toBe(true);
  });

  test("an unfinished claim never holds, whatever owns its pid now", () => {
    // One serve holds the serve lock and the dispatcher's one fiber runs
    // ticks serially, so no row can be mid-run while a tick reads; and a
    // boot can hand a dead process's pid number to any process, so the
    // pid's liveness proves nothing. Only a recorded outcome covers.
    for (const pid of [100, 1, 2147483646]) {
      expect(firingDue([row({ endedAt: null, exitCode: null, pid })], slot, from)).toBe(true);
      expect(firingDue([row({ endedAt: null, exitCode: null, pid })], later, from)).toBe(true);
    }
  });

  test("a recorded firing outranks the unfinished attempt beside it", () => {
    const rows = [
      row({ id: 1, endedAt: null, exitCode: null, pid: 101 }),
      row({ id: 2, pid: 200 }),
    ];
    expect(firingDue(rows, slot, from)).toBe(false);
  });

  test("a failed firing covers its slot like a passing one", () => {
    expect(
      firingDue([row({ exitCode: 1, signature: "abc123def456", task: "ts-1" })], slot, from),
    ).toBe(false);
  });
});
