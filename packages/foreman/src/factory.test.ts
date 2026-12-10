import { describe, expect, test } from "bun:test";
import { Schema as S } from "effect";
import { factoryOf, hudOf, sameFactory, type BlockedTask } from "./factory.ts";
import { Policy } from "./policy.ts";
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
        starved: [{ project: "app", node: "author", accounts: ["acct-a", "acct-b"] }],
      }),
      [],
    );
    expect(boxOf(factory, "app").starved).toEqual([
      { node: "author", accounts: ["acct-a", "acct-b"] },
    ]);
    expect(boxOf(factory, "lib").starved).toEqual([]);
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
    heldSteps: [],
    tracker: "tasks",
    repo: null,
    unreachable: input.unreachable?.[name] ?? null,
    steps: { author: "on", climb: "on", review: "on", publish: "off", land: "on" },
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
  modes: [],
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
