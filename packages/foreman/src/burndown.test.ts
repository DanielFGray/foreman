import { afterAll, describe, expect, it, test } from "@effect/vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { connectionAt, Item, Tasks, type RunRecord } from "tasks";
import { burndown, burndownLines, burndownView, DAY_MS } from "./burndown.ts";
import { Paths } from "./paths.ts";
import { fakeGh, fakeIssues, githubIssue } from "./github-fixture.ts";
import { githubTracker, type IssueNode } from "./github-tracker.ts";
import { fakeLinear, linearIssue } from "./linear-fixture.ts";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { Records } from "./records.ts";
import { routeByProject, TasksTracker, Tracker } from "./tracker.ts";

const NOW = Date.UTC(2026, 11, 21, 12);
const ago = (ms: number) => new Date(NOW - ms);

const item = (
  over: Partial<Omit<Item, "createdAt" | "updatedAt" | "closedAt" | "lastActivityAt">> & {
    id: string;
    created?: number;
    active?: number;
  },
): Item => {
  const { created = 20 * DAY_MS, active = created, ...rest } = over;
  return new Item({
    project: "p",
    type: "task",
    title: over.id,
    description: "",
    definitionOfDone: Option.none(),
    status: "open",
    priority: 2,
    parent: Option.none(),
    labels: [],
    createdAt: ago(created),
    updatedAt: ago(active),
    closedAt:
      rest.status === "done" || rest.status === "canceled"
        ? Option.some(ago(active))
        : Option.none(),
    lastActivityAt: ago(active),
    ...rest,
  });
};

let nextRunId = 1;
const run = (task: string, over: Partial<Pick<RunRecord, "work" | "outcome">> = {}): RunRecord => ({
  id: nextRunId++,
  project: "p",
  task,
  work: "build",
  rung: Option.some("cheap"),
  model: Option.some("m1"),
  node: Option.none(),
  commit: Option.none(),
  ending: Option.some("done"),
  outcome: Option.some("committed"),
  rounds: Option.none(),
  notes: Option.none(),
  startedAt: Option.some(ago(2 * DAY_MS)),
  closedAt: Option.some(ago(2 * DAY_MS)),
  costUsd: Option.none(),
  activeMinutes: Option.none(),
  tokens: Option.none(),
  wall: Option.none(),
  ...over,
});

