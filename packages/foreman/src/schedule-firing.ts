/**
 * What one clock schedule remembers about its firings, and when the next one
 * is due.
 *
 * The rows are the schedule's ledger in the task store (`schedule_firings`,
 * the shape the store migration makes): one row per firing attempt, written
 * before the command runs and finished after its outcome is known. Reading
 * the ledger, not memory, decides a tick — a restart sees the same rows the
 * last tick left, so it neither fires the covered slot again nor skips the
 * slot that passed while the machine was off.
 *
 * An unfinished row names the process that claimed it. The dispatcher's ticks
 * are serial within one process, so the only process that could be running a
 * claim is one other than the reader: a row a foreign live process holds is
 * that process's firing and is left to it, while a row of the reader's own
 * process — a claim whose outcome write failed, or whose run died before
 * recording one — is unconfirmed, exactly like a dead process's row, and the
 * next tick runs the command once more. That is at-least-once by choice: a
 * firing that ran but never proved it ran cannot be told from one that never
 * ran, and skipping either would let a firing vanish without a trace, which
 * a cadence the operator set must not do.
 *
 * A row with its outcome recorded covers its slot however the command ended.
 * A failed one whose task column is empty still owes its failure report: the
 * tracker refused the filing, or the task write was refused after it. The row
 * holds what the report needs — the signature's key, the first failing case,
 * the output tail — so the report is filed from the row on a later tick,
 * without running the command again.
 *
 * Pure module: the rows and the liveness check are the caller's.
 */
export interface FiringRow {
  readonly id: number;
  readonly project: string;
  readonly schedule: string;
  /** The cron slot the firing covers, as an instant. */
  readonly slot: string;
  readonly startedAt: string;
  /** Absent while the command runs, set when its outcome is recorded. */
  readonly endedAt: string | null;
  readonly pid: number;
  readonly exitCode: number | null;
  /** The failure signature's key, on a firing that failed. */
  readonly signature: string | null;
  /** The first failing case's name, when one was read from the output. */
  readonly detail: string | null;
  /** The run's captured output, as a report carries it: the tail. */
  readonly output: string | null;
  /** The failure task the firing filed or logged on, when it failed. */
  readonly task: string | null;
}

/**
 * Whether the schedule must fire now, given its rows, the slot a firing now
 * would cover, and the pid of the process deciding. A recorded row at or
 * after that slot means it fired already; an unfinished row a foreign live
 * process holds means that process is on it; anything else is a slot to fire,
 * a missed night included, once, for its latest slot.
 */
export const firingDue = (
  rows: ReadonlyArray<FiringRow>,
  slot: string,
  isLive: (pid: number) => boolean,
  self: number,
): boolean =>
  !rows.some((row) => row.endedAt === null && row.pid !== self && isLive(row.pid)) &&
  !rows.some((row) => row.endedAt !== null && row.slot >= slot);
