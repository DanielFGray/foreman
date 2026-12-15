import type { Allowance, Break } from "../quota.ts";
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
  /** Agents holding a slot right now. */
  readonly busy: number;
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
  readonly freesAt: Date | undefined;
  /** A paused fleet starts nothing on purpose, so it is not idle. */
  readonly paused: boolean;
}

/**
 * The idleness of one tick, or `undefined` when the fleet has work under way,
 * starts work, or is paused.
 *
 * An offered task held only by quota counts as `AllOnBreak`, and so does an
 * empty offer while no account has room. Any other offered task the plan does
 * not start counts as `NothingStartable`.
 */
export const idleOf = (input: IdleInput): Idleness | undefined => {
  if (input.paused || input.busy > 0 || input.startable > 0) return undefined;
  // Nothing to offer while no account has room: the work that would be
  // offered could not start either, and the wait is the news.
  if (input.offered.length === 0 && input.unresolved > 0) {
    return { _tag: "NothingStartable", queued: input.unresolved };
  }
  if (input.offered.length === 0) {
    return input.noSpare ? { _tag: "AllOnBreak", freesAt: input.freesAt } : { _tag: "QueueEmpty" };
  }
  const allOutOfQuota =
    input.unresolved === 0 && input.offered.every((id) => input.outOfQuota.has(id));
  return allOutOfQuota
    ? { _tag: "AllOnBreak", freesAt: input.freesAt }
    : { _tag: "NothingStartable", queued: input.offered.length + input.unresolved };
};

/**
 * The earliest time an account that is spent or on break comes free: the end
 * of its break, or the latest reset among its spent windows. Nothing when no
 * account is held.
 */
export const freesAtOf = (
  providers: ReadonlyArray<{
    readonly allowances: ReadonlyArray<Allowance>;
    readonly onBreak: Break | undefined;
  }>,
): Date | undefined => {
  const times = providers.flatMap((provider): ReadonlyArray<number> => {
    const spent = provider.allowances.filter((allowance) => allowance.usedPercent >= 100);
    const resets = spent.flatMap(({ resetsAt }) =>
      resetsAt === undefined ? [] : [resetsAt.getTime()],
    );
    // A spent account frees when its last spent window resets; one on break, when the break ends.
    const free = Math.max(
      ...(provider.onBreak === undefined ? [] : [provider.onBreak.until.getTime()]),
      ...resets,
    );
    return Number.isFinite(free) ? [free] : [];
  });
  return times.length === 0 ? undefined : new Date(Math.min(...times));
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
        reason: "every account on break",
        remedy:
          why.freesAt === undefined
            ? "no account frees on its own"
            : `first account frees ${resetsLabel(why.freesAt)}`,
      };
  }
};
