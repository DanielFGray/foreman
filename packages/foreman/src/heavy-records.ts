/**
 * The `heavy_runs` table of foreman's records: one row per heavy command the
 * queue ran. It sits on the task store's connection beside the runs, and its
 * task column is optional, because a heavy command may run outside any task's
 * worktree.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { HeavyRunRow } from "./heavy.ts";

export const recordHeavyRun = (row: HeavyRunRow) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO heavy_runs (started_at, ended_at, exit_code, wall_minutes, waited_minutes,
      peak_bytes, cwd, project, task, command, label, tree, prefix, reused)
      VALUES (${row.startedAt}, ${row.endedAt}, ${row.exitCode}, ${row.wallMinutes}, ${row.waitedMinutes},
      ${row.peakBytes}, ${row.cwd}, ${row.project}, ${row.task}, ${row.command}, ${row.label},
      ${row.tree}, ${row.prefix}, ${row.reused ? 1 : 0})`;
  });

/**
 * The newest `limit` runs of every command, newest first. A reuse ran nothing,
 * so it is no run: the estimates read only the runs that happened.
 */
export const recentHeavyRuns = (perCommand = 20) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      started_at: string;
      ended_at: string;
      exit_code: number;
      wall_minutes: number;
      waited_minutes: number;
      peak_bytes: number | null;
      cwd: string;
      project: string | null;
      task: string | null;
      command: string;
      label: string | null;
      tree: string | null;
      prefix: string | null;
      reused: number;
    }>`SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY command ORDER BY ended_at DESC) AS n
        FROM heavy_runs WHERE reused = 0
      ) WHERE n <= ${perCommand} ORDER BY ended_at DESC`;
    return rows.map((row): HeavyRunRow => ({
      startedAt: row.started_at,
      endedAt: row.ended_at,
      exitCode: row.exit_code,
      wallMinutes: row.wall_minutes,
      waitedMinutes: row.waited_minutes,
      peakBytes: row.peak_bytes,
      cwd: row.cwd,
      project: row.project,
      task: row.task,
      command: row.command,
      label: row.label,
      tree: row.tree,
      prefix: row.prefix,
      reused: row.reused !== 0,
    }));
  });

/**
 * The last run of `commands` (spellings of one command) on `tree` in
 * `project`, run in `prefix` of its checkout, or undefined. Reuses are
 * skipped, so a reuse never stands in for the run it copied. A row with no
 * prefix never matches.
 */
export const lastRunOnTree = (
  project: string | null,
  commands: ReadonlyArray<string>,
  tree: string,
  prefix: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ ended_at: string; exit_code: number; cwd: string }>`
      SELECT ended_at, exit_code, cwd FROM heavy_runs
      WHERE tree = ${tree} AND prefix = ${prefix} AND reused = 0 AND ${sql.in("command", commands)}
        AND project IS ${project}
      ORDER BY ended_at DESC, id DESC LIMIT 1`;
    const last = rows[0];
    return last === undefined
      ? undefined
      : { endedAt: last.ended_at, exitCode: last.exit_code, cwd: last.cwd };
  });

/**
 * The folders of the heavy commands that ended at or after `since`, reuses
 * included: an agent that waited on a reused gate was waiting all the same.
 */
export const heavyEndedSince = (since: Date) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ cwd: string }>`
      SELECT DISTINCT cwd FROM heavy_runs WHERE ended_at >= ${since.toISOString()}`;
    return rows.map((row) => row.cwd);
  });
