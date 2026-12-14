/**
 * The `schedule_firings` table of foreman's records: one row per attempt a
 * clock schedule made at a cron slot (`docs/design/tick.md`). It sits on the
 * task store's connection beside the runs, and the ledger is what `fire`
 * reads to decide a firing: written before the command runs, finished after
 * it, never remembered in process.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { RecordsError } from "./errors.ts";
import type { FiringRow } from "./schedule-firing.ts";

const rowOf = (row: {
  id: number;
  project: string;
  schedule: string;
  slot_at: string;
  started_at: string;
  ended_at: string | null;
  pid: number;
  exit_code: number | null;
  signature: string | null;
  task: string | null;
}): FiringRow => ({
  id: row.id,
  project: row.project,
  schedule: row.schedule,
  slot: row.slot_at,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  pid: row.pid,
  exitCode: row.exit_code,
  signature: row.signature,
  task: row.task,
});

/**
 * The schedule's newest firing attempts, newest slot first. The handful a
 * decision needs: the newest confirmed one, and any unfinished ones.
 */
export const recentFirings = (project: string, schedule: string, limit = 5) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      id: number;
      project: string;
      schedule: string;
      slot_at: string;
      started_at: string;
      ended_at: string | null;
      pid: number;
      exit_code: number | null;
      signature: string | null;
      task: string | null;
    }>`SELECT * FROM schedule_firings WHERE project = ${project} AND schedule = ${schedule}
       ORDER BY slot_at DESC, id DESC LIMIT ${limit}`;
    return rows.map(rowOf);
  });

/** Claims a firing: the row that tells the next tick the slot is taken. */
export const startFiring = (claim: {
  readonly project: string;
  readonly schedule: string;
  readonly slot: string;
  readonly pid: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = new Date().toISOString();
    const rows = yield* sql<{ id: number }>`INSERT INTO schedule_firings
      (project, schedule, slot_at, started_at, pid)
      VALUES (${claim.project}, ${claim.schedule}, ${claim.slot}, ${startedAt}, ${claim.pid})
      RETURNING id`;
    const claimed = rows[0];
    if (claimed === undefined) {
      return yield* new RecordsError({
        command: "schedule firing",
        detail: "the claimed firing's row came back without an id",
      });
    }
    return claimed.id;
  });

/**
 * Records a claimed firing's outcome. A passing command sets none of the
 * failure's fields; a failed one carries its signature and the failure task
 * it filed or logged on.
 */
export const endFiring = (
  id: number,
  exitCode: number,
  signature: string | undefined,
  task: string | undefined,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE schedule_firings SET ended_at = ${new Date().toISOString()},
      exit_code = ${exitCode}, signature = ${signature ?? null}, task = ${task ?? null}
      WHERE id = ${id}`;
  });
