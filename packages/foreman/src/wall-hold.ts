import { DateTime, Effect, Option } from "effect";
import { roleOf, type RunRecord } from "tasks";
import { spendsName, type Spends } from "./account.ts";
import { accountOf, seatsOnWall, usageWallScopeOf, type UsageWallScope } from "./ladder.ts";
import type { Seats } from "./reviewers.ts";
import type { Provider } from "./dispatcher/model.ts";
import { usageSourceOf } from "./quota.ts";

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
  readonly until: Date;
  readonly wall: string;
  /** The rungs and reviewers the wall stopped, by name. */
  readonly rungs: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<string>;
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
      until,
      wall: Option.getOrElse(run.wall, () => "a usage wall with no text"),
      rungs: seatsOnWall(seats.ladder, scope).map((one) => one.name),
      reviewers: seatsOnWall(seats.reviewers, scope).map((one) => one.name),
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

/**
 * The accounts to read: those the seats meter, plus any account a hold names.
 * An account whose seats are all unmetered (a free workspace pool) is not
 * metered, yet its hold needs a row to sit on, so every account has one row
 * and every hold has its account's row.
 */
export const accountsWithHolds = (
  metered: ReadonlyArray<Spends>,
  holds: ReadonlyArray<WallHold>,
): ReadonlyArray<Spends> => [
  ...metered,
  ...holds
    .map((hold) => hold.spends)
    .filter(
      (spends, at, all) =>
        !metered.some((one) => spendsName(one) === spendsName(spends)) &&
        all.findIndex((one) => spendsName(one) === spendsName(spends)) === at,
    ),
];

/** The holds that sit on `account`'s row. */
export const holdsOn = (holds: ReadonlyArray<WallHold>, account: string): ReadonlyArray<WallHold> =>
  holds.filter((hold) => hold.account === account);

/**
 * The readings with their holds replaced by `holds`, read later than the
 * readings. A wall settled after the tick took its readings changes the holds
 * but not the network allowances, so fill takes the holds anew and keeps the
 * readings. A hold whose account had no row gets an unreadable one.
 */
export const withFreshHolds = (
  providers: ReadonlyArray<Provider>,
  holds: ReadonlyArray<WallHold>,
): ReadonlyArray<Provider> => [
  ...providers.map((provider) => ({ ...provider, holds: holdsOn(holds, provider.account) })),
  ...accountsWithHolds(
    providers.map((provider) => provider.spends),
    holds,
  )
    .slice(providers.length)
    .map((spends): Provider => {
      const source = usageSourceOf(spends);
      return {
        account: spendsName(spends),
        spends,
        plan: undefined,
        allowances: [],
        rungs: [],
        reviewers: [],
        unreadable: source._tag === "None" ? source.detail : undefined,
        onBreak: undefined,
        holds: holdsOn(holds, spendsName(spends)),
      };
    }),
];
