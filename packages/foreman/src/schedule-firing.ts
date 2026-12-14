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
 * An unfinished row names the process that claimed it — provenance, not a
 * decision. One serve holds the serve lock and the dispatcher's one fiber
 * runs ticks serially, so an unfinished row can only be a claim whose
 * outcome write the store refused, or a run whose process died before
 * recording one: never a run in flight somewhere else, because there is no
 * somewhere else. A boot can hand the dead process's pid number to another
 * process, and the ledger outlives the boot, so liveness of the pid
 * proves nothing; the next tick runs the command once more. That is
 * at-least-once by choice: a firing that ran but never proved it ran cannot
 * be told from one that never ran, and skipping either would let a firing
 * vanish without a trace, which a cadence the operator set must not do.
 *
 * A row with its outcome recorded covers its slot however the command ended.
 * A failed one whose task column is empty still owes its failure report: the
 * tracker refused the filing, or the task write was refused after it. The row
 * holds what the report needs — the signature's key, the first failing case,
 * the output tail — so the report is filed from the row on a later tick,
 * without running the command again.
 *
 * Pure module: the rows, the slot and the start are the caller's.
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
  /** The process that claimed the firing, for the record: never a decision. */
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
 * would cover, and the instant the schedule starts (its cadence's `from`). A
 * slot before the start is not the schedule's, so a new schedule waits for
 * its next slot. A recorded row at or after the slot means it fired already;
 * anything else is a slot to fire, a missed night included, once, for its
 * latest slot.
 *
 * An unfinished row never holds. One serve holds the serve lock and the
 * dispatcher's one fiber runs ticks serially, so no row anywhere can be
 * mid-run while a tick reads: an unfinished row can only be a claim whose
 * outcome write the store refused, or a run whose process died before
 * recording one. A boot can hand the dead process's pid number to any other
 * process, and the ledger outlives the boot, so the pid's liveness proves
 * nothing — a claim is proven done only by its recorded outcome.
 */
export const firingDue = (rows: ReadonlyArray<FiringRow>, slot: Date, from: Date): boolean =>
  slot.getTime() >= from.getTime() &&
  !rows.some((row) => row.endedAt !== null && Date.parse(row.slot) >= slot.getTime());
