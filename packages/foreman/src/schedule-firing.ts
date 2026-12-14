/**
 * What one clock schedule remembers about its firings, and when the next one
 * is due.
 *
 * The rows are the schedule's ledger in the task store (`schedule_firings`,
 * the shape the store migration makes): one row per firing attempt, written
 * before the command runs and finished after it. Reading the ledger, not
 * memory, decides a tick — a restart sees the same rows the last tick left,
 * so it neither fires the covered slot again nor skips the slot that passed
 * while the machine was off.
 *
 * An unfinished row names the process that holds it. A process that is still
 * running keeps the firing; a process that died mid-command leaves the firing
 * unconfirmed, and the next tick runs the command once more, the same rule a
 * machine that was off overnight follows: the run never proved itself done.
 * That is at-least-once: a command that finished but died before its row
 * could be finished can run a second time. Skipping it instead would let a
 * firing vanish without a trace, which a cadence the operator set must not
 * do.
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
  /** The failure signature, on a firing that failed. */
  readonly signature: string | null;
  /** The failure task the firing filed or logged on, when it failed. */
  readonly task: string | null;
}

/**
 * Whether the schedule must fire now, given its rows and the slot a firing
 * now would cover. A confirmed row at or after that slot means it fired
 * already; an unfinished row a live process holds means another process is on
 * it.
 */
export const firingDue = (
  rows: ReadonlyArray<FiringRow>,
  slot: string,
  isLive: (pid: number) => boolean,
): boolean =>
  !rows.some((row) => row.endedAt === null && isLive(row.pid)) &&
  !rows.some((row) => row.endedAt !== null && row.slot >= slot);
