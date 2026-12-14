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

describe("firingDue", () => {
  test("a schedule with no firings is due", () => {
    expect(firingDue([], slot)).toBe(true);
  });

  test("the slot the last recorded firing covered is not due again", () => {
    expect(firingDue([row()], slot)).toBe(false);
  });

  test("a missed slot is due once, whatever nights were missed", () => {
    expect(firingDue([row()], later)).toBe(true);
    expect(firingDue([row({ slot: "2026-06-01T09:00:00.000Z" })], later)).toBe(true);
  });

  test("an unfinished claim never holds, whatever owns its pid now", () => {
    // One serve holds the serve lock and the dispatcher's one fiber runs
    // ticks serially, so no row can be mid-run while a tick reads; and a
    // boot can hand a dead process's pid number to any process, so the
    // pid's liveness proves nothing. Only a recorded outcome covers.
    for (const pid of [100, 1, 2147483646]) {
      expect(firingDue([row({ endedAt: null, exitCode: null, pid })], slot)).toBe(true);
      expect(firingDue([row({ endedAt: null, exitCode: null, pid })], later)).toBe(true);
    }
  });

  test("a recorded firing outranks the unfinished attempt beside it", () => {
    const rows = [
      row({ id: 1, endedAt: null, exitCode: null, pid: 101 }),
      row({ id: 2, pid: 200 }),
    ];
    expect(firingDue(rows, slot)).toBe(false);
  });

  test("a failed firing covers its slot like a passing one", () => {
    expect(firingDue([row({ exitCode: 1, signature: "abc123def456", task: "ts-1" })], slot)).toBe(
      false,
    );
  });
});
