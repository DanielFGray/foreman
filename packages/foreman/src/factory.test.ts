import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Option, Schema as S } from "effect";
import type { Item } from "tasks";
import { blockedTasks, factoryOf, hudOf, sameFactory, type BlockedTask } from "./factory.ts";
import { DEFAULT_POLICY, Policy, setProjectTracker } from "./policy.ts";
import { type Adapter, routeByProject, Tracker, type TrackedDependency } from "./tracker.ts";
import {
  PUBLISHED_VERSION,
  type Published,
  type PublishedPlacement,
  type PublishedRow,
} from "./published-schema.ts";

describe("sameFactory", () => {
  test("ignores observedAt and nothing else", () => {
    const later = { ...reading({ projects: ["app"] }), observedAt: "2026-12-08T10:00:00.000Z" };
    const a = factoryOf(reading({ projects: ["app"] }), []);
    expect(sameFactory(a, factoryOf(later, []))).toBe(true);
    expect(sameFactory(a, factoryOf({ ...later, policyError: "bad" }, []))).toBe(false);
    expect(sameFactory(a, factoryOf(reading({ projects: ["app", "web"] }), []))).toBe(false);
  });
});

describe("factoryOf", () => {
  test("puts a blocked task in the blocked lane, a placed one in its column, a landed one in landed", () => {
    const factory = factoryOf(
      reading({
        placements: [placement("ts-run", "app", { column: "authoring", state: "running" })],
        landed: [{ key: "ts-old", label: "old", project: "app", parent: null, landedAt: NOW }],
      }),
      [blocked("ts-wait", "app", [blocker("ts-run", "app")])],
    );
    const tokens = boxOf(factory, "app").tokens.map(({ key, lane, state, node }) => ({
      key,
      lane,
      state,
      node,
    }));
    expect(tokens).toEqual([
      { key: "ts-wait", lane: "blocked", state: "blocked", node: null },
      { key: "ts-run", lane: "authoring", state: "running", node: "author" },
      { key: "ts-old", lane: "landed", state: "landed", node: null },
    ]);
    // Placed as running with no terminal: claimed outside the fleet, so no slot.
    expect(factory.running).toBe(0);
  });

  test("a placed token carries its changes summary, and a task with none carries null", () => {
    const summary = { files: 2, added: 5, removed: 1, uncommitted: 1 };
    const factory = factoryOf(
      reading({ placements: [placement("ts-a", "app", {}), placement("ts-b", "app", {})] }),
      [],
      undefined,
      new Map([["ts-a", summary]]),
    );
    expect(boxOf(factory, "app").tokens.map((token) => token.changes)).toEqual([summary, null]);
  });

  test("a box lists the agent blocks of its project that are out of quota", () => {
    const factory = factoryOf(
      reading({
        projects: ["app", "lib"],
        starved: [
          {
            project: "app",
            node: "author",
            role: "author",
            accounts: ["acct-a", "acct-b"],
            freeAt: "2026-12-19T01:00:00.000Z",
          },
        ],
      }),
      [],
    );
    expect(boxOf(factory, "app").stalls.author).toEqual({
      _tag: "no-power",
      accounts: ["acct-a", "acct-b"],
      freeAt: "2026-12-19T01:00:00.000Z",
    });
    expect(boxOf(factory, "lib").stalls.author).toEqual({ _tag: "no-input" });
  });

  test("the author stage says why it stands still, in order: no power, working, no input", () => {
    const author = (readingOf: Parameters<typeof reading>[0], blocked: BlockedTask[] = []) =>
      boxOf(factoryOf(reading(readingOf), blocked), "app").stalls.author;
    const starvedAuthor = {
      project: "app",
      node: "author",
      role: "author" as const,
      accounts: ["acct-a"],
      freeAt: null,
    };
    // A starved author block stops the stage whether or not a task waits at it.
    expect(
      author({
        placements: [placement("ts-q", "app", { column: "queue", state: "waiting" })],
        starved: [starvedAuthor],
      }),
    ).toEqual({ _tag: "no-power", accounts: ["acct-a"], freeAt: null });
    // A starved review block says nothing about the author stage.
    expect(author({ starved: [{ ...starvedAuthor, node: "review", role: "review" }] })).toEqual({
      _tag: "no-input",
    });
    expect(
      author({ placements: [placement("ts-r", "app", { column: "authoring", state: "running" })] }),
    ).toEqual({ _tag: "working" });
    expect(
      author({ placements: [placement("ts-q", "app", { column: "queue", state: "waiting" })] }),
    ).toEqual({ _tag: "working" });
    // A review task does not feed the author stage.
    expect(
      author({ placements: [placement("ts-v", "app", { column: "review", state: "running" })] }),
    ).toEqual({ _tag: "no-input" });
  });

  test("the queue is output-full while the author stage has no power; the review stage follows its own block", () => {
    const stalls = (readingOf: Parameters<typeof reading>[0]) =>
      boxOf(factoryOf(reading(readingOf), []), "app").stalls;
    const starvedOf = (role: "author" | "review") => ({
      project: "app",
      node: role,
      role,
      accounts: ["acct-a"],
      freeAt: null,
    });
    const queued = placement("ts-q", "app", { column: "queue", state: "waiting" });
    const reviewing = placement("ts-v", "app", { column: "review", state: "running" });
    expect(stalls({}).queue).toEqual({ _tag: "no-input" });
    expect(stalls({ placements: [queued] }).queue).toEqual({ _tag: "working" });
    expect(stalls({ placements: [queued], starved: [starvedOf("author")] }).queue).toEqual({
      _tag: "output-full",
      waitsOn: "author",
    });
    expect(stalls({}).review).toEqual({ _tag: "no-input" });
    expect(stalls({ placements: [reviewing] }).review).toEqual({ _tag: "working" });
    expect(stalls({ starved: [starvedOf("review")] }).review).toEqual({
      _tag: "no-power",
      accounts: ["acct-a"],
      freeAt: null,
    });
  });

  test("a blocked task the reading also places stands where it is placed", () => {
    const factory = factoryOf(reading({ placements: [placement("ts-a", "app")] }), [
      blocked("ts-a", "app", [blocker("ts-b", "app")]),
    ]);
    expect(boxOf(factory, "app").tokens.map((token) => token.lane)).toEqual(["queue"]);
  });

  test("links projects by how many tasks wait, and sets the waiting box right of its holder", () => {
    const factory = factoryOf(reading({ projects: ["app", "lib"] }), [
      blocked("ts-1", "app", [blocker("ts-x", "lib"), blocker("ts-y", "lib")]),
      blocked("ts-2", "app", [blocker("ts-x", "lib")]),
      blocked("ts-3", "app", [blocker("ts-4", "app")]),
    ]);
    expect(factory.links).toEqual([{ from: "app", to: "lib", count: 2 }]);
    expect(boxOf(factory, "lib").column).toBe(0);
    expect(boxOf(factory, "app").column).toBe(1);
  });

  test("draws no box for an unregistered project a shown task waits for", () => {
    const factory = factoryOf(reading({ projects: ["app"] }), [
      blocked("ts-1", "app", [blocker("ts-x", "far")]),
    ]);
    expect(factory.boxes.map((box) => box.project)).toEqual(["app"]);
    expect(factory.links).toEqual([]);
    // The blocked card still says what it waits for.
    expect(boxOf(factory, "app").tokens[0]?.waitsFor.map((held) => held.key)).toEqual(["ts-x"]);
  });

  test("gives each box its registered checkout", () => {
    const factory = factoryOf(reading({ projects: ["app"] }), []);
    expect(boxOf(factory, "app").directory).toBe("/work/app");
  });

  test("alerts on attention rows with their actions, stopped pipelines and unreachable trackers", () => {
    const factory = factoryOf(
      reading({
        projects: ["app"],
        unreachable: { app: "gh timed out" },
        stopped: [{ project: "app", problems: ["no author block"] }],
        rows: [row("ts-a", "attention", ["intervene"])],
      }),
      [],
    );
    expect(factory.alerts.map(({ key, text, actions }) => ({ key, text, actions }))).toEqual([
      { key: null, text: "app: its pipeline cannot run", actions: [] },
      { key: null, text: "app: its tracker does not answer", actions: [] },
      { key: "ts-a", text: "ts-a needs you", actions: ["intervene"] },
    ]);
    expect(factory.alerts.map((found) => found.scope)).toEqual(["line", "line", "floor"]);
    expect(boxOf(factory, "app").stopped).toEqual(["no author block"]);
    expect(boxOf(factory, "app").unreachable).toBe("gh timed out");
  });

  test("an alert's scope says where the floor shows it: a token, a line or the floor", () => {
    const held = { ...row("app", "attention", []), label: "held" };
    const factory = factoryOf(
      reading({
        projects: ["app"],
        placements: [placement("ts-a", "app")],
        policyError: "bad file",
        rows: [row("ts-a", "attention", ["intervene"]), row("ts-gone", "attention", []), held],
      }),
      [],
    );
    expect(factory.alerts.map(({ key, scope }) => ({ key, scope }))).toEqual([
      { key: null, scope: "floor" },
      { key: "ts-a", scope: "task" },
      { key: "ts-gone", scope: "floor" },
      { key: "app", scope: "line" },
    ]);
  });

  test("gives each token the actions of the rows that name it", () => {
    const factory = factoryOf(
      reading({
        placements: [placement("ts-a", "app")],
        rows: [row("ts-a", "attention", ["intervene"]), row("ts-a", "working", ["kill"])],
      }),
      [],
    );
    expect(boxOf(factory, "app").tokens[0]?.actions).toEqual(["intervene", "kill"]);
  });

  test("a placed token carries the start of its open run", () => {
    const factory = factoryOf(
      reading({
        placements: [{ ...placement("ts-run", "app", { state: "running" }), startedAt: NOW }],
      }),
      [],
    );
    expect(boxOf(factory, "app").tokens[0]?.startedAt).toBe(NOW);
  });

  test("a placed token names its agent's terminal; a blocked or landed one names none", () => {
    const factory = factoryOf(
      reading({
        placements: [{ ...placement("ts-run", "app", { state: "running" }), terminal: "t7" }],
        landed: [{ key: "ts-old", label: "old", project: "app", parent: null, landedAt: NOW }],
      }),
      [blocked("ts-wait", "app", [blocker("ts-run", "app")])],
    );
    expect(boxOf(factory, "app").tokens.map(({ key, terminal }) => ({ key, terminal }))).toEqual([
      { key: "ts-wait", terminal: null },
      { key: "ts-run", terminal: "t7" },
      { key: "ts-old", terminal: null },
    ]);
    expect(factory.running).toBe(1);
  });
});

