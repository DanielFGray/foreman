import { afterAll, describe, expect, it, test } from "@effect/vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { connectionAt, Tasks, type RunRecord } from "tasks";
import { Paths } from "./paths.ts";
import { production, type DoneTask } from "./production.ts";
import { productionView } from "./production-command.ts";
import { BUCKETS, type ProductionQuery } from "./production-view.ts";
import { Records } from "./records.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { routeByProject, Tracker, TasksTracker } from "./tracker.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 10, 12);
const ago = (ms: number) => new Date(NOW - ms);

const run = (over: Partial<RunRecord> & { closed?: number; started?: number } = {}): RunRecord => {
  const { closed = HOUR / 2, started, ...rest } = over;
  return {
    id: 1,
    project: "p",
    task: "ts-1",
    work: "build",
    rung: Option.some("cheap"),
    model: Option.some("m1"),
    node: Option.none(),
    commit: Option.none(),
    ending: Option.some("done"),
    outcome: Option.none(),
    rounds: Option.none(),
    notes: Option.none(),
    startedAt: Option.fromNullishOr(started === undefined ? undefined : ago(started)),
    closedAt: Option.some(ago(closed)),
    costUsd: Option.none(),
    activeMinutes: Option.none(),
    tokens: Option.none(),
    ...rest,
  };
};

let nextId = 100;
const runs = (...list: ReadonlyArray<Partial<RunRecord> & { closed?: number; started?: number }>) =>
  list.map((over) => run({ id: nextId++, ...over }));

const query = (over: Partial<ProductionQuery> = {}): ProductionQuery => ({
  range: "1h",
  launcher: "all",
  project: null,
  ...over,
});

const step = (view: ReturnType<typeof production>, item: string) =>
  view.steps.find((row) => row.item === item)!;

describe("production ranges", () => {
  test("a range has BUCKETS equal buckets and rates over its hours", () => {
    const view = production(runs({}, {}), [], query({ range: "6h" }), NOW);
    expect(view.to - view.from).toBe(6 * HOUR);
    expect(view.bucketMs).toBe((6 * HOUR) / BUCKETS);
    const authored = step(view, "authored");
    expect(authored.series).toHaveLength(BUCKETS);
    expect(authored.perHour).toBeCloseTo(2 / 6);
  });

  test("a close at the range's start counts in the first bucket and at its end in the last; outside counts nowhere", () => {
    const view = production(
      runs({ closed: HOUR }, { closed: 0 }, { closed: HOUR + 1000 }),
      [],
      query(),
      NOW,
    );
    const series = step(view, "authored").series;
    expect(step(view, "authored").total).toBe(2);
    expect(series[0]).toBe(1);
    expect(series[BUCKETS - 1]).toBe(1);
  });

  test("all starts at the oldest closed run, or an hour back when it is none", () => {
    const view = production(runs({ closed: 10 * HOUR }, {}), [], query({ range: "all" }), NOW);
    expect(view.from).toBe(NOW - 10 * HOUR);
    expect(production([], [], query({ range: "all" }), NOW).from).toBe(NOW - HOUR);
  });
});

