/**
 * Task shapes the UI contract sends for `TaskShow` and dispatch. Browser-safe:
 * Schemas only, no store I/O (`docs/web-ui.md`).
 */
import { Schema as S } from "effect";

/** The ways an intervention can resume a task (same order as `actions.ts`). */
export const INTERVENTIONS = ["continue", "diagnose", "review"] as const;

/** One log line as `foreman show --json` prints it. */
export const ShowLog = S.Struct({
  message: S.String,
  createdAt: S.Date,
});
export type ShowLog = typeof ShowLog.Type;

/** One run in a task's history, as the contract encodes it. */
export const ShowRun = S.Struct({
  id: S.Int,
  project: S.String,
  task: S.String,
  work: S.String,
  rung: S.OptionFromNullOr(S.String),
  model: S.OptionFromNullOr(S.String),
  node: S.OptionFromNullOr(S.String),
  commit: S.OptionFromNullOr(S.String),
  ending: S.OptionFromNullOr(S.String),
  outcome: S.OptionFromNullOr(S.String),
  rounds: S.OptionFromNullOr(S.Int),
  notes: S.OptionFromNullOr(S.String),
  startedAt: S.OptionFromNullOr(S.Date),
  closedAt: S.OptionFromNullOr(S.Date),
  costUsd: S.OptionFromNullOr(S.Finite),
});
export type ShowRun = typeof ShowRun.Type;

/** Run summary numbers under the history table. */
export const ShowSummary = S.Struct({
  elapsedMinutes: S.OptionFromNullOr(S.Finite),
  agentMinutes: S.OptionFromNullOr(S.Finite),
  authorRuns: S.Int,
  returned: S.Int,
  rounds: S.OptionFromNullOr(S.Int),
});
export type ShowSummary = typeof ShowSummary.Type;

/**
 * The task body `foreman show --json` spreads: tracker fields plus the log.
 * Options the CLI unwraps for JSON stay as OptionFromNullOr here.
 */
export const ShowTask = S.Struct({
  id: S.String,
  project: S.String,
  type: S.Literals(["task", "epic"]),
  title: S.String,
  description: S.String,
  definitionOfDone: S.OptionFromNullOr(S.String),
  status: S.String,
  priority: S.Finite,
  parent: S.OptionFromNullOr(S.String),
  labels: S.Array(S.String),
  createdAt: S.Date,
  updatedAt: S.Date,
  lastActivityAt: S.Date,
  parked: S.optional(S.String),
  tip: S.optional(S.String),
  logs: S.Array(ShowLog),
});
export type ShowTask = typeof ShowTask.Type;

/** One task whole: fields, step, run history and summary. */
export const TaskShowView = S.Struct({
  task: ShowTask,
  step: S.NullOr(S.String),
  history: S.Array(ShowRun),
  summary: ShowSummary,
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
