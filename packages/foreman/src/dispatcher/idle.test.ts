import { describe, expect, test } from "bun:test";
import { idleOf, type IdleInput } from "./idle.ts";

const quiet: IdleInput = {
  busy: 0,
  startable: 0,
  offered: ["ts-a"],
  outOfQuota: new Set(),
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
      idleOf({ ...quiet, offered: ["ts-a", "ts-b"], outOfQuota: new Set(["ts-a", "ts-b"]), freesAt }),
    ).toEqual({ _tag: "AllOnBreak", freesAt });
  });

  test("one task held by quota and one not held is nothing startable", () => {
    expect(
      idleOf({ ...quiet, offered: ["ts-a", "ts-b"], outOfQuota: new Set(["ts-a"]) }),
    ).toEqual({ _tag: "NothingStartable", queued: 2 });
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
