/**
 * The production tab: what each kind of step turned out over a range, what
 * each model spent doing it, the runs that failed, and each block's rate and
 * queue. Schemas only, with no I/O, so a mod can read them; `production.ts`
 * builds the value from the closed runs and the reading.
 *
 * Tasks are the items, blocks the machines, and models spend tokens and money
 * as fuel. Every series has `BUCKETS` counts, oldest first, over the range.
 * Every measure a harness may leave out carries its coverage: how many runs
 * reported it, out of how many could, so a total read without it does not
 * read as the whole.
 */
import { Schema as S } from "effect";

/** The ranges the tab offers. `all` starts at the oldest closed run. */
export const RANGES = ["1h", "6h", "24h", "7d", "30d", "all"] as const;
export const Range = S.Literals(RANGES);
export type Range = typeof Range.Type;

/**
 * Whose runs are counted: everyone's, foreman's, or a person's. An agent run is
 * foreman's when it has a rung. A check runs no agent and has no rung, but only
 * foreman runs checks, so checks count under `all` and `foreman`.
 */
export const LAUNCHERS = ["all", "foreman", "hand"] as const;
export const Launcher = S.Literals(LAUNCHERS);
export type Launcher = typeof Launcher.Type;

/** How many points each series has. */
export const BUCKETS = 60;

/** The `Production` call's question. A null project counts every project. */
export const ProductionQuery = S.Struct({
  range: Range,
  launcher: Launcher,
  project: S.NullOr(S.String),
});
export type ProductionQuery = typeof ProductionQuery.Type;

/** How many runs reported a measure, out of how many could. */
export const Coverage = S.Struct({ covered: S.Int, of: S.Int });
export type Coverage = typeof Coverage.Type;

/** A measure's total over the range and its value in each bucket, oldest first. */
export const Measure = S.Struct({
  total: S.Finite,
  series: S.Array(S.Finite),
  coverage: Coverage,
});
export type Measure = typeof Measure.Type;

/**
 * The kinds of step output, in the order the tab lists them: branches an
 * author handed on (named an exit that is not a failure), reviews that named
 * an exit, checks that ran, and tasks landed.
 *
 * A landing records no run. A task landed when it is done and an author run
 * of it has the outcome `committed` or `answered`; it counts once, at the done
 * task's last activity, which is when it landed. The author run's close is
 * earlier by the whole review.
 */
export const STEP_ITEMS = ["authored", "reviewed", "checked", "landed"] as const;
export const StepItem = S.Literals(STEP_ITEMS);
export type StepItem = typeof StepItem.Type;

/** One part of a step's output: `approved` and `returned` of `reviewed`, `passed` and `failed` of `checked`. */
export const Part = S.Struct({ name: S.String, total: S.Int });

/**
 * Minutes from a run's start to its close, over the runs that recorded a
 * start: the p50, the p90, and the `total`, which is how long those runs held
 * a task (a check's total is the time spent waiting on it).
 */
export const RunTime = S.Struct({
  p50: S.Finite,
  p90: S.Finite,
  total: S.Finite,
  coverage: Coverage,
});
export type RunTime = typeof RunTime.Type;

/** One production row: a kind of step output. */
export const StepRow = S.Struct({
  item: StepItem,
  total: S.Int,
  /** `total` over the range's length in hours. */
  perHour: S.Finite,
  series: S.Array(S.Finite),
  /** Empty for a step whose output has no parts. */
  parts: S.Array(Part),
  /** Null for `landed`, which is no run of its own, and for a step with no timed run. */
  time: S.NullOr(RunTime),
});
export type StepRow = typeof StepRow.Type;

/** One consumption row: what runs of one model spent. A run with no model counts under null. */
export const ModelRow = S.Struct({
  model: S.NullOr(S.String),
  runs: S.Int,
  costUsd: Measure,
  tokens: Measure,
  /** Start to close, the runs that recorded a start. */
  minutes: Measure,
});
export type ModelRow = typeof ModelRow.Type;

/** One rung's agent runs that ended, and how many of them failed. */
export const RungWaste = S.Struct({ rung: S.String, ended: S.Int, failed: S.Int });

/**
 * Agent runs that ended `stopped`, `vanished` or `walled`: work a rung did not
 * finish. `released` and `canceled` are an operator's acts, so they are not waste.
 */
export const WasteRow = S.Struct({
  total: S.Int,
  perHour: S.Finite,
  series: S.Array(S.Finite),
  /** Per rung, most ended runs first. A run launched by hand has no rung and is left out. */
  byRung: S.Array(RungWaste),
});
export type WasteRow = typeof WasteRow.Type;

/**
 * One block of one project's drawing: the runs that closed at it over the
 * range (the run's `node`). Blocks are every project's, whatever the query's
 * project, so the floor can label every line. A block with no closed run in
 * the range is absent.
 *
 * The queue in front of a block is not here: the floor counts it from the
 * live tokens it already draws, so the label and the tokens under it agree.
 */
export const BlockStat = S.Struct({
  project: S.String,
  /** The block's id in the project's drawing; inside a composite, the inner block's. */
  node: S.String,
  passed: S.Int,
  perHour: S.Finite,
  /** Start to close of every run that closed at the block, failed ones too; null when none recorded a start. */
  time: S.NullOr(RunTime),
});
export type BlockStat = typeof BlockStat.Type;

/**
 * How fast one kind of event happened over the range: the `total`, the
 * average per hour, and the rate per hour in each bucket, oldest first.
 */
export const Rate = S.Struct({ total: S.Int, perHour: S.Finite, series: S.Array(S.Finite) });
export type Rate = typeof Rate.Type;

/**
 * The floor's production strip: tasks landed, author runs that closed however
 * they ended, and reviews that returned the work. A stage that starves the
 * next shows as the next one's falling line.
 */
export const Throughput = S.Struct({ landings: Rate, authorRuns: Rate, reviewReturns: Rate });
export type Throughput = typeof Throughput.Type;

export const ProductionView = S.Struct({
  query: ProductionQuery,
  /** The range's start and end, in milliseconds since the epoch, and each bucket's width. */
  from: S.Finite,
  to: S.Finite,
  bucketMs: S.Finite,
  /** The projects that have a closed run in the range, for the tab's project picker. */
  projects: S.Array(S.String),
  steps: S.Array(StepRow),
  models: S.Array(ModelRow),
  waste: WasteRow,
  blocks: S.Array(BlockStat),
  throughput: Throughput,
});
export type ProductionView = typeof ProductionView.Type;
