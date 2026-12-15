import { describe, expect, test } from "bun:test";
import { freesAtOf, idleOf, type IdleInput } from "./idle.ts";

const quiet: IdleInput = {
  busy: 0,
  startable: 0,
  offered: ["ts-a"],
  unresolved: 0,
  outOfQuota: new Set(),
  noSpare: false,
  freesAt: undefined,
  paused: false,
};

describe("when the fleet is idle", () => {
  test("an empty queue with nothing offered is queue empty", () => {
    expect(idleOf({ ...quiet, offered: [] })).toEqual({ _tag: "QueueEmpty" });
  });

  test("a queued task the plan does not start is nothing startable", () => {
    expect(idleOf(quiet)).toEqual({ _tag: "NothingStartable", queued: 1 });
  });

  test("every offered task held by quota is all on break, with the first free time", () => {
    const freesAt = new Date("2026-12-15T06:00:00Z");
    expect(
      idleOf({
        ...quiet,
        offered: ["ts-a", "ts-b"],
        outOfQuota: new Set(["ts-a", "ts-b"]),
        freesAt,
      }),
    ).toEqual({ _tag: "AllOnBreak", freesAt });
  });

  test("queue entries that resolve to no task are nothing startable, not queue empty", () => {
    expect(idleOf({ ...quiet, offered: [], unresolved: 2 })).toEqual({
      _tag: "NothingStartable",
      queued: 2,
    });
  });

  test("an unresolved entry keeps the idleness from reading as quota alone", () => {
    expect(idleOf({ ...quiet, outOfQuota: new Set(["ts-a"]), unresolved: 1 })).toEqual({
      _tag: "NothingStartable",
      queued: 2,
    });
  });

  test("an empty offer while no account has room is all on break, not queue empty", () => {
    const freesAt = new Date("2026-12-15T06:00:00Z");
    expect(idleOf({ ...quiet, offered: [], noSpare: true, freesAt })).toEqual({
      _tag: "AllOnBreak",
      freesAt,
    });
  });

  test("one task held by quota and one not held is nothing startable", () => {
    expect(idleOf({ ...quiet, offered: ["ts-a", "ts-b"], outOfQuota: new Set(["ts-a"]) })).toEqual({
      _tag: "NothingStartable",
      queued: 2,
    });
  });
});

describe("when the fleet is not idle", () => {
  test("a busy slot is not idle", () => {
    expect(idleOf({ ...quiet, busy: 1 })).toBeUndefined();
  });

  test("a planned start is not idle", () => {
    expect(idleOf({ ...quiet, startable: 1 })).toBeUndefined();
  });

  test("a paused fleet is not idle: it stops on purpose", () => {
    expect(idleOf({ ...quiet, offered: [], paused: true })).toBeUndefined();
  });
});

describe("when an account frees", () => {
  const at = (iso: string) => new Date(iso);
  const spent = (resetsAt: Date) => ({
    allowances: [{ window: "5h", usedPercent: 100, resetsAt }],
    onBreak: undefined,
  });
  const resting = (until: Date) => ({
    allowances: [{ window: "5h", usedPercent: 40, resetsAt: undefined }],
    onBreak: { until, windows: [] },
  });

  test("is the earliest of the break ends and the spent resets", () => {
    expect(
      freesAtOf([spent(at("2026-12-15T09:00:00Z")), resting(at("2026-12-15T07:00:00Z"))]),
    ).toEqual(at("2026-12-15T07:00:00Z"));
  });

  test("is nothing when no account is held", () => {
    expect(
      freesAtOf([
        {
          allowances: [{ window: "5h", usedPercent: 10, resetsAt: undefined }],
          onBreak: undefined,
        },
      ]),
    ).toBeUndefined();
  });
});
