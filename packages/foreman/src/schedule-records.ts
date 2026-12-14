/**
 * The `schedule_firings` table of foreman's records: one row per attempt a
 * clock schedule made at a cron slot (`docs/design/tick.md`). It sits on the
 * task store's connection beside the runs, and the ledger is what `fire`
 * reads to decide a firing: written before the command runs, the outcome
 * recorded after it, the report's task set once the failure has landed on a
 * task — never remembered in process.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { RecordsError } from "./errors.ts";
import type { FiringRow } from "./schedule-firing.ts";

/** The shape `rowOf` reads, as one type both queries answer in. */
type FiringSqlRow = {
  id: number;
  project: string;
  schedule: string;
  slot_at: string;
  started_at: string;
  ended_at: string | null;
  pid: number;
  exit_code: number | null;
  signature: string | null;
  detail: string | null;
  output: string | null;
  task: string | null;
};

const rowOf = (row: FiringSqlRow): FiringRow => ({
  id: row.id,
  project: row.project,
  schedule: row.schedule,
  slot: row.slot_at,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  pid: row.pid,
  exitCode: row.exit_code,
  signature: row.signature,
  detail: row.detail,
  output: row.output,
  task: row.task,
});

/**
 * The schedule's newest firing attempts, newest slot first. The handful a
 * decision needs: the newest recorded one, and any unfinished ones.
 */
export const recentFirings = (project: string, schedule: string, limit = 5) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<FiringSqlRow>`SELECT * FROM schedule_firings
       WHERE project = ${project} AND schedule = ${schedule}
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
 * The outcome of one run of a schedule's command, as the ledger records it:
 * the exit code, and on a failure what the report needs — the signature's
 * key, the first failing case, the output tail. The task column is not
 * touched here; `reportFiling` sets it once the report has landed.
 */
export interface FiringOutcome {
  readonly exitCode: number;
  readonly signature?: string;
  readonly detail?: string;
  readonly output?: string;
}

/**
 * Records a claimed firing's outcome. This write is what covers the slot: a
 * store that refuses it leaves the row unconfirmed, and the next tick runs
 * the command once more.
 */
export const endFiring = (id: number, outcome: FiringOutcome) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE schedule_firings SET ended_at = ${new Date().toISOString()},
      exit_code = ${outcome.exitCode}, signature = ${outcome.signature ?? null},
      detail = ${outcome.detail ?? null}, output = ${outcome.output ?? null}
      WHERE id = ${id}`;
  });

/**
 * The firings whose failure report is still owed: the command failed and no
 * task carries the report. Oldest first, so a healed tracker works through
 * the backlog in the order the failures happened.
 */
export const unreportedFirings = (project: string, schedule: string, limit = 5) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<FiringSqlRow>`SELECT * FROM schedule_firings
       WHERE project = ${project} AND schedule = ${schedule}
       AND ended_at IS NOT NULL AND exit_code != 0 AND task IS NULL
       ORDER BY id ASC LIMIT ${limit}`;
    return rows.map(rowOf);
  });

/** Records the task a failed firing's report landed on. */
export const reportFiling = (id: number, task: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE schedule_firings SET task = ${task} WHERE id = ${id}`;
  });
