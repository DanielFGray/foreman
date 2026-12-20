import { Option } from "effect";
import { roleOf, type RunRecord } from "tasks";
import type { Spends } from "./account.ts";
import { accountOf, seatsOnWall, usageWallScopeOf, type UsageWallScope } from "./ladder.ts";
import type { Seat } from "./ladder.ts";
import type { Seats } from "./reviewers.ts";
import type { Provider } from "./dispatcher/model.ts";
import { type Break, usageSourceOf } from "./quota.ts";

/**
 * An account with no readable quota, held after a usage wall that stopped one
 * of its runs. The hold lasts `wallHoldHours` from the wall, because no usage
 * endpoint says when such an account has room again.
 */
export interface WallHold {
  readonly account: string;
  readonly scope: UsageWallScope;
  readonly spends: Spends;
  readonly detail: string;
  readonly until: Date;
  readonly wall: string;
}

/** The seat a walled run ran on: its reviewer for a review, its rung otherwise. */
const seatOfRun = (seats: Seats, run: RunRecord): Seat | undefined => {
  if (Option.isNone(run.rung)) return undefined;
  const name = run.rung.value;
  return roleOf(run.work) === "review"
    ? seats.reviewers.find((seat) => seat.name === name)
    : seats.ladder.find((seat) => seat.name === name);
};

/**
 * The holds that the runs ended `walled` put on accounts with no readable
 * quota, still in force at `now`. A later wall on an account replaces an
 * earlier hold on it, since the later one ends later.
 *
 * A wall on an account with a usage source is not a hold: that account's
 * reading already says when it has room. `walls` is `RunRecord`s that closed
 * no earlier than `now` less the hold, as `Records.closedSince` returns them.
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
    const account = accountOf(seat);
    holds.set(account, {
      account,
      scope: usageWallScopeOf(seat),
      spends: seat.spends,
      detail: source.detail,
      until,
      wall: Option.getOrElse(run.wall, () => "a usage wall with no text"),
    });
  }
  return [...holds.values()];
};

/** The break a hold shows: its end and the wall's text, with no windows to show. */
export const wallBreakOf = (hold: WallHold): Break => ({
  until: hold.until,
  windows: [],
  wall: hold.wall,
});

/**
 * The readings with each hold applied: the held account's rungs and reviewers
 * are every seat its wall stopped, metered or not, and its break carries the
 * wall text. An account with no reading row gets one, since its seats may all
 * be unmetered and so have none. Pure, so a tick and a one-shot read agree.
 */
export const withWallHolds = (
  providers: ReadonlyArray<Provider>,
  holds: ReadonlyArray<WallHold>,
  seats: Seats,
): ReadonlyArray<Provider> => {
  const byAccount = new Map(providers.map((provider) => [provider.account, provider]));
  for (const hold of holds) {
    const rungs = seatsOnWall(seats.ladder, hold.scope).map((seat) => seat.name);
    const reviewers = seatsOnWall(seats.reviewers, hold.scope).map((seat) => seat.name);
    const existing = byAccount.get(hold.account);
    const onBreak = wallBreakOf(hold);
    byAccount.set(
      hold.account,
      existing === undefined
        ? {
            account: hold.account,
            spends: hold.spends,
            plan: undefined,
            allowances: [],
            rungs,
            reviewers,
            unreadable: hold.detail,
            onBreak,
          }
        : {
            ...existing,
            rungs: [...new Set([...existing.rungs, ...rungs])],
            reviewers: [...new Set([...existing.reviewers, ...reviewers])],
            onBreak:
              existing.onBreak === undefined ||
              existing.onBreak.until.getTime() < onBreak.until.getTime()
                ? onBreak
                : existing.onBreak,
          },
    );
  }
  return [...byAccount.values()];
};
