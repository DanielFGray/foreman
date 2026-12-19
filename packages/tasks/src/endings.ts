/**
 * How an agent's run stopped with no exit named. Foreman observes these:
 * `stopped` (the agent ended without naming an exit), `vanished`, `walled`,
 * `released` and `canceled`. An operator never declares them.
 *
 * A module of its own because the migrations write these into the runs
 * table's CHECK, and the runs module reaches the migrations through the store.
 */
import { Schema as S } from "effect";

export const PROCESS_ENDINGS = ["stopped", "vanished", "walled", "released", "canceled"] as const;
export const ProcessEnding = S.Literals(PROCESS_ENDINGS);
export type ProcessEnding = typeof ProcessEnding.Type;

/**
 * The form of an exit's name and of its id. A run stores the id of the exit it
 * named as its ending, so an ending in this form that is no process ending is
 * an exit.
 */
export const EXIT_NAME = /^[a-z-]+$/;

/**
 * How a run ended: an exit the agent named, a blocked ending it named, or a
 * process ending. All share the same spelling; `isExit`, `blockedReasonOf`
 * and `isNamed` tell them apart. The store accepts any exit
 * name for an agent run, because only foreman knows the block the run was at
 * and which exits it declares.
 */
export const Ending = S.String.check(
  S.isPattern(EXIT_NAME, { description: "ending (lowercase letters and hyphens)" }),
);
export type Ending = typeof Ending.Type;

/**
 * Why an agent says its task cannot go on, whatever model tries:
 * `decision` (only the operator can decide something it needs),
 * `prerequisite` (another task must finish first), `stale-brief` (the brief
 * contradicts the code) and `environment` (the machine or its tools block
 * the run).
 */
export const BLOCKED_REASONS = ["decision", "prerequisite", "stale-brief", "environment"] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

/**
 * The endings an agent names to say its task is blocked, one per reason:
 * `blocked-decision` and the rest. Every agent block has them, and no drawing
 * declares them: a blocked run routes nowhere, it holds the task at its block.
 * The reason is the ending itself, so the run keeps it whatever the drawing
 * later becomes.
 */
export const BLOCKED_ENDINGS = BLOCKED_REASONS.map((reason) => `blocked-${reason}` as const);
export type BlockedEnding = (typeof BLOCKED_ENDINGS)[number];

/** The reason a blocked ending names, or nothing for any other ending. */
export const blockedReasonOf = (ending: Ending): BlockedReason | undefined =>
  BLOCKED_REASONS.find((reason) => ending === `blocked-${reason}`);

/** Whether the agent named `ending` itself: an exit or a blocked ending, not a process ending. */
export const isNamed = (ending: Ending): boolean =>
  !(PROCESS_ENDINGS as ReadonlyArray<string>).includes(ending);

/** Whether `ending` names an exit the drawing routes: named by the agent, and not blocked. */
export const isExit = (ending: Ending): boolean =>
  isNamed(ending) && blockedReasonOf(ending) === undefined;
