import { activeBreak, freeAt, pacedSeats, quotaSpare, walledSeats } from "../quota.ts";
import { seatAt } from "../agent-rung.ts";
import type { Seats } from "../reviewers.ts";
import type { Plan, Provider } from "./model.ts";
import { resetsLabel } from "../format.ts";

/**
 * Why the fleet sits idle, read from one tick's plan.
 *
 * The fleet is idle when no agent holds a slot and the plan starts, lands and
 * checks nothing. The reason says what the operator must do: queue work
 * (`QueueEmpty`), unblock or unpark the queued work (`NothingStartable`), or
 * wait for an account to come off its break or its wall (`AllOnBreak`).
 */
export type Idleness =
  | { readonly _tag: "QueueEmpty" }
  | { readonly _tag: "NothingStartable"; readonly queued: number }
  | { readonly _tag: "AllOnBreak"; readonly freesAt: Date | undefined };

export interface IdleInput {
  /** Whether an agent holds a slot right now. */
  readonly slotInUse: boolean;
  /** Dispatches, landings and checks the plan takes this tick. */
  readonly startable: number;
  /**
   * Ids of the work waiting to start or to move on: the queued or fallback
   * tasks the tick offers, and the claimed and reviewed tasks between blocks.
   */
  readonly offered: ReadonlyArray<string>;
  /**
   * Live work-queue entries that resolve to no offered task: blocked, parked,
   * failed or onboarding work. The queue is not empty, and nothing in it can start.
   */
  readonly unresolved: number;
  /** Ids of offered tasks held back because every seat they could take is spent or on break. */
  readonly outOfQuota: ReadonlySet<string>;
  /** Whether every account is spent or on break, so no work could start. */
  readonly noSpare: boolean;
  /** The earliest time an account that holds work back comes free, when one does. */
  readonly freesAt: () => Date | undefined;
  /** A paused or draining fleet starts nothing on purpose, so it is not idle. */
  readonly stopped: boolean;
}

/**
 * The idleness of one tick, or `undefined` when the fleet has work under way,
 * starts work, or is paused or draining.
 *
 * An offered task held only by quota counts as `AllOnBreak`, and so does an
 * empty offer while no account has room. Any other offered task the plan does
 * not start counts as `NothingStartable`.
 */
export const idleOf = (input: IdleInput): Idleness | undefined => {
  if (input.stopped || input.slotInUse || input.startable > 0) return undefined;
  if (input.offered.length === 0 && input.unresolved > 0) {
    return { _tag: "NothingStartable", queued: input.unresolved };
  }
  // Nothing to offer while no account has room: the work that would be
  // offered could not start either, and the wait is the news.
  if (input.offered.length === 0) {
    return input.noSpare
      ? { _tag: "AllOnBreak", freesAt: input.freesAt() }
      : { _tag: "QueueEmpty" };
  }
  const allOutOfQuota =
    input.unresolved === 0 && input.offered.every((id) => input.outOfQuota.has(id));
  return allOutOfQuota
    ? { _tag: "AllOnBreak", freesAt: input.freesAt() }
    : { _tag: "NothingStartable", queued: input.offered.length + input.unresolved };
};

/**
 * The plan's dispatches, landings and checks that move work this tick. A
 * landing its last attempt held (an uncommitted path in the checkout, a stale
 * lock) is tried again on every tick and is held the same way until someone
 * acts, so it moves nothing; counting it would keep a fleet that waits on the
 * operator from ever reading as idle.
 */
export const startableIn = (
  plan: Pick<Plan, "dispatches" | "lands" | "checks">,
  landingHolds: ReadonlyMap<string, string>,
): number =>
  plan.dispatches.length +
  plan.lands.filter(({ task }) => !landingHolds.has(task.id)).length +
  plan.checks.length;

/**
 * Test each known quota change with the same seat selector as dispatch. A reset may
 * make a reviewer available before a break ends, and a failed rung still cannot run.
 */
export const quotaFreesAt = (
  providers: ReadonlyArray<
    Pick<Provider, "allowances" | "onBreak" | "rungs" | "reviewers" | "holds">
  >,
  seats: Seats,
  holds: Plan["quotaHolds"],
): Date | undefined => {
  const accounts = providers.map((provider) => ({ provider, reset: freeAt(provider) }));
  const changes = new Set(
    accounts.flatMap(({ provider, reset }) =>
      [reset, provider.onBreak?.until, ...provider.holds.map((hold) => hold.until)].flatMap((at) =>
        at === undefined ? [] : [at.getTime()],
      ),
    ),
  );
  for (const time of [...changes].sort((a, b) => a - b)) {
    const at = new Date(time);
    const projected = accounts.map(({ provider, reset }) => ({
      ...provider,
      allowances: reset !== undefined && reset <= at ? [] : provider.allowances,
      onBreak: activeBreak(provider.onBreak, at),
      holds: provider.holds.filter((hold) => hold.until > at),
    }));
    const spare = quotaSpare(projected);
    if (holds.length === 0 && spare) return at;
    const walled = walledSeats(projected);
    const paced = pacedSeats(projected);
    if (
      holds.some(
        ({ task, block, fallback }) =>
          (!fallback || spare) &&
          (block === undefined || seatAt(seats, block, task, walled, paced)._tag === "Dispatch"),
      )
    )
      return at;
  }
  return undefined;
};

/** What the operator reads: the reason, and what to do about it. */
export const idleText = (why: Idleness): { readonly reason: string; readonly remedy: string } => {
  switch (why._tag) {
    case "QueueEmpty":
      return { reason: "queue empty", remedy: "queue work" };
    case "NothingStartable":
      return {
        reason: "nothing startable",
        remedy: `${why.queued} queued, none can start: unblock or unpark them`,
      };
    case "AllOnBreak":
      return {
        reason: "eligible accounts on break or spent",
        remedy:
          why.freesAt === undefined
            ? "reset time unknown"
            : `first account frees ${resetsLabel(why.freesAt)}`,
      };
  }
};
