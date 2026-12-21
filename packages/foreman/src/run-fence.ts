import { Option } from "effect";
import { isNamed } from "tasks/endings";
import type { Run } from "tasks";

/**
 * The environment variable that names the run an agent was launched for, by
 * its store id. A command the agent runs reads it to fence its own writes.
 */
export const RUN_ENV = "FOREMAN_RUN";

/**
 * A write an agent asks foreman for. `exit`, `wall` and `log` come from an
 * agent at work, and foreman ends an agent's terminal when its run closes, so
 * only an open run makes them. `usage` is the one write that follows a run's
 * close by design: a harness reports its totals after the agent's last turn,
 * and settle may close the run first.
 */
export type Write = "exit" | "wall" | "turn" | "usage" | "log";

/**
 * Where a run stands for the agent it was launched for.
 *
 * - `open`: the run is open, and the agent holds it.
 * - `finished`: the run closed on an ending its agent named (`isNamed`: an
 *   exit or a blocked ending), and no newer row of its role has been written.
 *   Its harness may still report the totals of the work it ended.
 * - `taken`: foreman took the run from its agent: it closed with a process
 *   ending (requeued `released`, `vanished`, `stopped`, `walled`, `canceled`),
 *   a newer run of its role replaced it, or the task has no such run. A
 *   resumed holder or an agent behind a link that came back is here.
 */
export type Standing =
  | { readonly _tag: "open" }
  | { readonly _tag: "finished" }
  | { readonly _tag: "taken"; readonly why: string };

/**
 * Where run `id` of a task stands, from the task's runs. The store's write of
 * a token usage (`recordUsage` in `tasks/src/runs.ts`) applies the same rule
 * in its own statement, so a replacement between a read and the write never
 * receives it.
 */
export const standingOf = (runs: ReadonlyArray<Run>, id: number): Standing => {
  const run = runs.find((candidate) => candidate.id === id);
  if (run === undefined) return { _tag: "taken", why: "the task has no such run" };
  // Foreman closes a run before it opens the run that replaces it, so an open
  // run is never replaced; a row written beside it (a hand-recorded run, an
  // operator's verdict) does not take it.
  if (run.open) return { _tag: "open" };
  const newer = runs.findLast((other) => other.role === run.role && other.id > id);
  if (newer !== undefined) return { _tag: "taken", why: `${run.role} run ${newer.id} replaced it` };
  return Option.match(run.ending, {
    onNone: () => ({ _tag: "taken", why: "it closed with no ending" }) as const,
    onSome: (ending) =>
      isNamed(ending)
        ? ({ _tag: "finished" } as const)
        : { _tag: "taken", why: `it ended ${ending}` },
  });
};

/**
 * Whether a run standing as `standing` makes `write`. Pure, so the whole
 * accept-or-drop table is tested in one place (`run-fence.test.ts`).
 */
export const accepts = (standing: Standing, write: Write): boolean =>
  standing._tag === "open" || (standing._tag === "finished" && write === "usage");

/**
 * The reason a write from run `caller` was refused, or undefined when the run
 * makes it. One function for every write, so every refusal reads the same.
 */
export const refusalOf = (
  runs: ReadonlyArray<Run>,
  caller: number,
  write: Write,
): string | undefined => {
  const standing = standingOf(runs, caller);
  if (accepts(standing, write)) return undefined;
  return ignoredLine(write, caller, standing._tag === "taken" ? standing.why : "it is closed");
};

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

/** The id of the task's open run of `role`: where a write for that role lands. */
export const openRunOf = (runs: ReadonlyArray<Run>, role: Run["role"]): number | undefined =>
  runs.findLast((run) => run.open && run.role === role)?.id;

const WRITE_NAMES: Record<Write, string> = {
  exit: "exit",
  wall: "usage wall",
  turn: "turn report",
  usage: "token usage report",
  log: "log note",
};

/**
 * The task-log line for a write the fence refused. It names the write, the
 * run and why, never the write's own text, which came from an agent that no
 * longer holds the run.
 */
export const ignoredLine = (write: Write, caller: number, why: string): string =>
  `foreman: ignored the ${WRITE_NAMES[write]} from run ${caller}: ${why}`;