describe("hudOf", () => {
  test("counts running agents and alerts as the factory does, and names only the shown tasks' terminals", () => {
    const shown = reading({
      projects: ["app"],
      unreachable: { app: "gh timed out" },
      rows: [row("ts-a", "attention", ["intervene"])],
      placements: [
        { ...placement("ts-run", "app", { state: "running" }), terminal: "t7" },
        { ...placement("ts-ended", "app", { state: "ended" }), terminal: "t8" },
        { ...placement("ts-away", "elsewhere", { state: "running" }), terminal: "t9" },
        placement("ts-queued", "app"),
      ],
    });
    const factory = factoryOf(shown, []);
    const hud = hudOf(shown);
    expect(hud).toMatchObject({
      dispatcher: { state: "running" },
      running: factory.running,
      slots: factory.slots,
      alerts: factory.alerts.length,
    });
    expect(hud.taskTerminals).toEqual(
      factory.boxes.flatMap((box) => box.tokens.flatMap((token) => token.terminal ?? [])),
    );
    expect(hud.taskTerminals).toEqual(["t7", "t8"]);
  });
});

const NOW = "2026-12-08T00:00:00.000Z";

const boxOf = (factory: ReturnType<typeof factoryOf>, project: string) => {
  const box = factory.boxes.find((found) => found.project === project);
  if (box === undefined) throw new Error(`no box for ${project}`);
  return box;
};

