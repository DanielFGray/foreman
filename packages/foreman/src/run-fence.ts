import type { Run } from "tasks";

/**
 * The environment variable that names the run an agent was launched for, by
 * its store id. A command the agent runs reads it to fence its own writes: a
 * write for a run that is no longer the task's current one changes nothing.
 */
export const RUN_ENV = "FOREMAN_RUN";

/**
 * The run id a caller names, or undefined for a caller that names none (a
 * person's shell, a hand-started agent). Only a whole positive number counts.
 */
export const callerRunOf = (
  env: Readonly<Record<string, string | undefined>>,
): number | undefined => {
  const named = env[RUN_ENV];
  if (named === undefined || !/^[1-9][0-9]*$/.test(named)) return undefined;
  return Number(named);
};

/**
 * Whether a write from `caller` is stale: the caller names a run, and the
 * write would land on a different run (or on none). A caller that names no
 * run is never stale, so a write with no run id applies as it always did.
 */
export const isStaleWrite = (caller: number | undefined, current: number | undefined): boolean =>
  caller !== undefined && caller !== current;

/** The id of the task's latest run of `role`, open or closed: where a report for that role lands. */
export const latestRunOf = (runs: ReadonlyArray<Run>, role: Run["role"]): number | undefined =>
  runs.findLast((run) => run.role === role)?.id;

/** The id of the task's open run of `role`: where an exit or a wall for that role lands. */
export const openRunOf = (runs: ReadonlyArray<Run>, role: Run["role"]): number | undefined =>
  runs.findLast((run) => run.open && run.role === role)?.id;