describe("production steps", () => {
  test("authored counts author runs that named an exit, not process endings or open runs", () => {
    const view = production(
      [
        ...runs(
          { work: "build" },
          { work: "correction" },
          { work: "research" },
          { work: "review" },
          { ending: Option.some("stopped") },
          { ending: Option.some("vanished") },
          { ending: Option.some("walled") },
          { ending: Option.some("released") },
          { ending: Option.some("canceled") },
          { ending: Option.none() },
        ),
        run({ id: 900, closedAt: Option.none() }),
      ],
      [],
      query(),
      NOW,
    );
    expect(step(view, "authored").total).toBe(3);
  });

  test("reviewed lists approved and returned first, then other exits, only those present", () => {
    const review = (ending: string) => ({ work: "review" as const, ending: Option.some(ending) });
    const view = production(
      runs(review("zeta"), review("returned"), review("approved"), review("approved"), {
        work: "review",
        ending: Option.some("stopped"),
      }),
      [],
      query(),
      NOW,
    );
    const reviewed = step(view, "reviewed");
    expect(reviewed.total).toBe(4);
    expect(reviewed.parts).toEqual([
      { name: "approved", total: 2 },
      { name: "returned", total: 1 },
      { name: "zeta", total: 1 },
    ]);
  });

  test("checked splits passed and failed", () => {
    const check = (ending: string) => ({
      work: "check" as const,
      rung: Option.none<string>(),
      ending: Option.some(ending),
    });
    const view = production(
      runs(check("passed"), check("passed"), check("failed")),
      [],
      query(),
      NOW,
    );
    expect(step(view, "checked").parts).toEqual([
      { name: "passed", total: 2 },
      { name: "failed", total: 1 },
    ]);
  });

  test("time is p50, p90 and total minutes over runs with a start, null with none", () => {
    const minutes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const view = production(
      [
        ...runs(...minutes.map((m) => ({ closed: 1000, started: 1000 + m * 60_000 }))),
        ...runs({ closed: 1000 }),
      ],
      [],
      query(),
      NOW,
    );
    expect(step(view, "authored").time).toEqual({
      p50: 5,
      p90: 9,
      total: 55,
      coverage: { covered: 10, of: 11 },
    });
    expect(step(production(runs({}), [], query(), NOW), "authored").time).toBeNull();
    expect(step(view, "landed").time).toBeNull();
  });
});

describe("production landed", () => {
  const done = (id: string, lastActive: number, project = "p"): DoneTask => ({
    id,
    project,
    lastActivityAt: ago(lastActive),
  });

  test("a done task counts once, at its last activity, with an author run closed before the range", () => {
    const view = production(
      runs(
        { task: "ts-1", closed: 5 * HOUR, outcome: Option.some("committed") },
        { task: "ts-1", closed: 5 * HOUR, outcome: Option.some("committed"), work: "correction" },
      ),
      [done("ts-1", HOUR / 2)],
      query(),
      NOW,
    );
    const landed = step(view, "landed");
    expect(landed.total).toBe(1);
    expect(landed.series[BUCKETS / 2 - 1]! + landed.series[BUCKETS / 2]!).toBe(1);
    expect(view.steps.map((row) => row.item)).toEqual([
      "authored",
      "reviewed",
      "checked",
      "landed",
    ]);
  });

  test("answered counts; a dropped run, a task not done in range or a task with no run does not", () => {
    const view = production(
      runs(
        { task: "a", closed: 3 * HOUR, outcome: Option.some("answered") },
        { task: "b", outcome: Option.some("dropped") },
        { task: "c", outcome: Option.some("committed") },
      ),
      [done("a", 10), done("b", 10), done("c", 5 * HOUR), done("d", 10)],
      query(),
      NOW,
    );
    expect(step(view, "landed").total).toBe(1);
  });

  test("the project filter applies to landed", () => {
    const base = runs({ task: "a", outcome: Option.some("committed") });
    const tasks = [done("a", 10, "p")];
    expect(step(production(base, tasks, query({ project: "q" }), NOW), "landed").total).toBe(0);
    expect(step(production(base, tasks, query({ project: "p" }), NOW), "landed").total).toBe(1);
  });
});

describe("production throughput", () => {
  test("counts every author run however it ended, only returned reviews, and landings, as rates per hour", () => {
    const view = production(
      runs(
        { task: "a", work: "build", ending: Option.some("done"), closed: 10 },
        { task: "a", work: "build", ending: Option.some("walled"), closed: 10 },
        { task: "a", work: "correction", ending: Option.some("stopped"), closed: 10 },
        // Open: no close, so no run of the range.
        { task: "a", work: "build", ending: Option.none(), closedAt: Option.none() },
        { task: "a", work: "review", ending: Option.some("returned"), closed: 10 },
        { task: "a", work: "review", ending: Option.some("approved"), closed: 10 },
        { task: "b", work: "build", outcome: Option.some("committed"), closed: 5 * HOUR },
      ),
      [{ id: "b", project: "p", lastActivityAt: ago(10) }],
      query({ range: "6h" }),
      NOW,
    );
    const { landings, authorRuns, reviewReturns } = view.throughput;
    expect([authorRuns.total, reviewReturns.total, landings.total]).toEqual([4, 1, 1]);
    expect(authorRuns.perHour).toBeCloseTo(4 / 6);
    // Each bucket is 6 minutes, so one run in it is 10 an hour.
    expect(reviewReturns.series[BUCKETS - 1]).toBeCloseTo(10);
    expect(reviewReturns.series.slice(0, -1).every((value) => value === 0)).toBe(true);
    expect(landings.series[BUCKETS - 1]).toBeCloseTo(10);
  });
});

