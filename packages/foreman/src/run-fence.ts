import { Option } from "effect";
import { isExit } from "tasks/endings";
import type { Run } from "tasks";

/**
 * The environment variable that names the run an agent was launched for, by
 * its store id. A command the agent runs reads it to fence its own writes.
 */
export const RUN_ENV = "FOREMAN_RUN";

/**
 * A write an agent asks foreman for. `exit` and `wall` act on the run's
 * outcome, so only an open run makes them. `log` and `usage` describe the
 * agent's own work, which goes on after its run closed on an exit: foreman
 * keeps a handed-off author's pane for correction rounds, and a harness
 * reports its totals after the agent's last turn.
 */
export type Write = "exit" | "wall" | "usage" | "log";

/**
 * Where a run stands for the agent it was launched for.
 *
 * - `open`: the run is open, and the agent holds it.
 * - `finished`: the run closed on an exit (`isExit`), the agent's own end of
 *   its work, and the step that exit led to is still under way: no newer row
 *   of its role has been written, and no newer agent run of the task has
 *   closed on an exit of its own. A handed-off author is here until a review
 *   names its exit, across a reviewer foreman had to replace.
 * - `taken`: foreman took the run from its agent: it closed with a process
 *   ending (requeued `released`, `vanished`, `stopped`, `walled`, `canceled`),
 *   a newer run of its role replaced it, an agent run after it has closed on
 *   an exit, or the task has no such run. A resumed holder or an agent behind
 *   a link that came back is here.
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
  // The step a finished run handed to is over once an agent run after it has
  // closed on an exit: a review that returned or approved ends its author's
  // correction rounds. A reviewer that vanished or hit a wall decided nothing,
  // and its replacement may still send the author a round. A check run is no
  // agent's.
  const after = runs.find(
    (other) =>
      other.id > id &&
      other.role !== "check" &&
      !other.open &&
      Option.exists(other.ending, isExit),
  );
  if (after !== undefined) {
    const ending = Option.getOrThrow(after.ending);
    return { _tag: "taken", why: `${after.role} run ${after.id} after it ended ${ending}` };
  }
  return Option.match(run.ending, {
    onNone: () => ({ _tag: "taken", why: "it closed with no ending" }) as const,
    onSome: (ending) =>
      isExit(ending)
        ? ({ _tag: "finished" } as const)
        : { _tag: "taken", why: `it ended ${ending}` },
  });
};

/**
 * Whether a run standing as `standing` makes `write`. Pure, so the whole
 * accept-or-drop table is tested in one place (`run-fence.test.ts`).
 */
export const accepts = (standing: Standing, write: Write): boolean =>
  standing._tag === "open" ||
  (standing._tag === "finished" && (write === "log" || write === "usage"));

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
