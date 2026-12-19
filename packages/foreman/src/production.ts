/**
 * The production tab's value: the closed runs and the done tasks folded into a
 * `ProductionView`. No I/O; `production-command.ts` reads what this takes.
 */
import { Option } from "effect";
import { AGENT_WORK, AUTHOR_WORK, durationOf, isExit, type RunRecord } from "tasks";
import {
  BUCKETS,
  type BlockStat,
  type Measure,
  type ModelRow,
  Part as PartSchema,
  type ProductionQuery,
  type ProductionView,
  type Range,
  type Rate,
  type RunTime,
  type StepRow,
  type WasteRow,
} from "./production-view.ts";
import { LANDED } from "./pipeline.ts";

export const HOUR_MS = 60 * 60 * 1000;

/** The length of each range but `all`, which starts at the oldest closed run. */
export const RANGE_MS: Record<Exclude<Range, "all">, number> = {
  "1h": HOUR_MS,
  "6h": 6 * HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
};

/** Endings that mean a rung did not finish its run. `released` and `canceled` are an operator's acts. */
const FAILED_ENDINGS: ReadonlyArray<string> = ["stopped", "vanished", "walled"];

type Part = typeof PartSchema.Type;

const isAuthorWork = (work: string) => (AUTHOR_WORK as ReadonlyArray<string>).includes(work);
/** An agent's run, as against the pipeline's own check and land runs, which foreman writes. */
const isAgentWork = (work: string) => (AGENT_WORK as ReadonlyArray<string>).includes(work);

/** A done task as the fold reads it. */
export interface DoneTask {
  readonly id: string;
  readonly project: string;
  /** For a done task, when it landed. */
  readonly lastActivityAt: Date;
}

/** A run that has closed, with its close in milliseconds. */
type Closed = RunRecord & { readonly at: number };

/**
 * `runs` holds every run the caller read: the closed runs of the range, and
 * the author runs of the done tasks, which may have closed before it. `done`
 * holds the done tasks. Runs outside the range count only toward `landed` and
 * toward where `all` starts.
 */
