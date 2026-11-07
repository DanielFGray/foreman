/**
 * The pure schemas of a run as a reader sees it: its role, work, outcome, the
 * record and the charge. No store I/O, so a browser bundle may import this module
 * (`tasks/schemas`).
 */
import { Option, Schema as S } from "effect";
import { Ending } from "./endings.ts";

/** The registry's four words for how a run went. */
export const Outcome = S.Literals(["committed", "dropped", "handed-off", "answered"]);
export type Outcome = typeof Outcome.Type;

/**
 * What part a run plays on its task. An author writes the branch, a reviewer
 * reads it, and a check runs a pipeline block's command on it. A check runs no
 * agent.
 */
export const Role = S.Literals(["author", "review", "check"]);
export type Role = typeof Role.Type;

/** The kinds of work an author's run can be. */
export const AUTHOR_WORK = ["build", "correction", "research"] as const;

/** The `work` column: an author's run says what kind of work it was. */
export const Work = S.Literals([...AUTHOR_WORK, "review", "check"]);
export type Work = typeof Work.Type;

/** An agent's work: a check is written by `recordCheck`, never opened. */
export const AgentWork = S.Literals([...AUTHOR_WORK, "review"]);

export const roleOf = (work: Work): Role =>
  work === "review" || work === "check" ? work : "author";

/** One row of `runs`, as foreman reads it. */
export const Run = S.Struct({
  id: S.Int,
  task: S.String,
  role: Role,
  rung: S.Option(S.String),
  node: S.Option(S.String),
  commit: S.Option(S.String),
  /**
   * An author on the operator's branch: the commit it started from. Absent for
   * a run on a task branch, whose fork point git keeps.
   */
  base: S.Option(S.String),
  /** Absent while the run is open, and for a run foreman did not settle. */
  ending: S.Option(Ending),
  rounds: S.Option(S.Int),
  /** A run is open until it closes. */
  open: S.Boolean,
  /** The author run foreman landed when the task completed. */
  landed: S.Boolean,
});
export type Run = typeof Run.Type;

/**
 * The registry outcome a closing run is written with.
 *
 * Stored with the ending, not derived in a view: a run launched by hand has an
 * outcome and no ending. Landing later sets the author run's outcome to
 * `committed` or `answered`.
 */
export const outcomeOf = (ending: Ending): Outcome =>
  ending === "canceled" ? "dropped" : "handed-off";

/**
 * A rung charged with failing a task: an exit that `fails` named it, or a rung
 * spent by its stopped runs, or an operator's floor under a chosen rung.
 */
export const Charge = S.Struct({
  rung: S.String,
  /** The newest run on the task when the charge was written; absent when it had none. */
  run: S.Option(S.Int),
  /** The operator took the charge back. */
  forgiven: S.Boolean,
});
export type Charge = typeof Charge.Type;

/**
 * One run as a history reader sees it: the whole row with its times, for a
 * report, a trace or a task's record. Placement reads `Run`, which leaves the
 * times out.
 */
export const RunRecord = S.Struct({
  id: S.Int,
  project: S.String,
  task: S.String,
  work: Work,
  rung: S.OptionFromNullOr(S.String),
  model: S.OptionFromNullOr(S.String),
  node: S.OptionFromNullOr(S.String),
  commit: S.OptionFromNullOr(S.String),
  ending: S.OptionFromNullOr(S.String),
  outcome: S.OptionFromNullOr(Outcome),
  rounds: S.OptionFromNullOr(S.Int),
  /** The notes the run's exit carried. */
  notes: S.OptionFromNullOr(S.String),
  /** Absent for a run recorded before starts were kept. */
  startedAt: S.OptionFromNullOr(S.Date),
  /** Absent while the run is open. */
  closedAt: S.OptionFromNullOr(S.Date),
  costUsd: S.OptionFromNullOr(S.Finite),
});
export type RunRecord = typeof RunRecord.Type;

/** How long a closed run took, in milliseconds; absent without both times. */
export const durationOf = (run: RunRecord): Option.Option<number> =>
  Option.zipWith(
    run.startedAt,
    run.closedAt,
    (started, closed) => closed.getTime() - started.getTime(),
  );

