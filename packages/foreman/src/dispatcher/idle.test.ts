import { spendsAccount } from "../account.ts";
import { describe, expect, test } from "@effect/vitest";
import { idleOf, quotaFreesAt, type IdleInput } from "./idle.ts";
import type { Item } from "../records.ts";

const quiet: IdleInput = {
  slotInUse: false,
  startable: 0,
  offered: ["ts-a"],
  unresolved: 0,
  outOfQuota: new Set(),
  noSpare: false,
  freesAt: () => undefined,
  stopped: false,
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
        freesAt: () => freesAt,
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
    expect(idleOf({ ...quiet, offered: [], noSpare: true, freesAt: () => freesAt })).toEqual({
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
  test("a slot in use keeps the fleet from reading as idle", () => {
    expect(idleOf({ ...quiet, slotInUse: true })).toBeUndefined();
  });

  test("a planned start is not idle", () => {
    expect(idleOf({ ...quiet, startable: 1 })).toBeUndefined();
  });

  test("a paused or draining fleet is not idle: it stops on purpose", () => {
    expect(idleOf({ ...quiet, offered: [], stopped: true })).toBeUndefined();
  });
});

describe("when an account frees", () => {
  const zen = spendsAccount({ vendor: "opencode", login: "zen" });
  const seats = { ladder: [], reviewers: [] };
  const account = {
    rungs: [],
    reviewers: [],
  };
  const wall = new Date("2026-12-15T09:00:00Z");
  const rest = new Date("2026-12-15T07:00:00Z");
  test("is the earliest of the break ends and the spent resets", () => {
    expect(
      quotaFreesAt(
        [
          {
            ...account,
            allowances: [{ window: "5h", usedPercent: 100, resetsAt: wall }],
            onBreak: undefined,
            holds: [],
          },
          { ...account, allowances: [], onBreak: { until: rest, windows: [] }, holds: [] },
        ],
        seats,
        [],
      ),
    ).toEqual(rest);
  });
  // `quotaFreesAt` reads only the hold's block and fallback flag, never the task.
  const fallbackTask = { id: "ts-1" } as Item;
  test("a fallback start waits for a hold on every seat of the only account to end", () => {
    const until = new Date("2026-12-16T09:00:00Z");
    const held = {
      ...account,
      rungs: [],
      allowances: [],
      onBreak: undefined,
      holds: [
        {
          account: "opencode zen",
          scope: { _tag: "Workspace" as const, account: "opencode zen" },
          spends: zen,
          rungs: ["free"],
          reviewers: [],
          until,
          wall: "Free usage limit reached",
        },
      ],
    };
    expect(
      quotaFreesAt([held], seats, [{ task: fallbackTask, block: undefined, fallback: true }]),
    ).toEqual(until);
  });
  test("is nothing when no account is held", () => {
    expect(
      quotaFreesAt([{ ...account, allowances: [], onBreak: undefined, holds: [] }], seats, []),
    ).toBeUndefined();
  });
});
