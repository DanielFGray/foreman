import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import type { RunRecord } from "tasks";
import { spendsName } from "./account.ts";
import { holdLabel } from "./format.ts";
import { authorFor, type Ladder } from "./ladder.ts";
import { pacedSeats, walledSeats } from "./quota.ts";
import { spendsUnder } from "./scratch-store.ts";
import { accountsWithHolds, holdsOn, wallHoldsOf } from "./wall-hold.ts";

const WALLED_AT = new Date("2026-12-20T10:00:00Z");
const HOLD_HOURS = 24;
const WALL_TEXT = "Free usage limit reached. Switch to an OpenCode Go model to keep going.";

const rung = (name: string, extra: Partial<Ladder[number]> = {}): Ladder[number] => ({
  name,
  harness: "opencode",
  model: undefined,
  level: 0,
  enabled: true,
  author: true,
  unmetered: false,
  ...extra,
  spends: spendsUnder(extra.harness ?? "opencode", extra.model),
});

/** A zen-style free rung: no usage endpoint, its wall stops only the pool it draws on. */
const zen = rung("zen-free", { model: "opencode/zen-free", unmetered: true });
const haiku = rung("haiku", { harness: "claude", level: 1 });
const seats = { ladder: [zen, haiku], reviewers: [] };

const wallRun = (fields: Partial<RunRecord>): RunRecord =>
  ({
    id: 1,
    project: "p",
    task: "ts-1",
    work: "build",
    role: "author",
    rung: Option.some("zen-free"),
    model: Option.none(),
    node: Option.none(),
    commit: Option.none(),
    ending: Option.some("walled"),
    outcome: Option.none(),
    rounds: Option.none(),
    notes: Option.none(),
    startedAt: Option.none(),
    closedAt: Option.some(WALLED_AT),
    costUsd: Option.none(),
    activeMinutes: Option.none(),
    tokens: Option.none(),
    wall: Option.some(WALL_TEXT),
    ...fields,
  }) as RunRecord;

const hourAfter = (hours: number) => new Date(WALLED_AT.getTime() + hours * 3_600_000);

/** The account's one row, as the tick builds it: holds sit on it. */
const rowOf = (ladder: Ladder, holds: ReturnType<typeof wallHoldsOf>) =>
  accountsWithHolds([], holds).map((spends) => ({
    allowances: [],
    rungs: [] as string[],
    reviewers: [] as string[],
    holds: holdsOn(holds, spendsName(spends)),
    ladder,
  }));

describe("a usage wall on an account with no readable quota", () => {
  test("holds that account, the next author skips its rungs, and the hold says why", () => {
    const holds = wallHoldsOf([wallRun({})], seats, hourAfter(1), HOLD_HOURS);
    expect(holds.map((hold) => hold.account)).toEqual([spendsName(zen.spends)]);
    expect(holds[0]?.until).toEqual(hourAfter(HOLD_HOURS));

    const providers = rowOf(seats.ladder, holds);
    expect(pacedSeats(providers.map((row) => ({ ...row, onBreak: undefined }))).author.size).toBe(
      0,
    );
    const walled = walledSeats(providers);
    expect(walled.author.has(zen.name)).toBe(true);
    expect(authorFor(seats.ladder, [], 1, walled.author)).toEqual({
      _tag: "Dispatch",
      rung: haiku,
    });
    expect(holdLabel(holds[0]!, hourAfter(1))).toContain(WALL_TEXT);
  });

  test("an account whose seats are all unmetered still gets a row for its hold", () => {
    const holds = wallHoldsOf([wallRun({})], seats, hourAfter(1), HOLD_HOURS);
    expect(accountsWithHolds([], holds).map(spendsName)).toEqual([spendsName(zen.spends)]);
    expect(accountsWithHolds([zen.spends], holds)).toHaveLength(1);
  });

  test("the hold ends at its window", () => {
    expect(wallHoldsOf([wallRun({})], seats, hourAfter(HOLD_HOURS + 1), HOLD_HOURS)).toEqual([]);
  });

  test("a free workspace wall leaves the same account's metered rungs available", () => {
    const paid = rung("zen-paid", { model: "opencode/zen-paid", level: 2 });
    expect(spendsName(paid.spends)).toBe(spendsName(zen.spends));
    const withPaid = { ladder: [zen, paid, haiku], reviewers: [] };
    const holds = wallHoldsOf([wallRun({})], withPaid, hourAfter(1), HOLD_HOURS);
    const walled = walledSeats(rowOf(withPaid.ladder, holds));
    expect(walled.author.has(zen.name)).toBe(true);
    expect(walled.author.has(paid.name)).toBe(false);
  });

  test("a workspace hold and an account hold on one account are both kept", () => {
    const paid = rung("zen-paid", { model: "opencode/zen-paid", level: 2 });
    const withPaid = { ladder: [zen, paid, haiku], reviewers: [] };
    const holds = wallHoldsOf(
      [wallRun({}), wallRun({ id: 2, rung: Option.some("zen-paid") })],
      withPaid,
      hourAfter(1),
      HOLD_HOURS,
    );
    expect(holds.map((hold) => hold.scope._tag).sort()).toEqual(["Account", "Workspace"]);
    expect(holdsOn(holds, spendsName(zen.spends))).toHaveLength(2);
  });

  test("a wall on an account with a readable quota holds nothing", () => {
    const claude = rung("claude-sub", { harness: "claude", level: 1 });
    const readable = wallRun({ rung: Option.some("claude-sub") });
    expect(
      wallHoldsOf([readable], { ladder: [claude], reviewers: [] }, hourAfter(1), HOLD_HOURS),
    ).toEqual([]);
  });
});