describe("production launcher and project", () => {
  const mixed = () =>
    runs(
      { project: "p" },
      { project: "q", rung: Option.none() },
      { project: "p", work: "check", rung: Option.none(), ending: Option.some("passed") },
    );

  test("foreman is runs with a rung and checks, hand is runs without one and no checks", () => {
    const totals = (launcher: "all" | "foreman" | "hand") => {
      const view = production(mixed(), [], query({ launcher }), NOW);
      return [step(view, "authored").total, step(view, "checked").total];
    };
    expect(totals("all")).toEqual([2, 1]);
    expect(totals("foreman")).toEqual([1, 1]);
    expect(totals("hand")).toEqual([1, 0]);
  });

  test("projects lists the closed runs' projects with the launcher applied, sorted, whatever the project filter", () => {
    expect(production(mixed(), [], query({ project: "q" }), NOW).projects).toEqual(["p", "q"]);
    expect(production(mixed(), [], query({ launcher: "hand" }), NOW).projects).toEqual(["q"]);
  });
});

describe("production models and waste", () => {
  test("models group by model with coverage, sorted by cost then tokens, null model its own row", () => {
    const view = production(
      runs(
        { model: Option.some("a"), costUsd: Option.some(1), tokens: Option.some(10) },
        { model: Option.some("a") },
        { model: Option.some("b"), costUsd: Option.some(5) },
        { model: Option.none(), tokens: Option.some(50) },
        { model: Option.none(), work: "check", rung: Option.none() },
      ),
      [],
      query(),
      NOW,
    );
    expect(view.models.map((row) => row.model)).toEqual(["b", "a", null]);
    const a = view.models.find((row) => row.model === "a")!;
    expect(a.runs).toBe(2);
    expect(a.costUsd.total).toBe(1);
    expect(a.costUsd.coverage).toEqual({ covered: 1, of: 2 });
    expect(a.costUsd.series.reduce((x, y) => x + y, 0)).toBe(1);
    expect(a.tokens.coverage).toEqual({ covered: 1, of: 2 });
    expect(view.models.find((row) => row.model === null)!.runs).toBe(1);
  });

  test("waste counts stopped, vanished and walled, not released or canceled, and rates per rung", () => {
    const ended = (rung: string | null, ending: string | null) => ({
      rung: Option.fromNullishOr(rung),
      ending: Option.fromNullishOr(ending),
    });
    const view = production(
      runs(
        ended("cheap", "stopped"),
        ended("cheap", "walled"),
        ended("cheap", "done"),
        ended("strong", "vanished"),
        ended("strong", "released"),
        ended("strong", "canceled"),
        ended("strong", "done"),
        ended(null, "stopped"),
        ended("cheap", null),
        { work: "check", rung: Option.none(), ending: Option.some("failed") },
      ),
      [],
      query(),
      NOW,
    );
    expect(view.waste.total).toBe(4);
    expect(view.waste.byRung).toEqual([
      { rung: "strong", ended: 4, failed: 1 },
      { rung: "cheap", ended: 3, failed: 2 },
    ]);
  });
});

// A land block that a route goes on past writes a land run, closed, with no
// rung and no model. Foreman wrote it, as it writes a check run: it is no
// agent's work to bill to a model, to count against a rung, or to read as a
// hand launch.
describe("production land runs", () => {
  const landRun = {
    work: "land" as const,
    rung: Option.none(),
    model: Option.none(),
    node: Option.some("land"),
    ending: Option.some("landed"),
  };

  test("a land run is the pipeline's: launched by foreman, no model's and no rung's", () => {
    const all = runs({ model: Option.some("a") }, landRun);
    const view = (launcher: "all" | "foreman" | "hand") =>
      production(all, [], query({ launcher }), NOW);

    expect(view("all").models.map((row) => [row.model, row.runs])).toEqual([["a", 1]]);
    expect(view("all").waste.byRung).toEqual([{ rung: "cheap", ended: 1, failed: 0 }]);
    expect(view("foreman").blocks).toEqual([
      { project: "p", node: "land", passed: 1, perHour: 1, time: null },
    ]);
    expect(view("hand").blocks).toEqual([]);
    expect(view("hand").projects).toEqual([]);
  });
});

