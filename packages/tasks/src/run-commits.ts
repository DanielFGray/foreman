/**
 * The commits an author run wrote: which model's run produced a commit, and
 * which commits a run left. A commit belongs to the first run that recorded it,
 * so a second run on one branch, whose range starts at the same fork point,
 * does not claim the work of the run before it.
 */
import { Effect, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { OUTCOMES, WORK } from "./run-values.ts";
import { parseStored } from "./time.ts";

const Work = S.Literals(WORK);
type Work = typeof Work.Type;
const Outcome = S.Literals(OUTCOMES);

/** One commit of a range, with the id that finds a rebased or squashed copy of it. */
export const RangeCommit = S.Struct({
  commit: S.String,
  /** `git patch-id --stable`; absent for a merge commit, which has no patch. */
  patchId: S.OptionFromOptional(S.String),
});

/**
 * What a run wrote: the commits from its fork point to its tip, oldest first.
 * A seeded record of a run whose range was never kept has commits and no fork
 * point.
 */
export const CommitRange = S.Struct({
  forkPoint: S.OptionFromOptional(S.String),
  commits: S.Array(RangeCommit),
});
export type CommitRange = typeof CommitRange.Type;
export type CommitRangeInput = typeof CommitRange.Encoded;

/** A commit a run recorded. */
export interface RunCommit {
  readonly commit: string;
  readonly patchId: Option.Option<string>;
}

/** The run that wrote a commit, with what the run was and how it ended. */
export const CommitRun = S.Struct({
  run: S.Int,
  project: S.String,
  task: S.String,
  work: Work,
  model: S.OptionFromNullOr(S.String),
  rung: S.OptionFromNullOr(S.String),
  ending: S.OptionFromNullOr(S.String),
  outcome: S.OptionFromNullOr(Outcome),
  closedAt: S.OptionFromNullOr(S.String),
  commit: S.String,
  /** How the commit was found: the hash a person gave, or a patch the run's commit shares. */
  matchedBy: S.Literals(["hash", "patch-id"]),
});
export type CommitRun = typeof CommitRun.Type;

/** A run whose author work has a commit and no row in `run_commits`, for the backfill. */
export interface UnrecordedCommit {
  readonly run: number;
  readonly project: string;
  readonly commit: string;
  /** When the run started; none for a run recorded before starts were kept. */
  readonly startedAt: Option.Option<Date>;
}

const CommitRow = S.Struct({ commit: S.String, patch_id: S.OptionFromNullOr(S.String) });

const ForkRow = S.Struct({
  project: S.String,
  task: S.String,
  work: Work,
  model: S.OptionFromNullOr(S.String),
  fork_point: S.OptionFromNullOr(S.String),
  started_at: S.OptionFromNullOr(S.String),
});

const MatchRow = S.Struct({
  run: S.Int,
  project: S.String,
  task: S.String,
  work: Work,
  model: S.OptionFromNullOr(S.String),
  rung: S.OptionFromNullOr(S.String),
  ending: S.OptionFromNullOr(S.String),
  outcome: S.OptionFromNullOr(Outcome),
  closed_at: S.OptionFromNullOr(S.String),
  commit: S.String,
});

const UnrecordedRow = S.Struct({
  run: S.Int,
  project: S.String,
  commit: S.String,
  started_at: S.OptionFromNullOr(S.String),
});

const decodeRows =
  <A, I>(schema: S.Codec<A, I>) =>
  (rows: ReadonlyArray<unknown>) =>
    S.decodeUnknownEffect(S.Array(schema))(rows).pipe(Effect.orDie);

/**
 * Writes the range onto the run: its fork point, and a row for each commit no
 * run has recorded yet. Writing the same range again changes nothing.
 */
export const writeRange = (runId: number, range: CommitRange) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (Option.isSome(range.forkPoint)) {
      yield* sql`UPDATE runs SET fork_point = ${range.forkPoint.value} WHERE id = ${runId}`;
    }
    for (const { commit, patchId } of range.commits) {
      yield* sql`INSERT INTO run_commits (run_id, project, "commit", patch_id)
        SELECT id, project, ${commit}, ${Option.getOrNull(patchId)} FROM runs WHERE id = ${runId}
        ON CONFLICT (project, "commit") DO NOTHING`;
    }
  });