export const production = (
  runs: ReadonlyArray<RunRecord>,
  done: ReadonlyArray<DoneTask>,
  query: ProductionQuery,
  now: number,
): ProductionView => {
  const closed: ReadonlyArray<Closed> = runs.flatMap((run) =>
    Option.match(run.closedAt, {
      onNone: () => [],
      onSome: (at) => [{ ...run, at: at.getTime() }],
    }),
  );
  const to = now;
  // `all` spans at least an hour, so a store with one fresh run still has buckets of nonzero width.
  const from =
    query.range === "all"
      ? Math.min(now - HOUR_MS, ...closed.map((run) => run.at))
      : now - RANGE_MS[query.range];
  const bucketMs = (to - from) / BUCKETS;
  const hours = (to - from) / HOUR_MS;
  const inRange = (at: number) => at >= from && at <= to;
  const series = <T>(
    items: ReadonlyArray<T>,
    at: (item: T) => number,
    value: (item: T) => number = () => 1,
  ): ReadonlyArray<number> => {
    const counts = new Array<number>(BUCKETS).fill(0);
    for (const item of items) {
      // A close exactly at `to` belongs to the last bucket.
      const bucket = Math.min(BUCKETS - 1, Math.floor((at(item) - from) / bucketMs));
      counts[bucket]! += value(item);
    }
    return counts;
  };
  const perHour = (total: number) => total / hours;
  const rate = <T>(items: ReadonlyArray<T>, at: (item: T) => number): Rate => ({
    total: items.length,
    perHour: perHour(items.length),
    series: series(items, at).map((count) => (count * HOUR_MS) / bucketMs),
  });

  // The pipeline's own runs have no rung, and foreman launched every one.
  const launched = (run: RunRecord) =>
    query.launcher === "all" ||
    (isAgentWork(run.work)
      ? Option.isSome(run.rung) === (query.launcher === "foreman")
      : query.launcher === "foreman");
  const inProject = (project: string) => query.project === null || project === query.project;

  const ranged = closed.filter((run) => inRange(run.at) && launched(run));
  const scoped = ranged.filter((run) => inProject(run.project));
  const agents = scoped.filter((run) => isAgentWork(run.work));

  const stepRow = (
    item: "authored" | "reviewed" | "checked",
    rows: ReadonlyArray<Closed>,
    parts: ReadonlyArray<Part>,
  ): StepRow => ({
    item,
    total: rows.length,
    perHour: perHour(rows.length),
    series: series(rows, (run) => run.at),
    parts,
    time: timeOf(rows),
  });

  const authored = scoped.filter(
    (run) => isAuthorWork(run.work) && Option.exists(run.ending, isExit),
  );
  const reviewed = scoped.filter(
    (run) => run.work === "review" && Option.exists(run.ending, isExit),
  );
  const checked = scoped.filter((run) => run.work === "check");

  // A landing that ends its route records no run, and a land run marks only
  // where a route went on: a task landed when it is done and an author run
  // of it has the outcome committed or answered. That run closed before the
  // review and merge, so it may predate the range; the caller passes the
  // author runs of the done tasks whatever their close, and they are read
  // from `runs`, not from the range. The launcher filter applies to that run.
  const landedTasks = new Set(
    runs.flatMap((run) =>
      isAuthorWork(run.work) &&
      Option.exists(run.outcome, (outcome) => outcome === "committed" || outcome === "answered") &&
      launched(run)
        ? [run.task]
        : [],
    ),
  );
  const landed = done.filter(
    (task) =>
      inProject(task.project) && inRange(task.lastActivityAt.getTime()) && landedTasks.has(task.id),
  );

  const steps: ReadonlyArray<StepRow> = [
    stepRow("authored", authored, []),
    stepRow("reviewed", reviewed, endingParts(reviewed, ["approved", "returned"])),
    stepRow("checked", checked, [
      {
        name: "passed",
        total: checked.filter((run) => Option.contains(run.ending, "passed")).length,
      },
      {
        name: "failed",
        total: checked.filter((run) => Option.contains(run.ending, "failed")).length,
      },
    ]),
    {
      item: "landed",
      total: landed.length,
      perHour: perHour(landed.length),
      series: series(landed, (task) => task.lastActivityAt.getTime()),
      parts: [],
      time: null,
    },
  ];

  const wasted = agents.filter((run) =>
    Option.exists(run.ending, (ending) => FAILED_ENDINGS.includes(ending)),
  );
  const waste: WasteRow = {
    total: wasted.length,
    perHour: perHour(wasted.length),
    series: series(wasted, (run) => run.at),
    byRung: rungWaste(agents),
  };

  return {
    query,
    from,
    to,
    bucketMs,
    projects: [...new Set(ranged.map((run) => run.project))].sort(),
    steps,
    models: modelRows(agents, series),
    waste,
    // Blocks are every project's, so the project filter does not apply.
    blocks: blockStats(ranged, perHour),
    throughput: {
      landings: rate(landed, (task) => task.lastActivityAt.getTime()),
      authorRuns: rate(
        scoped.filter((run) => isAuthorWork(run.work)),
        (run) => run.at,
      ),
      reviewReturns: rate(
        reviewed.filter((run) => Option.contains(run.ending, "returned")),
        (run) => run.at,
      ),
    },
  };
};

/** The runs' ending names as parts: those in `first` in that order, then the rest by name. */
const endingParts = (
  rows: ReadonlyArray<Closed>,
  first: ReadonlyArray<string>,
): ReadonlyArray<Part> => {
  const totals = new Map<string, number>();
  for (const run of rows) {
    if (Option.isSome(run.ending))
      totals.set(run.ending.value, (totals.get(run.ending.value) ?? 0) + 1);
  }
  const rank = (name: string) => {
    const at = first.indexOf(name);
    return at === -1 ? first.length : at;
  };
  return [...totals]
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
};

const minutesOf = (run: RunRecord): Option.Option<number> =>
  Option.map(durationOf(run), (ms) => ms / 60000);

