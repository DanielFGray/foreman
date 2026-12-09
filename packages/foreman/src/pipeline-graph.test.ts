import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { Item } from "tasks";
import { type GraphWorld, graphReport, placeGraph } from "./pipeline-graph.ts";
import { DEFAULT_POLICY, setScopeStep } from "./policy.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const item = (id: string, over: Partial<Item> = {}): Item =>
  Item.make({
    id,
    title: `Task ${id}`,
    project: "p",
    type: "task",
    status: "open",
    priority: 2,
    parent: Option.none(),
    labels: [],
    description: "",
    definitionOfDone: Option.none(),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastActivityAt: new Date(0),
    ...over,
  });

const world = (over: Partial<GraphWorld>): GraphWorld => {
  const items = over.items ?? [];
  return {
    project: "p",
    items,
    dependencies: [],
    statusOf: (id) => items.find((it) => it.id === id)?.status,
    policy: DEFAULT_POLICY,
    scopeChains: new Map(),
    pipeline: EXAMPLE_PIPELINES.worktree,
    queue: [],
    ...over,
  };
};

describe("graphReport", () => {
  test("waits on unfinished blockers only, shown or not", () => {
    const report = graphReport(
      world({
        items: [item("a"), item("b")],
        dependencies: [
          { item: "b", dependsOn: "a" },
          { item: "b", dependsOn: "landed" },
          { item: "b", dependsOn: "drafted" },
        ],
        statusOf: (id) => ({ a: "open", b: "open", landed: "done", drafted: "draft" })[id],
      }),
    );
    const b = report.items.find((it) => it.id === "b")!;
    expect(b.waitsFor).toEqual(["a", "drafted"]);
    expect(b.column).toBe(1);
    expect(report.edges).toEqual([{ item: "b", dependsOn: "a" }]);
  });

  test("a scope on the epic decides its tasks' modes, and the epic's own", () => {
    const report = graphReport(
      world({
        items: [
          item("ep", { type: "epic", status: "in_progress" }),
          item("t", { parent: Option.some("ep") }),
          item("u"),
        ],
        policy: setScopeStep(DEFAULT_POLICY, "ep", "author", "on"),
        scopeChains: new Map([
          ["t", ["t", "ep"]],
          ["u", ["u"]],
        ]),
      }),
    );
    const deciding = Object.fromEntries(
      report.items.map((it) => [
        it.id,
        it.modes.find(({ step }) => step === "author")?.scope ?? null,
      ]),
    );
    expect(deciding).toEqual({ ep: "ep", t: "ep", u: null });
  });

  test("a scope decides only the steps it names, and an outer epic loses to a nearer one", () => {
    const policy = setScopeStep(
      setScopeStep(DEFAULT_POLICY, "outer", "author", "on"),
      "inner",
      "author",
      "off",
    );
    const report = graphReport(
      world({
        items: [
          item("inner", { type: "epic", status: "in_progress" }),
          item("t", { parent: Option.some("inner") }),
          item("v"),
        ],
        policy,
        scopeChains: new Map([["t", ["t", "inner", "outer"]]]),
      }),
    );
    const author = Object.fromEntries(
      report.items.map((it) => [it.id, it.modes.find(({ step }) => step === "author") ?? null]),
    );
    expect(author).toEqual({
      inner: { step: "author", mode: "off", scope: "inner" },
      t: { step: "author", mode: "off", scope: "inner" },
      v: { step: "author", mode: "off", scope: null },
    });
  });

  test("holds the gated steps that are not on", () => {
    const policy = {
      ...DEFAULT_POLICY,
      default: { author: "off", climb: "ask", review: "on", publish: "off", land: "on" },
    } as const;
    const report = graphReport(world({ policy }));
    expect(report.steps.map(({ step, mode }) => `${step}:${mode}`)).toEqual([
      "author:off",
      "climb:ask",
      "review:on",
      "land:on",
    ]);
    expect(report.heldSteps).toEqual(["author", "climb"]);
  });

  test("stacks each column by priority, then by epic", () => {
    const report = graphReport(
      world({
        items: [
          item("x", { parent: Option.some("e2") }),
          item("y", { parent: Option.some("e1") }),
          item("z", { priority: 1, parent: Option.some("e2") }),
        ],
      }),
    );
    expect(report.items.map((it) => `${it.id}${it.row}`)).toEqual(["z0", "y1", "x2"]);
  });
});

describe("queue rank order", () => {
  test("rows in a column follow the queue, then unqueued items by priority", () => {
    const report = graphReport(
      world({
        items: [
          item("a", { priority: 1 }),
          item("b", { priority: 3 }),
          item("c", { priority: 2 }),
          item("d", { priority: 2, status: "in_progress" }),
        ],
        queue: ["c", "b"],
      }),
    );
    expect(report.items.map((it) => `${it.id}${it.row}`)).toEqual(["c0", "b1", "a2", "d3"]);
  });
});

describe("placeGraph", () => {
  const node = (id: string, priority = 2, parent: string | null = null) => ({
    id,
    priority,
    parent,
  });

  test("puts a node one past its furthest blocker among the nodes, and ignores an edge to a node not given", () => {
    const placed = placeGraph(
      [node("a"), node("b"), node("c")],
      [
        { item: "b", dependsOn: "a" },
        { item: "c", dependsOn: "b" },
        { item: "c", dependsOn: "a" },
        { item: "a", dependsOn: "gone" },
      ],
    );
    expect(placed.map(({ id, column, row }) => `${id}${column}.${row}`)).toEqual([
      "a0.0",
      "b1.0",
      "c2.0",
    ]);
  });

  test("keeps the fields it was given", () => {
    const [only] = placeGraph([{ ...node("a"), title: "kept" }], []);
    expect(only?.title).toBe("kept");
  });
});
