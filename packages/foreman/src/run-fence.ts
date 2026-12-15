import type { Run } from "tasks";

/**
 * The environment variable that names the run an agent was launched for, by
 * its store id. A command the agent runs reads it to fence its own writes: a
 * write for a run that is not open changes nothing.
 */
export const RUN_ENV = "FOREMAN_RUN";

/** What a caller's environment says about the run it was launched for. */
export type CallerRun =
  | { readonly _tag: "None" }
  | { readonly _tag: "Named"; readonly run: number }
  | { readonly _tag: "Malformed"; readonly value: string };

/**
 * The run a caller names. A person's shell or a hand-started agent names none.
 * A value that is not a whole positive number is a bad credential, not an
 * absent one: the caller must not be treated as unrestricted.
 */
export const callerRunOf = (env: Readonly<Record<string, string | undefined>>): CallerRun => {
  const named = env[RUN_ENV];
  if (named === undefined) return { _tag: "None" };
  return /^[1-9][0-9]*$/.test(named)
    ? { _tag: "Named", run: Number(named) }
    : { _tag: "Malformed", value: named };
};

/**
 * Whether a write from `caller` is stale: the caller names a run, and that run
 * is not the open one the write would land on. A caller that names no run is
 * never stale, so a write with no run id applies as it always did.
 */
export const isStaleWrite = (caller: number | undefined, open: number | undefined): boolean =>
  caller !== undefined && caller !== open;

/** The id of the task's open run of `role`: where a write for that role lands. */
export const openRunOf = (runs: ReadonlyArray<Run>, role: Run["role"]): number | undefined =>
  runs.findLast((run) => run.open && run.role === role)?.id;

/** Whether the task's run `id` is open. */
export const isOpenRun = (runs: ReadonlyArray<Run>, id: number): boolean =>
  runs.some((run) => run.id === id && run.open);

/**
 * The task-log line for a write the fence refused. It names the write and
 * the runs, never the write's own text, which came from a run that no longer
 * holds the task.
 */
export const ignoredLine = (write: string, caller: number, open: number | undefined): string =>
  `foreman: ignored the ${write} from run ${caller}: ${
    open === undefined ? "the task has no open run" : `the open run is ${open}`
  }`;