const timeOf = (rows: ReadonlyArray<RunRecord>): RunTime | null => {
  const minutes = rows.flatMap((run) => Option.toArray(minutesOf(run))).sort((a, b) => a - b);
  if (minutes.length === 0) return null;
  return {
    p50: nearestRank(minutes, 0.5),
    p90: nearestRank(minutes, 0.9),
    total: minutes.reduce((sum, value) => sum + value, 0),
    coverage: { covered: minutes.length, of: rows.length },
  };
};

const nearestRank = (sorted: ReadonlyArray<number>, at: number): number =>
  sorted[Math.ceil(sorted.length * at) - 1]!;

const modelRows = (
  agents: ReadonlyArray<Closed>,
  series: <T>(
    items: ReadonlyArray<T>,
    at: (item: T) => number,
    value?: (item: T) => number,
  ) => ReadonlyArray<number>,
): ReadonlyArray<ModelRow> => {
  const groups = new Map<string | null, Closed[]>();
  for (const run of agents) {
    const model = Option.getOrNull(run.model);
    groups.set(model, [...(groups.get(model) ?? []), run]);
  }
  const measure = (
    rows: ReadonlyArray<Closed>,
    read: (run: Closed) => Option.Option<number>,
  ): Measure => {
    const reported = rows.flatMap((run) =>
      Option.toArray(Option.map(read(run), (value) => ({ run, value }))),
    );
    return {
      total: reported.reduce((sum, { value }) => sum + value, 0),
      series: series(
        reported,
        ({ run }) => run.at,
        ({ value }) => value,
      ),
      coverage: { covered: reported.length, of: rows.length },
    };
  };
  return [...groups]
    .map(([model, rows]) => ({
      model,
      runs: rows.length,
      costUsd: measure(rows, (run) => run.costUsd),
      tokens: measure(rows, (run) => run.tokens),
      minutes: measure(rows, minutesOf),
    }))
    .sort(
      (a, b) =>
        b.costUsd.total - a.costUsd.total ||
        b.tokens.total - a.tokens.total ||
        (a.model ?? "").localeCompare(b.model ?? ""),
    );
};

const rungWaste = (agents: ReadonlyArray<Closed>): WasteRow["byRung"] => {
  const counts = new Map<string, { ended: number; failed: number }>();
  for (const run of agents) {
    if (Option.isNone(run.rung) || Option.isNone(run.ending)) continue;
    const count = counts.get(run.rung.value) ?? { ended: 0, failed: 0 };
    count.ended += 1;
    if (FAILED_ENDINGS.includes(run.ending.value)) count.failed += 1;
    counts.set(run.rung.value, count);
  }
  return [...counts]
    .map(([rung, count]) => ({ rung, ...count }))
    .sort((a, b) => b.ended - a.ended || a.rung.localeCompare(b.rung));
};

/**
 * Per block, the runs that closed at it and did not fail: a check that passed,
 * a land run, which names `landed`, or an agent run that named an exit. A run with no ending has no verdict, so
 * it counts as passed. The block's `time` covers every run that closed at it,
 * failed ones too: a failed check took as long to wait for as a passed one.
 */
const blockStats = (
  rows: ReadonlyArray<Closed>,
  perHour: (total: number) => number,
): ReadonlyArray<BlockStat> => {
  const blocks = new Map<
    string,
    { project: string; node: string; passed: number; runs: Closed[] }
  >();
  for (const run of rows) {
    if (Option.isNone(run.node)) continue;
    const key = JSON.stringify([run.project, run.node.value]);
    const block = blocks.get(key) ?? {
      project: run.project,
      node: run.node.value,
      passed: 0,
      runs: [],
    };
    block.runs.push(run);
    const passed =
      run.work === "check"
        ? Option.contains(run.ending, "passed")
        : run.work === "land"
          ? Option.contains(run.ending, LANDED)
          : Option.match(run.ending, { onNone: () => true, onSome: isExit });
    if (passed) block.passed += 1;
    blocks.set(key, block);
  }
  return [...blocks.values()]
    .map(({ runs, ...block }) => ({
      ...block,
      perHour: perHour(block.passed),
      time: timeOf(runs),
    }))
    .sort((a, b) => a.project.localeCompare(b.project) || a.node.localeCompare(b.node));
};
