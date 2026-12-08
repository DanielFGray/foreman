/**
 * The heavy queue as a front end draws it (`docs/heavy.md`). Schemas only, with
 * no I/O, so a page or a mod can read them; `heavy.ts` builds the values.
 */
import { Schema as S } from "effect";

/** A run that holds a slot now. `since` is an ISO instant, or the clock time a stopgap holder wrote. */
export const HeavyHolder = S.Struct({
  slot: S.Int,
  pid: S.Int,
  cwd: S.String,
  command: S.String,
  label: S.NullOr(S.String),
  since: S.String,
});
export type HeavyHolder = typeof HeavyHolder.Type;

/** A run in line for a slot, oldest first. */
export const HeavyWaiter = S.Struct({
  pid: S.Int,
  cwd: S.String,
  command: S.String,
  label: S.NullOr(S.String),
  since: S.String,
});
export type HeavyWaiter = typeof HeavyWaiter.Type;

/**
 * What the recorded runs of one command say: how long it takes and how much
 * memory it peaks at, which is what the operator reads before raising the
 * slot count. `maxPeakBytes` is null when no recorded run had a cgroup peak.
 */
export const HeavyCommand = S.Struct({
  command: S.String,
  project: S.NullOr(S.String),
  runs: S.Int,
  p50Minutes: S.Finite,
  maxPeakBytes: S.NullOr(S.Finite),
  lastExit: S.Int,
  lastAt: S.String,
});
export type HeavyCommand = typeof HeavyCommand.Type;

export const HeavyView = S.Struct({
  slots: S.Int,
  running: S.Array(HeavyHolder),
  waiting: S.Array(HeavyWaiter),
  commands: S.Array(HeavyCommand),
});
export type HeavyView = typeof HeavyView.Type;
