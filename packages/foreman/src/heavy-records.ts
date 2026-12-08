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
      peak_bytes, cwd, project, task, command, label)
      VALUES (${row.startedAt}, ${row.endedAt}, ${row.exitCode}, ${row.wallMinutes}, ${row.waitedMinutes},
      ${row.peakBytes}, ${row.cwd}, ${row.project}, ${row.task}, ${row.command}, ${row.label})`;
  });

/** The newest `limit` runs of every command, newest first. */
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
    }>`SELECT * FROM (
        SELECT *, row_number() OVER (PARTITION BY command ORDER BY ended_at DESC) AS n FROM heavy_runs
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
    }));
  });