const reading = (input: {
  readonly projects?: ReadonlyArray<string>;
  readonly unreachable?: Record<string, string>;
  readonly placements?: ReadonlyArray<PublishedPlacement>;
  readonly landed?: Published["landed"];
  readonly stopped?: Published["stopped"];
  readonly rows?: ReadonlyArray<PublishedRow>;
  readonly starved?: Published["starved"];
  readonly policyError?: string;
}): Published => ({
  version: PUBLISHED_VERSION,
  dispatcher: { state: "running" },
  policy: S.decodeSync(Policy)({}),
  policyError: input.policyError ?? null,
  observedAt: NOW,
  availableMemory: null,
  power: null,
  projects: (input.projects ?? ["app"]).map((name) => ({
    name,
    directory: `/work/${name}`,
    tracker: "tasks",
    repo: null,
    unreachable: input.unreachable?.[name] ?? null,
  })),
  accounts: [],
  starved: input.starved ?? [],
  rows: input.rows ?? [],
  placements: input.placements ?? [],
  stopped: input.stopped ?? [],
  landed: input.landed ?? [],
  epics: [],
});

const placement = (
  key: string,
  project: string,
  at: Partial<Pick<PublishedPlacement, "column" | "state">> = {},
): PublishedPlacement => ({
  key,
  label: key,
  project,
  parent: null,
  node: "author",
  stands: "author",
  via: null,
  state: at.state ?? "waiting",
  gates: [],
  column: at.column ?? "queue",
  url: null,
  pr: null,
  terminal: null,
  startedAt: null,
  runs: [],
});