describe("burndown", () => {
  test("counts filed, closed and landed in the last day, and excludes epics", () => {
    const items = [
      item({ id: "ts-filed", created: DAY_MS / 2, status: "open" }),
      item({ id: "ts-old-open", created: 20 * DAY_MS, status: "open" }),
      item({ id: "ts-landed", created: 20 * DAY_MS, active: DAY_MS / 4, status: "done" }),
      item({ id: "ts-answered", created: 20 * DAY_MS, active: DAY_MS / 3, status: "done" }),
      item({ id: "ts-done-norun", created: 20 * DAY_MS, active: DAY_MS / 2, status: "done" }),
      item({ id: "ts-dropped", created: 20 * DAY_MS, active: DAY_MS / 2, status: "done" }),
      item({ id: "ts-canceled", created: 20 * DAY_MS, active: DAY_MS / 2, status: "canceled" }),
      item({ id: "ts-boundary", created: DAY_MS, status: "in_progress" }),
      item({ id: "ts-outside", created: DAY_MS + 1000, status: "blocked" }),
      item({ id: "ep-1", type: "epic", created: DAY_MS / 4, status: "open" }),
      item({ id: "ts-proposed", created: 20 * DAY_MS, status: "proposed" }),
      item({ id: "ts-draft", created: 20 * DAY_MS, status: "draft" }),
    ];
    const runs = [
      run("ts-landed", { outcome: Option.some("committed") }),
      run("ts-answered", { work: "research", outcome: Option.some("answered") }),
      run("ts-dropped", { outcome: Option.some("dropped") }),
      run("ts-canceled", { outcome: Option.some("committed") }),
      // Review run alone does not make a task landed.
      run("ts-done-norun", { work: "review", outcome: Option.some("committed") }),
    ];

    const result = burndown(items, runs, Option.none(), NOW);

    expect(result.lastDay).toEqual({
      filed: 2, // ts-filed, ts-boundary
      closed: 5, // ts-landed, ts-answered, ts-done-norun, ts-dropped, ts-canceled
      landed: 2, // ts-landed, ts-answered
    });
    expect(result.open).toBe(4); // ts-filed, ts-old-open, ts-boundary, ts-outside
  });

  test("computes days to empty from the 14-day landing and filing rates", () => {
    const landedItems = Array.from({ length: 14 }, (_, i) =>
      item({ id: `ts-l${i}`, created: 30 * DAY_MS, active: (i + 0.5) * DAY_MS, status: "done" }),
    );
    const filedItems = Array.from({ length: 7 }, (_, i) =>
      item({ id: `ts-f${i}`, created: (i + 0.5) * DAY_MS, status: "open" }),
    );
    const runs = landedItems.map((it) => run(it.id));

    const result = burndown([...landedItems, ...filedItems], runs, Option.none(), NOW);

    expect(result.open).toBe(7);
    expect(result.window.days).toBe(14);
    expect(result.window.landed).toBe(14);
    expect(result.window.filed).toBe(7);
    expect(result.window.landingRate).toBeCloseTo(1);
    expect(result.window.filingRate).toBeCloseTo(0.5);
    expect(result.window.netRate).toBeCloseTo(0.5);
    expect(result.daysToEmpty).toBeCloseTo(14);
    expect(burndownLines(result)).toEqual([
      "last day: filed 1, closed 1, landed 1",
      "open: 7",
      "14d rates: 1.00 landed/day, 0.50 filed/day (net +0.50/day)",
      "days to empty: 14.0",
    ]);
  });

  test("says never when filing outruns or equals landing, and 0 when open is 0", () => {
    const growing = burndown(
      [
        item({ id: "ts-f1", created: DAY_MS / 2, status: "open" }),
        item({ id: "ts-f2", created: DAY_MS / 2, status: "open" }),
        item({ id: "ts-l1", created: 30 * DAY_MS, active: DAY_MS / 2, status: "done" }),
      ],
      [run("ts-l1")],
      Option.none(),
      NOW,
    );
    expect(growing.daysToEmpty).toBeNull();
    expect(burndownLines(growing)[3]).toBe("days to empty: never");

    const flat = burndown(
      [item({ id: "ts-o1", created: 30 * DAY_MS, status: "open" })],
      [],
      Option.none(),
      NOW,
    );
    expect(flat.daysToEmpty).toBeNull();

    const empty = burndown(
      [item({ id: "ts-d1", created: 30 * DAY_MS, active: DAY_MS / 2, status: "done" })],
      [run("ts-d1")],
      Option.none(),
      NOW,
    );
    expect(empty.open).toBe(0);
    expect(empty.daysToEmpty).toBe(0);
  });

  test("scopes every count to the requested project", () => {
    const items = [
      item({ id: "ts-p", project: "p", created: DAY_MS / 2, status: "open" }),
      item({ id: "ts-q", project: "q", created: DAY_MS / 2, status: "open" }),
    ];
    const result = burndown(items, [], Option.some("p"), NOW);
    expect(result.project).toBe("p");
    expect(result.open).toBe(1);
    expect(result.lastDay.filed).toBe(1);
  });
});

