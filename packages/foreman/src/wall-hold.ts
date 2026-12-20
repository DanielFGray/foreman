import { DateTime, Effect, Option } from "effect";
import { roleOf, type RunRecord } from "tasks";
import type { Spends } from "./account.ts";
import { accountOf, seatsOnWall, usageWallScopeOf, type UsageWallScope } from "./ladder.ts";
import type { Seats } from "./reviewers.ts";
import type { Provider } from "./dispatcher/model.ts";
import { type Break, usageSourceOf } from "./quota.ts";

/**
 * A stop on a usage wall that holds the seats it stopped for `wallHoldHours`.
 * It applies only to an account with no readable quota, since no usage
 * endpoint says when such an account has room again.
 */
export interface WallHold {
  readonly account: string;
  /** The seats the wall stopped: a metered account, or an unmetered workspace pool. */
  readonly scope: UsageWallScope;
  readonly spends: Spends;
  readonly detail: string;
  readonly until: Date;
  readonly wall: string;
}

/** The seat a walled run ran on: its reviewer for a review, its rung otherwise. */
const seatOfRun = (seats: Seats, run: RunRecord) => {
  if (Option.isNone(run.rung)) return undefined;
  const name = run.rung.value;
  return roleOf(run.work) === "review"
    ? seats.reviewers.find((seat) => seat.name === name)
    : seats.ladder.find((seat) => seat.name === name);
};

/**
 * The holds that the runs ended `walled` put on accounts with no readable
 * quota, still in force at `now`. One hold per scope: a later wall on the same
 * scope replaces an earlier hold, since the later one ends later. A metered
 * account's hold and its unmetered pool's hold are separate.
 */
export const wallHoldsOf = (
  walls: ReadonlyArray<RunRecord>,
  seats: Seats,
  now: Date,
  holdHours: number,
): ReadonlyArray<WallHold> => {
  const holds = new Map<string, WallHold>();
  for (const run of walls) {
    if (!Option.contains(run.ending, "walled") || Option.isNone(run.closedAt)) continue;
    const seat = seatOfRun(seats, run);
    if (seat === undefined) continue;
    const source = usageSourceOf(seat.spends);
    if (source._tag !== "None") continue;
    const until = new Date(run.closedAt.value.getTime() + holdHours * 3_600_000);
    if (until <= now) continue;
    const scope = usageWallScopeOf(seat);
    holds.set(`${scope._tag}:${scope.account}`, {
      account: accountOf(seat),
      scope,
      spends: seat.spends,
      detail: source.detail,
      until,
      wall: Option.getOrElse(run.wall, () => "a usage wall with no text"),
    });
  }
  return [...holds.values()];
};

/**
 * The holds in force now, read from the runs the walls ended over the last
 * `holdHours`. Every caller (the tick, `foreman quota`, model advice) reads
 * them here, so they agree on which accounts are held. The reader is passed in
 * (`Records.closedSince` or `Runs.closedSince`), so the caller's own requirements
 * are the only ones this adds.
 */
export const readWallHolds = <E>(
  closedSince: (since: Date) => Effect.Effect<ReadonlyArray<RunRecord>, E>,
  holdHours: number,
  seats: Seats,
  now: Date,
) =>
  closedSince(new Date(now.getTime() - holdHours * 3_600_000)).pipe(
    Effect.map((walls) => wallHoldsOf(walls, seats, now, holdHours)),
  );

/** The break a hold shows: its end and the wall's text, with no windows to show. */
export const wallBreakOf = (hold: WallHold): Break => ({
  until: hold.until,
  windows: [],
  wall: hold.wall,
});

/**
 * The readings with one row added per hold. A hold's row carries only the
 * seats its scope stops, so a rung outside the scope stays available: a free
 * workspace wall leaves the account's metered rungs dispatchable. The row is
 * spent (`walledSeats`) and on break with the wall's text. A hold's account may
 * have no reading row, since its seats may all be unmetered, so the row also
 * stands alone. Pure, so the tick, `foreman quota` and model advice agree.
 */
export const withWallHolds = (
  providers: ReadonlyArray<Provider>,
  holds: ReadonlyArray<WallHold>,
  seats: Seats,
): ReadonlyArray<Provider> => [
  ...providers,
  ...holds.map((hold): Provider => ({
    account: hold.account,
    spends: hold.spends,
    plan: undefined,
    allowances: [],
    rungs: seatsOnWall(seats.ladder, hold.scope).map((seat) => seat.name),
    reviewers: seatsOnWall(seats.reviewers, hold.scope).map((seat) => seat.name),
    unreadable: hold.detail,
    onBreak: wallBreakOf(hold),
  })),
];
