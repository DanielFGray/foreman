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
  task: null,
  ...over,
});

const slot = "2026-07-01T09:00:00.000Z";
const later = "2026-07-02T09:00:00.000Z";
const alive = (pid: number) => pid === 100;

describe("firingDue", () => {
  test("a schedule with no firings is due", () => {
    expect(firingDue([], slot, alive)).toBe(true);
  });

  test("the slot the last confirmed firing covered is not due again", () => {
    expect(firingDue([row()], slot, alive)).toBe(false);
  });

  test("a missed slot is due once, whatever nights were missed", () => {
    expect(firingDue([row()], later, alive)).toBe(true);
    expect(
      firingDue([row({ slot: "2026-06-01T09:00:00.000Z" })], later, alive),
    ).toBe(true);
  });

  test("an unfinished firing a live process holds is not due", () => {
    expect(firingDue([row({ endedAt: null, exitCode: null })], later, alive)).toBe(false);
  });

  test("an unfinished firing whose process died is due again, once on the next tick", () => {
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: 101 })], later, alive)).toBe(true);
    expect(firingDue([row({ endedAt: null, exitCode: null, pid: 101 })], slot, alive)).toBe(true);
  });

  test("a finished firing outranks the dead attempt beside it", () => {
    const rows = [
      row({ id: 1, endedAt: null, exitCode: null, pid: 101 }),
      row({ id: 2, pid: 200 }),
    ];
    expect(firingDue(rows, slot, alive)).toBe(false);
  });

  test("a failed firing covers its slot like a passing one", () => {
    expect(
      firingDue([row({ exitCode: 1, signature: "1:abc123def456", task: "ts-1" })], slot, alive),
    ).toBe(false);
  });
});
