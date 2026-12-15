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
  /** Ids of the queued and fallback tasks the tick offers, in offer order. */
  readonly offered: ReadonlyArray<string>;
  /** Ids of offered tasks held back because every seat they could take is spent or on break. */
  readonly outOfQuota: ReadonlySet<string>;
  /** The earliest end of a break that holds a task back, when one does. */
  readonly freesAt: Date | undefined;
  /** A paused fleet starts nothing on purpose, so it is not idle. */
  readonly paused: boolean;
}

/**
 * The idleness of one tick, or `undefined` when the fleet has work under way,
 * starts work, or is paused.
 *
 * An offered task held only by quota counts as `AllOnBreak`. Any other offered
 * task the plan does not start counts as `NothingStartable`.
 */
export const idleOf = (input: IdleInput): Idleness | undefined => {
  if (input.paused || input.busy > 0 || input.startable > 0) return undefined;
  if (input.offered.length === 0) return { _tag: "QueueEmpty" };
  const allOutOfQuota = input.offered.every((id) => input.outOfQuota.has(id));
  return allOutOfQuota
    ? { _tag: "AllOnBreak", freesAt: input.freesAt }
    : { _tag: "NothingStartable", queued: input.offered.length };
};