describe("burndownView", () => {
  const directory = mkdtempSync(join(tmpdir(), "foreman-burndown-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  const platformAt = (database: string) => {
    const store = Layer.mergeAll(connectionAt(join(directory, database)), BunServices.layer);
    return Layer.mergeAll(store, Paths.layer.pipe(Layer.provide(store)));
  };
  const platform = platformAt("tasks.db");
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

  it.live("dates a closure by the move into it, whatever is written afterwards", () =>
    Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const tracker = yield* Tracker;
        const add = (title: string) =>
          tracker.add({ project: "closures", title, description: "", labels: [] });
        const landed = yield* add("landed long ago");
        const canceled = yield* add("canceled long ago");
        const unknown = yield* add("closed at no recorded time");
        const reopened = yield* add("reopened");
        for (const id of [landed, unknown, reopened]) yield* tracker.complete(id);
        yield* tracker.cancel(canceled);
        yield* tracker.reopen(reopened);
        yield* sql`UPDATE items SET closed_at = datetime('now', '-30 days') WHERE id IN (${landed}, ${canceled})`;
        yield* sql`UPDATE items SET closed_at = NULL WHERE id = ${unknown}`;
        yield* sql`INSERT INTO runs (project, task, slice, kind, pool, model, work, rung, started_at, closed_at, outcome, ending)
          VALUES ('closures', ${landed}, 's', 'pi', 'Pool', 'm1', 'build', 'cheap',
            datetime('now', '-30 days', '-30 minutes'), datetime('now', '-30 days'), 'committed', 'done')`;
        for (const id of [landed, canceled, unknown]) {
          yield* tracker.log(id, "a later note");
          yield* tracker.setPriority(id, 1);
        }
        return yield* burndownView(Option.some("closures"));
      }).pipe(Effect.provide(layer));

      expect(result.lastDay.closed).toBe(0);
      expect(result.lastDay.landed).toBe(0);
      expect(result.window.landed).toBe(0);
      expect(result.open).toBe(1);
      expect(result.daysToEmpty).toBeNull();
    }),
  );

  it.live("reads a done task whose author run closed before the 14-day window", () =>
    Effect.gen(function* () {
      const result = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const tracker = yield* Tracker;
        const landed = yield* tracker.add({
          project: "p",
          title: "landed",
          description: "",
          labels: [],
        });
        yield* tracker.complete(landed);
        yield* sql`INSERT INTO runs (project, task, slice, kind, pool, model, work, rung, started_at, closed_at, outcome, ending)
          VALUES ('p', ${landed}, 's', 'pi', 'Pool', 'm1', 'build', 'cheap',
            datetime('now', '-20 days', '-30 minutes'), datetime('now', '-20 days'), 'committed', 'done')`;
        const open = yield* tracker.add({
          project: "p",
          title: "open",
          description: "",
          labels: [],
        });
        expect(open).toBeTruthy();
        return yield* burndownView(Option.some("p"));
      }).pipe(Effect.provide(layer));

      expect(result.open).toBe(1);
      expect(result.lastDay.landed).toBe(1);
      expect(result.lastDay.closed).toBe(1);
      expect(result.lastDay.filed).toBe(2);
      expect(result.daysToEmpty).toBeNull();
    }),
  );

  const mixed = platformAt("mixed.db");
  /** A store of its own, with project `hub` on GitHub and `lin` on Linear. */
  const remote = (
    github: ReturnType<typeof fakeIssues>,
    linear: Pick<ReturnType<typeof fakeLinear>, "tracker">,
  ) =>
    Layer.mergeAll(
      Records.layer.pipe(Layer.provide(mixed)),
      Layer.effect(
        Tracker,
        Effect.gen(function* () {
          const adapters = {
            tasks: yield* TasksTracker,
            github: yield* githubTracker(() => Effect.succeed("o/r")).pipe(
              Effect.provide(github.layer),
            ),
            linear: yield* linear.tracker,
          };
          const policy = setProjectTracker(
            setProjectTracker(DEFAULT_POLICY, "hub", "github"),
            "lin",
            "linear",
          );
          return routeByProject(adapters, Effect.succeed(policy));
        }),
      ).pipe(Layer.provide(Tasks.layerSql.pipe(Layer.provide(mixed)))),
      mixed,
    );
  const iso = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

  it.live("counts work closed on GitHub and Linear in the window, every page of it", () => {
    const issue = (
      number: number,
      created: number,
      closed?: number,
      over: Partial<IssueNode> = {},
    ) =>
      githubIssue(number, {
        createdAt: iso(created),
        updatedAt: iso(closed ?? created),
        ...(closed === undefined
          ? {}
          : { state: "CLOSED", stateReason: "COMPLETED", closedAt: iso(closed) }),
        ...over,
      });
    const github = fakeIssues(
      [
        issue(1, 20),
        issue(2, 20),
        issue(3, 0.5),
        issue(4, 0.5, 0.2), // filed and landed in the last day
        issue(5, 30, 5), // landed
        issue(6, 30, 3, { stateReason: "NOT_PLANNED" }),
        issue(7, 40, 30, { updatedAt: iso(0.1) }), // closed long ago, edited today
      ],
      2,
    );
    const linear = fakeLinear({
      issues: Array.from({ length: 101 }, (_, index) =>
        linearIssue(index + 1, { createdAt: iso(20) }),
      ),
      closed: [
        ...Array.from({ length: 101 }, (_, index) =>
          linearIssue(index + 201, {
            createdAt: iso(30),
            state: { type: "completed" },
            completedAt: iso(2),
          }),
        ),
        linearIssue(401, {
          createdAt: iso(0.5),
          state: { type: "canceled" },
          canceledAt: iso(0.1),
        }),
        linearIssue(402, {
          createdAt: iso(40),
          state: { type: "completed" },
          completedAt: iso(30),
        }),
      ],
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient;
      for (const [project, task] of [
        ["hub", "hub#4"],
        ["hub", "hub#5"],
        ["hub", "hub#7"],
        ["lin", "lin#ENG-201"],
        ["lin", "lin#ENG-301"], // on the second page of closed issues
      ])
        yield* sql`INSERT INTO runs (project, task, slice, kind, pool, model, work, rung, started_at, closed_at, outcome, ending)
          VALUES (${project}, ${task}, 's', 'pi', 'Pool', 'm1', 'build', 'cheap',
            datetime('now', '-6 days', '-30 minutes'), datetime('now', '-6 days'), 'committed', 'done')`;

      const hub = yield* burndownView(Option.some("hub"));
      expect(hub.lastDay).toEqual({ filed: 2, closed: 1, landed: 1 });
      expect(hub.open).toBe(3);
      expect([hub.window.filed, hub.window.landed]).toEqual([2, 2]);

      const lin = yield* burndownView(Option.some("lin"));
      expect(lin.lastDay).toEqual({ filed: 1, closed: 1, landed: 0 });
      expect(lin.open).toBe(101);
      expect([lin.window.filed, lin.window.landed]).toEqual([1, 2]);

      const tracker = yield* Tracker;
      yield* tracker.add({ project: "local", title: "open", description: "", labels: [] });
      const every = yield* burndownView(Option.none());
      expect(every.lastDay).toEqual({ filed: 4, closed: 2, landed: 1 });
      expect(every.open).toBe(105);
      expect([every.window.filed, every.window.landed]).toEqual([4, 4]);

      // The reading the dispatcher works from stays the open issues.
      for (const [project, open] of [
        ["hub", 3],
        ["lin", 101],
      ] as const) {
        const listed = yield* tracker.list({ project });
        expect(listed.map((each) => each.status)).toEqual(Array(open).fill("open"));
      }
    }).pipe(Effect.provide(remote(github, linear)));
  });

  it.live("fails rather than leave out a project whose tracker does not answer", () =>
    Effect.gen(function* () {
      const github = fakeGh(() => ({ exitCode: 1, stdout: "", stderr: "no route to host" }));
      const error = yield* Effect.flip(burndownView(Option.none())).pipe(
        Effect.provide(remote(github, fakeLinear())),
      );
      expect(String(error)).toContain("no route to host");
      expect(String(error)).toContain("hub");
    }),
  );
});
