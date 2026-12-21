/**
 * The records of work on a task: its runs, the rungs charged with failing it,
 * and its park. `Runs` reads and writes them in the task store's connection.
 */
import { Context, Effect, Layer, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { connectionAt, store } from "./connection.ts";
import { Ending, isNamed, PROCESS_ENDINGS } from "./endings.ts";
import { TaskEvent } from "./item.ts";
import {
  CommitRange,
  type CommitRangeInput,
  commitsOfRun,
  runsOfCommit,
  unrecordedCommits,
  writeRange,
} from "./run-commits.ts";
import { AGENT_WORK, AUTHOR_WORK, DEFECT_KINDS, LAP_WORK, OUTCOMES, WORK } from "./run-values.ts";
import { Tasks, TaskError } from "./store.ts";
import { formatGo, parseStored } from "./time.ts";

export {
  BLOCKED_ENDINGS,
  BLOCKED_REASONS,
  type BlockedEnding,
  type BlockedReason,
  blockedReasonOf,
  Ending,
  isExit,
  isNamed,
} from "./endings.ts";
export {
  CommitRange,
  type CommitRangeInput,
  type CommitRun,
  type RunCommits,
  type RunCommit,
  type UnrecordedCommit,
} from "./run-commits.ts";

/** A check run is written closed: its command exited 0, or it did not. */
export const CHECK_ENDINGS = ["passed", "failed"] as const;
export const CheckEnding = S.Literals(CHECK_ENDINGS);
export type CheckEnding = typeof CheckEnding.Type;

/** The registry's four words for how a run went. */
export const Outcome = S.Literals(OUTCOMES);
export type Outcome = typeof Outcome.Type;

/**
 * What part a run plays on its task. An author writes the branch, a reviewer
 * reads it, a check runs a pipeline block's command on it, and a land records
 * the landing of a route that goes on past its land block. A check and a land
 * run no agent.
 */
export const Role = S.Literals(["author", "review", "check", "land"]);
export type Role = typeof Role.Type;

/** The `work` column: an author's run says what kind of work it was. */
export const Work = S.Literals(WORK);
export type Work = typeof Work.Type;

/** An agent's work: a check and a land are written closed (`recordCheck`, `recordLanding`), never opened. */
const AgentWork = S.Literals(AGENT_WORK);

/** A defect a review recorded against a run. */
export const DefectKind = S.Literals(DEFECT_KINDS);
export type DefectKind = typeof DefectKind.Type;

export const roleOf = (work: Work): Role =>
  work === "review" || work === "check" || work === "land" ? work : "author";

/** Whether a run landed: its outcome is `committed` or `answered`. */
export const landedOf = (outcome: Option.Option<Outcome>): boolean =>
  Option.exists(outcome, (value) => value === "committed" || value === "answered");

/** One row of `runs`, as foreman reads it. */
export const Run = S.Struct({
  id: S.Int,
  task: S.String,
  role: Role,
  submission: S.optional(S.Literals(["land", "review"])),
  /** What the run did; a `correction` is a round of its lap's author. */
  work: Work,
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
  notes: S.optional(S.Option(S.String)),
  rounds: S.Option(S.Int),
  /**
   * The harness's session id, when known: the session a correction round
   * resumes. Absent until foreman assigned it at launch or found it at handoff.
   */
  session: S.Option(S.String),
  /** A run is open until it closes. */
  open: S.Boolean,
  /** The author run foreman landed when the task completed. */
  landed: S.Boolean,
  /** Absent for a run recorded before starts were kept. */
  startedAt: S.Option(S.Date),
  /**
   * The usage wall the run's harness reported, in its own words. It lasts as
   * long as the run: settle reads it to end the run `walled`.
   */
  wall: S.Option(S.String),
  /**
   * When the run's harness last reported its turn ended, cleared when the next
   * turn starts. Absent while a turn runs or when the harness reports no turn
   * hooks.
   */
  turnEndedAt: S.Option(S.Date),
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

/** A new run as callers write it; decoded once at `openRun`. */
export const NewRun = S.Struct({
  project: S.String,
  task: S.String,
  slice: S.String,
  kind: S.String,
  pool: S.String,
  model: S.String,
  rung: S.OptionFromOptional(S.String),
  node: S.String,
  work: AgentWork,
  /** A review run records the branch tip it reads. */
  commit: S.OptionFromOptional(S.String),
  /** An author on the operator's branch records the commit it starts from. */
  base: S.OptionFromOptional(S.String),
  /** Correction rounds already counted; absent for a run that starts new. */
  rounds: S.OptionFromOptional(S.Int),
  /** The harness session the run starts in or resumes, when foreman chose its id. */
  session: S.OptionFromOptional(S.String),
  size: S.OptionFromOptional(S.Int),
  evidence: S.OptionFromOptional(S.String),
});
export type NewRun = typeof NewRun.Type;
export type NewRunInput = typeof NewRun.Encoded;

/**
 * An agent run recorded after it ended, by someone who ran it outside the
 * dispatcher. Foreman writes its own runs open and closes them later; a hand
 * run has no rung, node or ending, so it is written closed in one step.
 */
export const HandRun = S.Struct({
  project: S.String,
  task: S.String,
  slice: S.String,
  kind: S.String,
  pool: S.String,
  model: S.String,
  work: AgentWork,
  outcome: Outcome,
  startedAt: S.Date,
  closedAt: S.Date,
  rounds: S.Int,
  size: S.Int,
  reportAccurate: S.Boolean,
  notes: S.OptionFromOptional(S.String),
  defects: S.Array(S.Struct({ kind: DefectKind, detail: S.String })),
  /** The commits the agent wrote, read from its worktree. */
  range: S.OptionFromOptional(CommitRange),
});
export type HandRun = typeof HandRun.Type;
export type HandRunInput = typeof HandRun.Encoded;

/** A check block's run: its command ran on the branch at `commit`. */
export const CheckRun = S.Struct({
  project: S.String,
  task: S.String,
  node: S.String,
  command: S.String,
  commit: S.String,
  ending: CheckEnding,
});
export type CheckRun = typeof CheckRun.Type;

/**
 * A land block's landing, on a route that goes on past the land: the exit it
 * names, the commit that holds the task's work on the target, and that
 * commit's first parent, the target before the work.
 */
export const LandRun = S.Struct({
  project: S.String,
  task: S.String,
  node: S.String,
  ending: S.String,
  commit: S.String,
  base: S.String,
});
export type LandRun = typeof LandRun.Type;

/**
 * A verdict the operator wrote at a review block, in place of the reviewer's:
 * a run written closed, with the exit the operator named and the notes the next
 * agent reads. A closed run cannot change its exit, so the verdict is a run of
 * its own beside the reviewer's.
 */
export const VerdictRun = S.Struct({
  project: S.String,
  task: S.String,
  slice: S.String,
  node: S.String,
  /** The id of the exit named. */
  ending: Ending,
  commit: S.String,
  notes: S.String,
});
export type VerdictRun = typeof VerdictRun.Type;

/** The ending a run closes with, and the branch tip it leaves. */
export const RunClose = S.Struct({
  ending: Ending,
  commit: S.OptionFromOptional(S.String),
});
export type RunClose = typeof RunClose.Type;
export type RunCloseInput = typeof RunClose.Encoded;

/**
 * The endings that close a task's open runs, per role. A role with no ending
 * is left open. The author run takes `commit` as the branch tip it leaves.
 */
export const RoleEndings = S.Struct({
  author: S.OptionFromOptional(Ending),
  review: S.OptionFromOptional(Ending),
  commit: S.OptionFromOptional(S.String),
  /** The commits an author run that named no exit wrote, read at its tip. */
  range: S.OptionFromOptional(CommitRange),
});
export type RoleEndings = typeof RoleEndings.Type;
export type RoleEndingsInput = typeof RoleEndings.Encoded;

/**
 * An exit an agent names, with the commit it names it on. `ending` is what the
 * run stores: the exit's id in the drawing, which is never a process ending.
 * It is checked when written, so a process ending fails as a `TaskError`.
 */
export const ExitRecord = S.Struct({
  /**
   * The run the exit was decided against. With it the exit lands only while
   * that run is still open; absent, on the task's newest open agent run.
   */
  run: S.OptionFromOptional(S.Int),
  ending: S.String,
  /** The task's tip when the exit is named; absent when the task has no tip to read. */
  commit: S.OptionFromOptional(S.String),
  /** What the agent wrote with its exit, such as a reviewer's findings. A second exit replaces it, so absent clears it. */
  notes: S.OptionFromOptional(S.String),
  /** The commits an author's exit names, from its fork point to the tip. Absent for a reviewer's exit, which wrote none. */
  range: S.OptionFromOptional(CommitRange),
  /**
   * The role of the run the exit is named on, when the caller says. Two agent
   * runs of different roles can be open at once (a reviewer's, and the
   * author's answer to its correction round); absent, the newest open run.
   */
  role: S.OptionFromOptional(Role),
});
export type ExitRecord = typeof ExitRecord.Type;
export type ExitRecordInput = typeof ExitRecord.Encoded;

/** An exit an agent names, and the status move it makes. */
export const NamedExit = S.Struct({
  ...ExitRecord.fields,
  event: S.OptionFromOptional(TaskEvent),
});
export type NamedExit = typeof NamedExit.Type;
export type NamedExitInput = typeof NamedExit.Encoded;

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

export class RunError extends S.TaggedError<RunError>()("RunError", {
  id: S.Number,
  detail: S.String,
}) {}

export interface SubmissionRun {
  readonly project: string;
  readonly task: string;
  readonly slice: string;
  readonly node: string;
  readonly ending: Ending;
  readonly commit: string;
  readonly mode: "land" | "review";
  readonly range: CommitRangeInput | undefined;
}

const SUBMISSION_KIND = { land: "outside", review: "outside-review" } as const;

const RunRow = S.Struct({
  kind: S.NullOr(S.String),
  id: S.Int,
  task: S.String,
  work: Work,
  rung: S.OptionFromNullOr(S.String),
  node: S.OptionFromNullOr(S.String),
  commit: S.OptionFromNullOr(S.String),
  base: S.OptionFromNullOr(S.String),
  ending: S.OptionFromNullOr(Ending),
  notes: S.OptionFromNullOr(S.String),
  rounds: S.OptionFromNullOr(S.Int),
  outcome: S.OptionFromNullOr(Outcome),
  started_at: S.OptionFromNullOr(S.String),
  closed_at: S.OptionFromNullOr(S.String),
  wall: S.OptionFromNullOr(S.String),
  turn_ended_at: S.OptionFromNullOr(S.String),
  session: S.OptionFromNullOr(S.String),
});

const runOf = (row: typeof RunRow.Type): Run => ({
  id: row.id,
  task: row.task,
  role: roleOf(row.work),
  work: row.work,
  ...(row.kind === SUBMISSION_KIND.land
    ? { submission: "land" as const }
    : row.kind === SUBMISSION_KIND.review
      ? { submission: "review" as const }
      : {}),
  rung: row.rung,
  node: row.node,
  commit: row.commit,
  base: row.base,
  ending: row.ending,
  ...(Option.isSome(row.notes) ? { notes: row.notes } : {}),
  rounds: row.rounds,
  session: row.session,
  open: Option.isNone(row.closed_at),
  landed: landedOf(row.outcome),
  startedAt: Option.flatMap(row.started_at, parseStored),
  wall: row.wall,
  turnEndedAt: Option.flatMap(row.turn_ended_at, parseStored),
});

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
  /** The minutes the harness reported its agent active; absent where it reported none. */
  activeMinutes: S.OptionFromNullOr(S.Finite),
  /** Input, cache and output tokens together; absent where the harness reported none. */
  tokens: S.OptionFromNullOr(S.Int),
  /** The usage wall the run's harness reported, in its own words; absent when none was recorded. */
  wall: S.OptionFromNullOr(S.String),
});
export type RunRecord = typeof RunRecord.Type;

/**
 * What one agent run spent, as its harness counted it. A subscription route
 * reports a cost of 0 and still counts its tokens.
 */
export const Usage = S.Struct({
  input: S.Int,
  output: S.Int,
  reasoning: S.Int,
  cacheRead: S.Int,
  cacheWrite: S.Int,
  costUsd: S.Finite,
});
export type Usage = typeof Usage.Type;

/** How long a closed run took, in milliseconds; absent without both times. */
export const durationOf = (run: RunRecord): Option.Option<number> =>
  Option.zipWith(
    run.startedAt,
    run.closedAt,
    (started, closed) => closed.getTime() - started.getTime(),
  );

/** A `runs` row with the columns a `RunRecord` reads, times as stored. */
const RecordRow = S.Struct({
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
  notes: S.OptionFromNullOr(S.String),
  started_at: S.OptionFromNullOr(S.String),
  closed_at: S.OptionFromNullOr(S.String),
  actual_cost_usd: S.OptionFromNullOr(S.Finite),
  active_minutes: S.OptionFromNullOr(S.Finite),
  tokens: S.OptionFromNullOr(S.Int),
  wall: S.OptionFromNullOr(S.String),
});

const recordOf = ({
  started_at,
  closed_at,
  actual_cost_usd,
  active_minutes,
  ...row
}: typeof RecordRow.Type): RunRecord => ({
  ...row,
  activeMinutes: active_minutes,
  startedAt: Option.flatMap(started_at, parseStored),
  closedAt: Option.flatMap(closed_at, parseStored),
  costUsd: actual_cost_usd,
});

/** `date` in the layout SQLite's `datetime('now')` writes, which the run times use. */
const sqliteTime = (date: Date): string => date.toISOString().slice(0, 19).replace("T", " ");

const IdRow = S.Struct({ id: S.Int });
const ModelRow = S.Struct({ model: S.String });
const OpenRow = S.Struct({ id: S.Int, work: Work });
const OpenEndingRow = S.Struct({ ending: S.OptionFromNullOr(Ending) });
const RoundsRow = S.Struct({ rounds: S.Int });
const StartRow = S.Struct({ rung: S.String, started_at: S.String });
const ChargeRow = S.Struct({
  task: S.String,
  rung: S.String,
  run: S.OptionFromNullOr(S.Int),
  forgiven_at: S.OptionFromNullOr(S.String),
});
const ParkRow = S.Struct({ task: S.String, reason: S.String });
const ParkedTaskRow = S.Struct({ task: S.String });

/** A fleet event as written: the feed's `kind`, the task it is about, and one line. */
export interface NewFleetEvent {
  readonly kind: string;
  readonly task: string;
  readonly project: string;
  readonly text: string;
}

/** A fleet event as stored, with the id that orders it and when it was written. */
export interface FleetEventRecord extends NewFleetEvent {
  readonly id: number;
  readonly at: Date;
}

const FleetEventRow = S.Struct({
  id: S.Int,
  at: S.String,
  kind: S.String,
  task: S.String,
  project: S.String,
  text: S.String,
});

/** Decodes the rows a query answered; a row the schema refuses is a defect. */
const rowsOf =
  <A, I>(schema: S.Codec<A, I>) =>
  (rows: ReadonlyArray<unknown>) =>
    S.decodeUnknownEffect(S.Array(schema))(rows).pipe(Effect.orDie);

/** Appends `value` to the list `key` holds in `grouped`. */
const pushTo = <A>(grouped: Map<string, Array<A>>, key: string, value: A): void => {
  grouped.set(key, [...(grouped.get(key) ?? []), value]);
};

export class Runs extends Context.Service<Runs>()("Runs", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* Tasks;

    /** The SQL condition that keeps the runs of `role`. */
    const ofRole = (role: Role) =>
      role === "author" ? sql.in("work", AUTHOR_WORK) : sql`work = ${role}`;

    /**
     * The run that carries a lap's totals: for an author the run that started
     * the lap, not a correction round, because a harness reports one session's
     * totals and the round resumes that session.
     */
    const carrying = (role: Role) =>
      role === "author" ? sql.in("work", LAP_WORK) : sql`work = ${role}`;

    /**
     * Writes the harness session id of the task's latest run of this role that
     * carries it, found after the run started (a harness that chooses its own id).
     */
    const recordSession = (task: string, role: Role, session: string) =>
      sql`UPDATE runs SET session = ${session}
        WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND ${carrying(role)})`.pipe(
        Effect.asVoid,
      );

    /** Runs a `run-commits` query on this service's connection. */
    const inStore = <A, E>(query: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      query.pipe(Effect.provideService(SqlClient.SqlClient, sql));

    /**
     * The model's one name, and the spelling the harness launched under when
     * that differs. An alias spells a model the registry knows by another name
     * within its harness, so a run is filed under the target and every count of
     * the model reads one. Another harness's spelling of the same name is not
     * this alias: it is that harness's own model.
     */
    const nameOf = (harness: string, spelling: string) =>
      sql`SELECT model FROM aliases WHERE harness = ${harness} AND alias = ${spelling}`.pipe(
        Effect.flatMap(rowsOf(ModelRow)),
        Effect.map((rows) => {
          const found = Option.fromIterable(rows);
          return Option.match(found, {
            onNone: () => ({ model: spelling, raw: null }),
            onSome: (row) => ({ model: row.model, raw: spelling }),
          });
        }),
      );

    /** Opens a run: it has a start and no end. Answers the new run's id. */
    const openRun = (input: NewRunInput) =>
      Effect.gen(function* () {
        const run = yield* S.decodeEffect(NewRun)(input).pipe(Effect.orDie);
        const name = yield* nameOf(run.kind, run.model);
        const rows = yield* sql`INSERT INTO runs
          (project, task, slice, kind, pool, model, raw_model, rung, node, work, "commit", base, rounds, size,
           evidence, session, started_at, closed_at, outcome)
          VALUES (${run.project}, ${run.task}, ${run.slice}, ${run.kind}, ${run.pool}, ${name.model}, ${name.raw},
                  ${Option.getOrNull(run.rung)}, ${run.node}, ${run.work},
                  ${Option.getOrNull(run.commit)}, ${Option.getOrNull(run.base)},
                  ${Option.getOrNull(run.rounds)}, ${Option.getOrNull(run.size)},
                  ${Option.getOrNull(run.evidence)}, ${Option.getOrNull(run.session)}, datetime('now'), NULL, NULL)
          RETURNING id`.pipe(Effect.flatMap(rowsOf(IdRow)));
        const created = yield* Effect.fromOption(Option.fromIterable(rows)).pipe(Effect.orDie);
        return created.id;
      });

    /** Records a submitted patch as a closed author run with no ladder rung. */
    const recordSubmission = (run: SubmissionRun) =>
      Effect.gen(function* () {
        const range =
          run.range === undefined
            ? undefined
            : yield* S.decodeEffect(CommitRange)(run.range).pipe(Effect.orDie);
        const rows = yield* sql`INSERT INTO runs
          (project, task, slice, kind, pool, model, node, work, "commit", ending, outcome,
           started_at, closed_at)
          VALUES (${run.project}, ${run.task}, ${run.slice}, ${SUBMISSION_KIND[run.mode]}, 'outside',
                  'outside', ${run.node}, 'build', ${run.commit}, ${run.ending},
                  ${outcomeOf(run.ending)}, datetime('now'), datetime('now'))
          RETURNING id`.pipe(Effect.flatMap(rowsOf(IdRow)));
        const created = yield* Effect.fromOption(Option.fromIterable(rows)).pipe(Effect.orDie);
        if (range !== undefined) yield* inStore(writeRange(created.id, range));
      });

    /**
     * Records a check run, closed, with its ending. A check is written only once
     * its command has exited, so a check that never finished leaves no run, and
     * the next reading runs it again.
     */
    const recordCheck = (check: CheckRun) =>
      sql`INSERT INTO runs
        (project, task, slice, node, work, "commit", ending, started_at, closed_at)
        VALUES (${check.project}, ${check.task}, ${check.command}, ${check.node}, 'check',
                ${check.commit}, ${check.ending}, datetime('now'), datetime('now'))`.pipe(
        Effect.asVoid,
      );

    /**
     * Records a landing, closed, with the exit its land block names. Written in
     * the landing's own transaction, after the work is on the target.
     */
    const recordLanding = (land: LandRun) =>
      sql`INSERT INTO runs
        (project, task, slice, node, work, "commit", base, ending, started_at, closed_at)
        VALUES (${land.project}, ${land.task}, ${land.node}, ${land.node}, 'land',
                ${land.commit}, ${land.base}, ${land.ending}, datetime('now'), datetime('now'))`.pipe(
        Effect.asVoid,
      );

    /** Records an operator's verdict, closed: a review run with no rung, whose exit and notes are the operator's. */
    const recordVerdict = (verdict: VerdictRun) =>
      sql`INSERT INTO runs
        (project, task, slice, kind, pool, model, node, work, "commit", ending, outcome, notes,
         started_at, closed_at)
        VALUES (${verdict.project}, ${verdict.task}, ${verdict.slice}, 'operator', 'operator',
                'operator', ${verdict.node}, 'review', ${verdict.commit}, ${verdict.ending},
                ${outcomeOf(verdict.ending)}, ${verdict.notes},
                datetime('now'), datetime('now'))`.pipe(Effect.asVoid);

    /**
     * Closes an open run with `ending` and the outcome that goes with it. An
     * exit the agent named while the run was open stands with the commit it was
     * named on; `ending` and `commit` are written only when it named none. A
     * review run keeps the tip it opened with. Fails when the run is not open.
     */
    const settle = (
      id: number,
      ending: Ending,
      commit: Option.Option<string>,
      range: Option.Option<CommitRange> = Option.none(),
    ) =>
      Effect.gen(function* () {
        const open = yield* sql`SELECT ending FROM runs
          WHERE id = ${id} AND closed_at IS NULL`.pipe(Effect.flatMap(rowsOf(OpenEndingRow)));
        const found = yield* Option.match(Option.fromIterable(open), {
          onNone: () => Effect.fail(new RunError({ id, detail: "not an open run" })),
          onSome: Effect.succeed,
        });
        const closing = Option.getOrElse(found.ending, () => ending);
        const tip = Option.match(found.ending, {
          onNone: () => Option.getOrNull(commit),
          onSome: () => null,
        });
        yield* sql`UPDATE runs
          SET ending = ${closing}, outcome = ${outcomeOf(closing)},
              "commit" = coalesce(${tip}, "commit"), closed_at = datetime('now')
          WHERE id = ${id}`;
        // The range is the tip's own, so it is kept only when the tip is: an
        // exit the agent named already recorded the range it wrote.
        if (tip !== null && Option.isSome(range)) yield* inStore(writeRange(id, range.value));
      });

    const closeRun = (id: number, input: RunCloseInput) =>
      S.decodeEffect(RunClose)(input).pipe(
        Effect.orDie,
        Effect.flatMap((close) => settle(id, close.ending, close.commit)),
      );

    /** Deletes an open run: the agent never started, so the run never happened. */
    const deleteOpenRun = (id: number) =>
      Effect.gen(function* () {
        const gone =
          yield* sql`DELETE FROM runs WHERE id = ${id} AND closed_at IS NULL RETURNING id`;
        if (gone.length === 0) return yield* new RunError({ id, detail: "not an open run" });
      });

    /**
     * Counts one more correction round on the task's latest author run, and
     * answers the new count. The run may be closed: a correction goes to the
     * author after its work was handed off to review.
     */
    const addRound = (task: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE runs SET rounds = coalesce(rounds, 0) + 1
          WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND ${carrying("author")})
          RETURNING rounds`.pipe(Effect.flatMap(rowsOf(RoundsRow)));
        const counted = yield* Option.match(Option.fromIterable(rows), {
          onNone: () =>
            Effect.fail(new TaskError({ id: task, detail: `${task} has no author run` })),
          onSome: Effect.succeed,
        });
        return counted.rounds;
      });

    /**
     * Writes the usage wall a harness reported on the task's open run of this
     * role, and nothing else: settle decides how the run ends. A second report
     * replaces the first. Fails when no run of the role is open, so a report
     * never lands on another role's run.
     *
     * A caller that names the run it was launched for (`run`) writes only
     * while that very run is open: the check and the write are one statement,
     * so a run that replaced it between a read and this write is never
     * touched. A write the fence refuses answers `"stale"` and changes nothing.
     */
    const recordWall = (task: string, role: Role, reason: string, run?: number) =>
      Effect.gen(function* () {
        const changed = yield* sql`UPDATE runs SET wall = ${reason}
          WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND closed_at IS NULL
                        AND ${ofRole(role)} AND (${run ?? null} IS NULL OR id = ${run ?? null}))
          RETURNING id`;
        if (changed.length > 0) return "written" as const;
        if (run !== undefined) return "stale" as const;
        return yield* new TaskError({ id: task, detail: `${task} has no open ${role} run` });
      });

    /**
     * Records when the run's harness reported its turn ended, or clears it
     * (`at === null`) when the next turn starts. Fenced like `recordWall`: a
     * caller that names its run writes only while that run is open.
     */
    const recordTurn = (task: string, role: Role, at: Date | null, run?: number) =>
      Effect.gen(function* () {
        const value = at === null ? null : at.toISOString();
        const changed = yield* sql`UPDATE runs SET turn_ended_at = ${value}
          WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND closed_at IS NULL
                        AND ${ofRole(role)} AND (${run ?? null} IS NULL OR id = ${run ?? null}))
          RETURNING id`;
        if (changed.length > 0) return "written" as const;
        if (run !== undefined) return "stale" as const;
        return yield* new TaskError({ id: task, detail: `${task} has no open ${role} run` });
      });

    /**
     * Writes a run's token counts and cost, as the harness's totals for the
     * whole run, over any it reported before. It lands on the latest run of
     * the role that carries a lap's totals (`carrying`), open or closed: a
     * harness reports after the agent's last turn, and settle may close the
     * run first.
     *
     * A caller that names the run it was launched for (`run`) writes only
     * while that run is open, or closed on an ending its agent named
     * (`isNamed`) and still the role's latest row: a run that closed with a
     * process ending, or that a newer row of its role replaced, was taken
     * from its agent. The totals land on the run that carries the named run's
     * lap: the named run itself, or for a correction round the lap run before
     * it. The check is part of the same statement, so a replacement between a
     * read and this write never receives it. Foreman's `standingOf`
     * (`run-fence.ts`) states the same rule. A write the fence refuses answers
     * `"stale"` and changes nothing.
     */
    const recordUsage = (task: string, role: Role, usage: Usage, run?: number) =>
      Effect.gen(function* () {
        const latest = sql`SELECT max(id) FROM runs WHERE task = ${task} AND ${ofRole(role)}`;
        const named = run ?? null;
        const changed = yield* sql`UPDATE runs
          SET input_tokens = ${usage.input}, output_tokens = ${usage.output},
            reasoning_tokens = ${usage.reasoning}, cache_read_tokens = ${usage.cacheRead},
            cache_write_tokens = ${usage.cacheWrite}, actual_cost_usd = ${usage.costUsd}
          WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND ${carrying(role)}
                        AND (${named} IS NULL OR id <= ${named}))
            AND (${named} IS NULL OR EXISTS (SELECT 1 FROM runs AS named
              WHERE named.id = ${named} AND named.task = ${task} AND ${ofRole(role)}
                AND (named.closed_at IS NULL
                  OR (NOT ${sql.in("named.ending", PROCESS_ENDINGS)} AND named.id = (${latest})))))
          RETURNING id`;
        if (changed.length > 0) return "written" as const;
        if (run !== undefined) return "stale" as const;
        return yield* new TaskError({ id: task, detail: `${task} has no ${role} run` });
      });

    /**
     * Writes the exit (or blocked ending), its commit and its notes on the task's open agent run,
     * and nothing else: the caller makes the status move, in the same
     * transaction when it wants the two together. The notes are replaced, not
     * kept, so an exit without notes clears those of the exit it replaces.
     * Fails when the task has no open agent run, since a closed run cannot
     * change its exit, or when `ending` is a process ending. An exit that
     * names its run fails the same way once that run has closed, whatever run
     * is open in its place: the check is part of the statement, so the
     * caller's transaction writes nothing for a run that was replaced after
     * it was read.
     */
    const writeExit = (task: string, exit: ExitRecord) =>
      Effect.gen(function* () {
        if (!isNamed(exit.ending))
          return yield* new TaskError({ id: task, detail: `${exit.ending} is no exit` });
        const named = Option.getOrNull(exit.run);
        const changed = yield* sql`UPDATE runs
          SET ending = ${exit.ending}, "commit" = coalesce(${Option.getOrNull(exit.commit)}, "commit"),
            notes = ${Option.getOrNull(exit.notes)}
          WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND closed_at IS NULL
                        AND ${Option.match(exit.role, { onNone: () => sql`work NOT IN ('check', 'land')`, onSome: ofRole })})
            AND (${named} IS NULL OR id = ${named})
          RETURNING id`.pipe(Effect.flatMap(rowsOf(IdRow)));
        const run = changed[0];
        if (run === undefined)
          return yield* new TaskError({
            id: task,
            detail: `${task} has no open run to name ${exit.ending} on`,
          });
        if (Option.isSome(exit.range)) yield* inStore(writeRange(run.id, exit.range.value));
      });

    const recordExit = (task: string, input: ExitRecordInput) =>
      S.decodeEffect(ExitRecord)(input).pipe(
        Effect.orDie,
        Effect.flatMap((exit) => writeExit(task, exit)),
      );

    /**
     * Names the exit that ends the task's open agent run, records the commit it
     * was named on, and makes the status move that goes with it, in one
     * transaction. A second exit in the same run replaces the first, commit
     * included. Fails as `recordExit` does.
     */
    const nameExit = (task: string, input: NamedExitInput) =>
      Effect.gen(function* () {
        const named = yield* S.decodeEffect(NamedExit)(input).pipe(Effect.orDie);
        yield* sql.withTransaction(
          writeExit(task, named).pipe(
            Effect.andThen(
              Option.match(named.event, {
                onNone: () => Effect.void,
                onSome: (event) => tasks.send(task, event),
              }),
            ),
          ),
        );
      });

    /**
     * Sets the outcome of the task's latest closed author run to what landing
     * made of its work: code `committed`, a report `answered`. Runs in the
     * transaction that completes the task.
     */
    const landAuthorRun = (task: string, research: boolean) =>
      sql`UPDATE runs SET outcome = ${research ? "answered" : "committed"}
        WHERE id = (SELECT max(id) FROM runs WHERE task = ${task} AND ${carrying("author")})
          AND closed_at IS NOT NULL`.pipe(Effect.asVoid);

    /** The runs of these tasks, oldest first, keyed by task id. A task with none has no entry. */
    const runsOf = (ids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const grouped = new Map<string, Array<Run>>();
        if (ids.length === 0) return grouped as ReadonlyMap<string, ReadonlyArray<Run>>;
        const rows =
          yield* sql`SELECT id, task, work, kind, rung, node, "commit", base, ending, rounds, outcome, started_at, closed_at, wall, turn_ended_at, session, notes
          FROM runs WHERE ${sql.in("task", ids)} ORDER BY id`.pipe(Effect.flatMap(rowsOf(RunRow)));
        for (const row of rows) pushTo(grouped, row.task, runOf(row));
        return grouped as ReadonlyMap<string, ReadonlyArray<Run>>;
      });

    const RECORD_COLUMNS = sql.literal(`id, project, task, work, rung, model, node, "commit",
      ending, outcome, rounds, notes, started_at, closed_at, actual_cost_usd, active_minutes, wall,
      CASE WHEN input_tokens IS NULL THEN NULL
        ELSE input_tokens + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0)
          + coalesce(output_tokens, 0) END AS tokens`);

    /** The history of these tasks' runs, oldest first. */
    const recordsOf = (ids: ReadonlyArray<string>) =>
      ids.length === 0
        ? Effect.succeed<ReadonlyArray<RunRecord>>([])
        : sql`SELECT ${RECORD_COLUMNS} FROM runs WHERE ${sql.in("task", ids)} ORDER BY id`.pipe(
            Effect.flatMap(rowsOf(RecordRow)),
            Effect.map((rows): ReadonlyArray<RunRecord> => rows.map(recordOf)),
          );

    /**
     * The runs that closed at or after `since`, oldest close first. Run times
     * are stored to the second, so a reader that polls passes the last close it
     * read and skips the ids it already has.
     */
    const closedSince = (since: Date) =>
      sql`SELECT ${RECORD_COLUMNS} FROM runs
        WHERE closed_at >= ${sqliteTime(since)} ORDER BY closed_at, id`.pipe(
        Effect.flatMap(rowsOf(RecordRow)),
        Effect.map((rows): ReadonlyArray<RunRecord> => rows.map(recordOf)),
      );

    /**
     * The latest start of the runs of `role`, keyed by the name they record: a
     * rung for an author, a reviewer for a review. The two are separate lists, so
     * one name may stand in both. A name with no run that recorded its start has
     * no entry.
     */
    const lastStarts = Effect.fnUntraced(function* (role: "author" | "review") {
      const rows = yield* sql`
        SELECT rung, max(started_at) AS started_at FROM runs
         WHERE rung IS NOT NULL AND started_at IS NOT NULL AND ${ofRole(role)}
         GROUP BY rung`.pipe(Effect.flatMap(rowsOf(StartRow)));
      const starts: ReadonlyMap<string, Date> = new Map(
        rows.flatMap((row) =>
          Option.match(parseStored(row.started_at), {
            onNone: () => [] as ReadonlyArray<readonly [string, Date]>,
            onSome: (started) => [[row.rung, started] as const],
          }),
        ),
      );
      return starts;
    });

    /**
     * Closes every open run of a task that has an ending for its role, keeping
     * the ending an agent wrote. The author run takes the branch tip as `commit`
     * when one is given. A role with no ending is left open.
     */
    const closeOpenRuns = (task: string, input: RoleEndingsInput) =>
      Effect.gen(function* () {
        const endings = yield* S.decodeEffect(RoleEndings)(input).pipe(Effect.orDie);
        const open = yield* sql`SELECT id, work FROM runs
          WHERE task = ${task} AND closed_at IS NULL ORDER BY id`.pipe(
          Effect.flatMap(rowsOf(OpenRow)),
        );
        for (const { id, work } of open) {
          const role = roleOf(work);
          if (role === "review") {
            yield* Option.match(endings.review, {
              onNone: () => Effect.void,
              onSome: (ending) => settle(id, ending, Option.none()),
            });
          } else if (role === "author") {
            yield* Option.match(endings.author, {
              onNone: () => Effect.void,
              onSome: (ending) => settle(id, ending, endings.commit, endings.range),
            });
          }
        }
      });

    /** Deletes the task's open run of this role: the agent never started, so the run never happened. */
    const deleteOpenRunOf = (task: string, role: Role) =>
      sql`DELETE FROM runs WHERE task = ${task} AND closed_at IS NULL
        AND ${ofRole(role)}`.pipe(Effect.asVoid);

    /** Charges a rung with failing the task, after the runs it has now. */
    const charge = (task: string, rung: string) =>
      sql`INSERT INTO charges (task, rung, run)
        VALUES (${task}, ${rung}, (SELECT max(id) FROM runs WHERE task = ${task}))`.pipe(
        Effect.asVoid,
      );

    /** Takes back every standing charge of one rung on the task. */
    const forgive = (task: string, rung: string) =>
      sql`UPDATE charges SET forgiven_at = datetime('now')
        WHERE task = ${task} AND rung = ${rung} AND forgiven_at IS NULL`.pipe(Effect.asVoid);

    /** The charges of these tasks, oldest first, keyed by task id. A task with none has no entry. */
    const chargesOf = (ids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const grouped = new Map<string, Array<Charge>>();
        if (ids.length === 0) return grouped as ReadonlyMap<string, ReadonlyArray<Charge>>;
        const rows = yield* sql`SELECT task, rung, run, forgiven_at FROM charges
          WHERE ${sql.in("task", ids)} ORDER BY id`.pipe(Effect.flatMap(rowsOf(ChargeRow)));
        for (const row of rows) {
          pushTo(grouped, row.task, {
            rung: row.rung,
            run: row.run,
            forgiven: Option.isSome(row.forgiven_at),
          });
        }
        return grouped as ReadonlyMap<string, ReadonlyArray<Charge>>;
      });

    /** Parks a task for the operator, saying why; a second park replaces the reason. */
    const park = (task: string, reason: string) =>
      sql`INSERT INTO parks (task, reason) VALUES (${task}, ${reason})
        ON CONFLICT (task) DO UPDATE SET reason = excluded.reason, at = excluded.at`.pipe(
        Effect.asVoid,
      );

    /** Takes a task out of the operator's column. */
    const unpark = (task: string) =>
      sql`DELETE FROM parks WHERE task = ${task}`.pipe(Effect.asVoid);

    /** Why each of these tasks is parked, keyed by task id. A task not parked has no entry. */
    const parksOf = (ids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (ids.length === 0) return new Map<string, string>() as ReadonlyMap<string, string>;
        const rows = yield* sql`SELECT task, reason FROM parks
          WHERE ${sql.in("task", ids)}`.pipe(Effect.flatMap(rowsOf(ParkRow)));
        return new Map(rows.map((row) => [row.task, row.reason])) as ReadonlyMap<string, string>;
      });

    /** Every parked task's id. */
    const parkedTasks = sql`SELECT task FROM parks`.pipe(
      Effect.flatMap(rowsOf(ParkedTaskRow)),
      Effect.map((rows) => rows.map((row) => row.task)),
    );

    /** Appends a fleet event; the store stamps its id and time. */
    const recordEvent = (event: NewFleetEvent) =>
      sql`INSERT INTO fleet_events (kind, task, project, text)
        VALUES (${event.kind}, ${event.task}, ${event.project}, ${event.text})`.pipe(Effect.asVoid);

    /** Decodes event rows; a time the store did not write is a defect. */
    const eventsOf = Effect.flatMap(rowsOf(FleetEventRow));
    const stamped = (
      rows: ReadonlyArray<typeof FleetEventRow.Type>,
    ): ReadonlyArray<FleetEventRecord> =>
      rows.map((row) => ({ ...row, at: Option.getOrThrow(parseStored(row.at)) }));

    /** The newest `limit` fleet events, oldest first. */
    const newestEvents = (limit: number) =>
      sql`SELECT * FROM (SELECT id, at, kind, task, project, text FROM fleet_events
          ORDER BY id DESC LIMIT ${limit}) ORDER BY id`.pipe(eventsOf, Effect.map(stamped));

    /** Every fleet event written after the one with id `id`, oldest first. */
    const eventsAfter = (id: number) =>
      sql`SELECT id, at, kind, task, project, text FROM fleet_events
          WHERE id > ${id} ORDER BY id`.pipe(eventsOf, Effect.map(stamped));

    /**
     * Writes a hand run and its defects as one transaction, so a run never
     * exists without the defects its review recorded. Answers the run's id.
     */
    const recordHandRun = (input: HandRunInput) =>
      Effect.gen(function* () {
        const run = yield* S.decodeEffect(HandRun)(input).pipe(Effect.orDie);
        const name = yield* nameOf(run.kind, run.model);
        const rows = yield* sql`INSERT INTO runs
          (project, task, slice, kind, pool, model, raw_model, work, outcome, started_at, closed_at,
           rounds, size, report_accurate, notes)
          VALUES (${run.project}, ${run.task}, ${run.slice}, ${run.kind}, ${run.pool},
                  ${name.model}, ${name.raw}, ${run.work}, ${run.outcome},
                  ${formatGo(run.startedAt)}, ${formatGo(run.closedAt)},
                  ${run.rounds}, ${run.size}, ${run.reportAccurate ? 1 : 0},
                  ${Option.getOrNull(run.notes)})
          RETURNING id`.pipe(Effect.flatMap(rowsOf(IdRow)));
        const created = yield* Effect.fromOption(Option.fromIterable(rows)).pipe(Effect.orDie);
        for (const defect of run.defects) {
          yield* sql`INSERT INTO defects (run_id, kind, detail)
            VALUES (${created.id}, ${defect.kind}, ${defect.detail})`;
        }
        if (Option.isSome(run.range)) yield* inStore(writeRange(created.id, run.range.value));
        return created.id;
      }).pipe(sql.withTransaction);

    /**
     * Records the commits a run wrote when its range is only now known: the
     * backfill of a run recorded before ranges were kept.
     */
    const recordCommits = (runId: number, input: CommitRangeInput) =>
      S.decodeEffect(CommitRange)(input).pipe(
        Effect.orDie,
        Effect.flatMap((range) => inStore(writeRange(runId, range))),
      );

    return {
      openRun,
      recordSubmission,
      recordHandRun,
      recordCommits,
      commitsOfRun: (runId: number) => inStore(commitsOfRun(runId)),
      runsOfCommit: (prefix: string, patchIds: ReadonlyArray<string>) =>
        inStore(runsOfCommit(prefix, patchIds)),
      unrecordedCommits: inStore(unrecordedCommits(AUTHOR_WORK)),
      recordCheck,
      recordLanding,
      recordVerdict,
      closeRun,
      deleteOpenRun,
      addRound,
      recordSession,
      recordWall,
      recordTurn,
      recordUsage,
      recordExit,
      nameExit,
      landAuthorRun,
      runsOf,
      recordsOf,
      closedSince,
      recordEvent,
      newestEvents,
      eventsAfter,
      lastStarts,
      closeOpenRuns,
      deleteOpenRunOf,
      charge,
      forgive,
      chargesOf,
      park,
      unpark,
      parksOf,
      parkedTasks,
    } as const;
  }),
}) {
  /**
   * The records over a `SqlClient` and `Tasks` the caller provides, so every
   * service shares one connection. `nameExit` moves the task's status through
   * `Tasks`.
   */
  static readonly layerSql = Layer.effect(this, this.make);

  /** Default records: `Runs` and `Tasks` over the process's shared connection. */
  static readonly layer = Runs.layerSql.pipe(
    Layer.provideMerge(Tasks.layerSql),
    Layer.provideMerge(store),
  );

  /** The records in one file, for tests and tools that work on a copy. */
  static readonly layerAt = (filename: string) =>
    Runs.layerSql.pipe(
      Layer.provideMerge(Tasks.layerSql),
      Layer.provideMerge(connectionAt(filename)),
    );
}