describe("production blocks", () => {
  test("blocks count per project and node, ignore the project filter, and honour range and launcher", () => {
    const view = production(
      runs(
        { project: "p", node: Option.some("author") },
        { project: "p", node: Option.some("author"), ending: Option.some("stopped") },
        { project: "q", node: Option.some("author"), rung: Option.none() },
        {
          project: "p",
          node: Option.some("test"),
          work: "check",
          rung: Option.none(),
          ending: Option.some("passed"),
        },
        {
          project: "p",
          node: Option.some("test"),
          work: "check",
          rung: Option.none(),
          ending: Option.some("failed"),
        },
        { project: "p", node: Option.some("old"), closed: 5 * HOUR },
        { project: "p" },
      ),
      [],
      query({ project: "q", launcher: "foreman" }),
      NOW,
    );
    expect(view.blocks).toEqual([
      { project: "p", node: "author", passed: 1, perHour: 1, time: null },
      { project: "p", node: "test", passed: 1, perHour: 1, time: null },
    ]);
  });

  test("a block's time is over every run that closed at it, failed ones too", () => {
    const minute = 60_000;
    const view = production(
      runs(
        { node: Option.some("test"), work: "check", closed: 1000, started: 1000 + 4 * minute },
        {
          node: Option.some("test"),
          work: "check",
          ending: Option.some("failed"),
          closed: 1000,
          started: 1000 + 10 * minute,
        },
        { node: Option.some("test"), work: "check", closed: 1000 },
      ),
      [],
      query(),
      NOW,
    );
    expect(view.blocks.map((block) => block.time)).toEqual([
      { p50: 4, p90: 10, total: 14, coverage: { covered: 2, of: 3 } },
    ]);
  });
});

describe("productionView", () => {
  const directory = mkdtempSync(join(tmpdir(), "foreman-production-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const store = Layer.mergeAll(connectionAt(join(directory, "tasks.db")), BunServices.layer);
  const platform = Layer.mergeAll(store, Paths.layer.pipe(Layer.provide(store)));
  const layer = Layer.mergeAll(
    Records.layer.pipe(Layer.provide(platform)),
    Layer.effect(
      Tracker,
      TasksTracker.pipe(
        Effect.map((tasks) =>
          routeByProject({ tasks, github: tasks, linear: tasks }, Effect.succeed(DEFAULT_POLICY)),
        ),
      ),
    ).pipe(Layer.provide(Tasks.layerSql.pipe(Layer.provide(platform)))),
    platform,
  );

  it.live("reads the closed runs and a done task's author run that closed before the range", () =>
    Effect.gen(function* () {
      const view = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const tracker = yield* Tracker;
        const task = yield* tracker.add({ project: "p", title: "t", description: "", labels: [] });
        yield* tracker.complete(task);
        yield* sql`INSERT INTO runs (project, task, slice, kind, pool, model, work, rung, started_at, closed_at, outcome, ending)
          VALUES ('p', ${task}, 's', 'pi', 'Pool', 'm1', 'build', 'cheap',
            datetime('now', '-3 hours', '-30 minutes'), datetime('now', '-3 hours'), 'committed', 'done'),
          ('p', 'ts-x', 's', 'pi', 'Pool', 'm1', 'build', 'cheap', NULL, datetime('now', '-40 days'), 'committed', 'done')`;
        yield* sql`INSERT INTO runs (project, task, slice, work, closed_at, ending)
          VALUES ('p', ${task}, 's', 'check', datetime('now', '-10 minutes'), 'passed')`;
        return yield* productionView(query({ range: "1h" }));
      }).pipe(Effect.provide(layer));
      expect(step(view, "landed").total).toBe(1);
      expect(step(view, "authored").total).toBe(0);
      expect(step(view, "checked").total).toBe(1);
    }),
  );
});