/** What a run recorded of its work: where it forked and the commits it wrote, oldest first. */
export interface RunCommits {
  readonly project: string;
  readonly task: string;
  readonly work: Work;
  readonly model: Option.Option<string>;
  readonly forkPoint: Option.Option<string>;
  /** When the run started; none for a run recorded before starts were kept. */
  readonly startedAt: Option.Option<Date>;
  readonly commits: ReadonlyArray<RunCommit>;
}

/** The commits a run recorded; nothing when no such run exists. */
export const commitsOfRun = (runId: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runs =
      yield* sql`SELECT project, task, work, model, fork_point, started_at FROM runs WHERE id = ${runId}`.pipe(
        Effect.flatMap(decodeRows(ForkRow)),
      );
    const run = runs[0];
    if (run === undefined) return Option.none<RunCommits>();
    const rows = yield* sql`SELECT "commit", patch_id FROM run_commits
      WHERE run_id = ${runId} ORDER BY rowid`.pipe(Effect.flatMap(decodeRows(CommitRow)));
    return Option.some<RunCommits>({
      project: run.project,
      task: run.task,
      work: run.work,
      model: run.model,
      forkPoint: run.fork_point,
      startedAt: Option.flatMap(run.started_at, parseStored),
      commits: rows.map((row): RunCommit => ({ commit: row.commit, patchId: row.patch_id })),
    });
  });

/**
 * The runs that wrote a commit. A commit whose hash starts with `prefix` is
 * found by hash; when none is, a commit that has one of `patchIds` is found by
 * its patch, which a rebase or a squash leaves unchanged.
 */
export const runsOfCommit = (prefix: string, patchIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const columns = sql.literal(`r.id AS run, r.project, r.task, r.work, r.model, r.rung, r.ending,
      r.outcome, r.closed_at, c."commit"`);
    const byHash = yield* sql`SELECT ${columns} FROM run_commits c JOIN runs r ON r.id = c.run_id
      WHERE c."commit" LIKE ${`${prefix}%`} ORDER BY r.id`.pipe(
      Effect.flatMap(decodeRows(MatchRow)),
    );
    const found =
      byHash.length > 0 || patchIds.length === 0
        ? { rows: byHash, matchedBy: "hash" as const }
        : {
            rows: yield* sql`SELECT ${columns} FROM run_commits c JOIN runs r ON r.id = c.run_id
              WHERE ${sql.in("c.patch_id", patchIds)} ORDER BY r.id`.pipe(
              Effect.flatMap(decodeRows(MatchRow)),
            ),
            matchedBy: "patch-id" as const,
          };
    return found.rows.map(({ closed_at, ...row }): CommitRun => ({
      ...row,
      closedAt: closed_at,
      matchedBy: found.matchedBy,
    }));
  });

/**
 * Author runs that stored a commit and have no `run_commits` row: the runs the
 * backfill seeds. A review or check run stores the tip it read, which it did
 * not write, so it is left out.
 */
export const unrecordedCommits = (authorWork: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      yield* sql`SELECT r.id AS run, r.project, r."commit" AS "commit", r.started_at FROM runs r
      WHERE r."commit" IS NOT NULL AND ${sql.in("r.work", authorWork)}
        AND NOT EXISTS (SELECT 1 FROM run_commits c WHERE c.run_id = r.id)
      ORDER BY r.id`.pipe(Effect.flatMap(decodeRows(UnrecordedRow)));
    return rows.map((row): UnrecordedCommit => ({
      run: row.run,
      project: row.project,
      commit: row.commit,
      startedAt: Option.flatMap(row.started_at, parseStored),
    }));
  });
