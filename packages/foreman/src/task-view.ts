/**
 * What `foreman show --json` prints and the UI contract's `TaskShow` replies
 * with, plus the dispatch shapes. Browser-safe: Schemas from `tasks/schemas`
 * only, no store I/O (`docs/web-ui.md`).
 */
import { Schema as S } from "effect";
import { Charge, Item, LogEntry, Run, RunRecord } from "tasks/schemas";

/** The ways an intervention can resume a task (same order as `actions.ts`). */
export const INTERVENTIONS = ["continue", "diagnose", "review"] as const;

/** Run summary numbers under the history table; an absent value is null in JSON. */
export const RunSummary = S.Struct({
  /** From the first run's start to the last run's close when the task is done, else to `now`. */
  elapsedMinutes: S.OptionFromNullOr(S.Finite),
  /** The durations of author and review runs, summed. */
  agentMinutes: S.OptionFromNullOr(S.Finite),
  authorRuns: S.Int,
  /** Review runs that ended `returned`. */
  returned: S.Int,
  /** The rounds of the author runs, summed. */
  rounds: S.OptionFromNullOr(S.Int),
});
export type RunSummary = typeof RunSummary.Type;

/**
 * The task body `foreman show --json` prints: the tracker's item, its runs,
 * its charges, its park, its branch tip and its log. The two Option fields
 * travel as null on the wire, so the CLI can print them as absent keys.
 */
export const ShowTask = S.Struct({
  ...Item.fields,
  parent: S.OptionFromNullOr(S.String),
  definitionOfDone: S.OptionFromNullOr(S.String),
  runs: S.Array(Run),
  charges: S.Array(Charge),
  parked: S.optional(S.String),
  tip: S.optional(S.String),
  logs: S.Array(LogEntry),
});
export type ShowTask = typeof ShowTask.Type;

/** One task whole: fields, step, run history and summary. */
export const TaskShowView = S.Struct({
  task: ShowTask,
  step: S.NullOr(S.String),
  history: S.Array(RunRecord),
  summary: RunSummary,
});
export type TaskShowView = typeof TaskShowView.Type;

/** A queued task started on a rung. */
export const TaskDispatchResult = S.Struct({
  id: S.String,
  rung: S.String,
});
export type TaskDispatchResult = typeof TaskDispatchResult.Type;

/** How an intervention resumes a task. */
export const Intervention = S.Literals(INTERVENTIONS);
export type Intervention = typeof Intervention.Type;