const row = (
  key: string,
  view: PublishedRow["view"],
  actions: ReadonlyArray<string>,
): PublishedRow => ({
  view,
  key,
  label: `${key} needs you`,
  detail: null,
  project: "app",
  parent: null,
  epic: false,
  actions: [...actions],
  queued: null,
  url: null,
  pr: null,
});

const blocked = (key: string, project: string, waitsFor: BlockedTask["waitsFor"]): BlockedTask => ({
  key,
  label: key,
  project,
  parent: null,
  waitsFor,
});

const blocker = (key: string, project: string) => ({ key, label: key, project, status: "open" });

describe("factoryOf heavy", () => {
  test("carries the heavy queue, with the policy's slot count", () => {
    const factory = factoryOf(reading({}), [], { running: [], waiting: [], commands: [] });
    expect(factory.heavy).toEqual({ slots: 1, running: [], waiting: [], commands: [] });
  });
});

describe("blockedTasks with a blocker outside its tracker", () => {
  const taskItem = (id: string, project: string) =>
    ({
      id,
      project,
      status: "open",
      type: "task",
      title: id,
      parent: Option.none(),
    }) as unknown as Item;

  /** A tracker that answers only the calls `blockedTasks` makes; any other call dies. */
  const adapter = (methods: Partial<Adapter>): Adapter =>
    ({
      refresh: () => Effect.void,
      lookup: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
      dependencies: () => Effect.die("unused"),
      ...methods,
    }) as unknown as Adapter;

  const run = (
    policy: Policy,
    project: string,
    edges: ReadonlyArray<TrackedDependency>,
    open: ReadonlyArray<Item>,
  ) => {
    const lookups: Array<string> = [];
    const tasks = adapter({
      lookup: (id) => Effect.sync(() => void lookups.push(id)).pipe(Effect.as(Option.none())),
      list: () => Effect.succeed([]),
    });
    const tracker = adapter({
      list: () => Effect.succeed(open),
      dependencies: () => Effect.succeed(edges),
    });
    const routed = routeByProject(
      { tasks, github: tracker, linear: tracker },
      Effect.succeed(policy),
    );
    return blockedTasks([project])
      .pipe(Effect.provideService(Tracker, routed))
      .pipe(Effect.map((blocked) => ({ blocked, lookups })));
  };

  it.effect(
    "a GitHub blocker in another repo is read from the edge, never looked up in tasks",
    () =>
      Effect.gen(function* () {
        const policy = setProjectTracker(DEFAULT_POLICY, "beta", "github");
        const open = [taskItem("beta#3", "beta")];
        const edge = (status: "open" | "done"): TrackedDependency => ({
          item: "beta#3",
          dependsOn: "x/y#9",
          outside: { status, project: "x/y" },
        });
        const waiting = yield* run(policy, "beta", [edge("open")], open);
        expect(waiting.lookups).toEqual([]);
        expect(waiting.blocked.map((b) => b.waitsFor)).toEqual([
          [{ key: "x/y#9", label: "x/y#9", project: "x/y", status: "open" }],
        ]);
        const finished = yield* run(policy, "beta", [edge("done")], open);
        expect(finished.lookups).toEqual([]);
        expect(finished.blocked).toEqual([]);
      }),
  );

  it.effect(
    "a Linear blocker in another project is read from the edge, never looked up in tasks",
    () =>
      Effect.gen(function* () {
        const policy = setProjectTracker(DEFAULT_POLICY, "foreman", "linear", {
          team: "ENG",
          project: "Foreman",
        });
        const { blocked, lookups } = yield* run(
          policy,
          "foreman",
          [
            {
              item: "foreman#ENG-3",
              dependsOn: "ENG-7",
              outside: { status: "open", project: "ENG" },
            },
          ],
          [taskItem("foreman#ENG-3", "foreman")],
        );
        expect(lookups).toEqual([]);
        expect(blocked.map((b) => b.waitsFor)).toEqual([
          [{ key: "ENG-7", label: "ENG-7", project: "ENG", status: "open" }],
        ]);
      }),
  );
});
