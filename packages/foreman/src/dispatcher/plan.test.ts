import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { planFrom as plan } from "./plan.ts";
import { DEFAULT_POLICY, type Policy } from "../policy.ts";
import { place, type PipelineNode, STANDARD_PIPELINES } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { authoredOn, charged, stoppedRun } from "../task-fixture.ts";
import type { Item } from "../records.ts";
import { active, PROJECT_PIPELINES, task, worker } from "./test-fixtures.ts";

const dispatchesFor = (...args: Parameters<typeof plan>) => plan(...args).dispatches;

describe("the policy gate on dispatch", () => {
  /** A queued task; `over` gives it the charges and runs of earlier attempts. */
  const ready = (id: string, over: Partial<Pick<Item, "charges" | "runs">> = {}) => ({
    id,
    title: `Task ${id}`,
    priority: 1,
    project: "foreman",
    labels: [],
    status: "open" as const,
    parent: Option.none(),
    runs: [],
    charges: [],
    parked: undefined,
    tip: undefined,
    ...over,
  });

  const allowing = (
    steps: Partial<Policy["default"]>,
    overrides: Partial<Policy> = {},
  ): Policy => ({
    ...DEFAULT_POLICY,
    slots: 3,
    default: { ...DEFAULT_POLICY.default, ...steps },
    ...overrides,
  });

  const dispatchState = (policy: Policy, overrides: Record<string, unknown> = {}) => ({
    workers: [],
    queue: [],
    held: [],
    review: [],
    outOfQuota: new Set<string>(),
    policy,
    scopes: new Map<string, ReadonlySet<string>>(),
    pipelines: PROJECT_PIPELINES,
    placed: [],
    changes: new Map(),
    pullRequests: new Map(),
    ...overrides,
  });

  const planned = (dispatches: ReturnType<typeof dispatchesFor>) =>
    dispatches.map(({ role, task }) => `${role}:${task.id}`);

  test("a checkout start waits while its project has uncommitted changes, whether or not a dirty hold is published", () => {
    // The gate reads the changes themselves, so a reading that publishes no
    // dirty row cannot let the start into the tree.
    const checkout = new Map([
      ["foreman", { _tag: "Runs" as const, pipeline: STANDARD_PIPELINES.checkout, drawn: false }],
    ]);
    const policy = allowing({ author: "on" });

    const clean = dispatchState(policy, { queue: [ready("ts-a")], pipelines: checkout });
    expect(planned(dispatchesFor(clean))).toEqual(["author:ts-a"]);

    const dirty = dispatchState(policy, {
      queue: [ready("ts-a")],
      pipelines: checkout,
      changes: new Map([["foreman", ["notes.md"]]]),
    });
    expect(dispatchesFor(dirty)).toEqual([]);
  });

  test("a paused policy starts nothing, with every slot free", () => {
    const policy = allowing({ author: "on", review: "on" }, { paused: true });
    const dispatches = dispatchesFor(
      dispatchState(policy, {
        queue: [ready("ts-a")],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(dispatches).toEqual([]);
  });

  test("with authoring off, reviews still drain the pipeline", () => {
    const dispatches = dispatchesFor(
      dispatchState(allowing({ review: "on" }), {
        queue: [ready("ts-a")],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(planned(dispatches)).toEqual(["review:ts-r"]);
  });

  test("a task an attempt already failed needs climb, not author", () => {
    const dispatches = dispatchesFor(
      dispatchState(allowing({ author: "on" }), {
        queue: [ready("ts-retry", { charges: [charged("cheap")] }), ready("ts-fresh")],
      }),
    );

    expect(planned(dispatches)).toEqual(["author:ts-fresh"]);
  });

  test("the policy's slots bound the pass", () => {
    const dispatches = dispatchesFor(
      dispatchState(allowing({ author: "on" }, { slots: 2 }), {
        queue: [ready("ts-a"), ready("ts-b"), ready("ts-c")],
      }),
    );

    expect(planned(dispatches)).toEqual(["author:ts-a", "author:ts-b"]);
  });

  describe("an agent block with slots of its own", () => {
    // The standard pipeline with one author at a time.
    const single = STANDARD_PIPELINES.worktree.nodes.map((node) =>
      node.id === "author" ? { ...node, slots: 1 } : node,
    );
    const pipelines = new Map([
      ["foreman", { _tag: "Runs" as const, pipeline: { nodes: single }, drawn: false }],
    ]);
    const placedIn = (...tasks: ReadonlyArray<Item>) =>
      tasks.map((item) => ({
        task: item,
        placement: place({ nodes: single }, factsOf(item, { nodes: single })),
      }));

    test("starts no more of its waiting tasks than its slots", () => {
      const queue = [task("ts-a", [], "open"), task("ts-b", [], "open")];
      const dispatches = dispatchesFor(
        dispatchState(allowing({ author: "on" }), { pipelines, queue, placed: placedIn(...queue) }),
      );

      expect(planned(dispatches)).toEqual(["author:ts-a"]);
    });

    test("counts the tasks already running there", () => {
      const queue = [task("ts-b", [], "open")];
      const runningNow = authoredOn(task("ts-a", [], "in_progress"), "cheap");
      const dispatches = dispatchesFor(
        dispatchState(allowing({ author: "on" }), {
          pipelines,
          queue,
          placed: placedIn(runningNow, ...queue),
        }),
      );

      expect(dispatches).toEqual([]);
    });
  });

  test("a command takes no slot and runs once its gate permits it", () => {
    const checked = STANDARD_PIPELINES.worktree.nodes.flatMap(
      (node): ReadonlyArray<PipelineNode> =>
        node.kind === "agent" && node.id === "author"
          ? [
              { ...node, exits: node.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
              { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
              {
                kind: "command",
                id: "lint",
                of: "check",
                set: { command: "bun run lint" },
                exits: [
                  { id: "passed", name: "passed", to: "review-gate" },
                  { id: "failed", name: "failed", to: "queue", fails: "author" },
                ],
              },
            ]
          : [node],
    );
    const handed = active(authoredOn(task("ts-c", []), "cheap", true), undefined);
    const planFor = (steps: Partial<Policy["default"]>) =>
      plan(
        dispatchState(allowing(steps, { slots: 1 }), {
          pipelines: new Map([
            ["foreman", { _tag: "Runs" as const, pipeline: { nodes: checked }, drawn: false }],
          ]),
          queue: [ready("ts-a")],
          review: [handed],
        }),
      );

    const on = planFor({ author: "on", review: "on" });
    expect(on.checks.map(({ task, block }) => `${block.id}:${task.id}`)).toEqual(["lint:ts-c"]);
    expect(planned(on.dispatches)).toEqual(["author:ts-a"]);
    expect(planFor({ author: "on", review: "off" }).checks).toEqual([]);
  });

  test("an epic grant admits its tasks and no others, up to its count in one pass", () => {
    const policy = allowing(
      {},
      { grants: [{ scope: "ep-1", steps: ["author"], remaining: 1, admitted: [] }] },
    );
    const dispatches = dispatchesFor(
      dispatchState(policy, {
        queue: [ready("ts-outside"), ready("ts-a"), ready("ts-b")],
        scopes: new Map([["ep-1", new Set(["ts-a", "ts-b"])]]),
      }),
    );

    expect(planned(dispatches)).toEqual(["author:ts-a"]);
    expect(dispatches[0]?.permits).toEqual([{ _tag: "Granted", scope: "ep-1", admits: true }]);
  });

  test("a review step set to ask is listed with the author's rung, and not dispatched", () => {
    const { dispatches, asks } = plan(
      dispatchState(allowing({ review: "ask" }), {
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(dispatches).toEqual([]);
    expect(asks.map(({ task, step, rung }) => [task.id, step, rung])).toEqual([
      ["ts-r", "review", "cheap"],
    ]);
  });

  test("an author ask lists at most the policy's slots", () => {
    const { dispatches, asks } = plan(
      dispatchState(allowing({ author: "ask" }, { slots: 2 }), {
        queue: [ready("ts-a"), ready("ts-b"), ready("ts-c")],
      }),
    );

    expect(dispatches).toEqual([]);
    expect(asks.map(({ task }) => task.id)).toEqual(["ts-a", "ts-b"]);
  });

  test("author asks are bounded by slots, not by the free count", () => {
    const { asks } = plan(
      dispatchState(allowing({ author: "ask" }, { slots: 2 }), {
        workers: [worker("working", "ts-w1"), worker("working", "ts-w2")],
        queue: [ready("ts-a"), ready("ts-b"), ready("ts-c")],
      }),
    );

    expect(asks.map(({ task }) => task.id)).toEqual(["ts-a", "ts-b"]);
  });

  test("with every slot full, a review ask and a climb ask are still listed", () => {
    const { dispatches, asks } = plan(
      dispatchState(allowing({ review: "ask", climb: "ask" }, { slots: 1 }), {
        workers: [worker("working", "ts-w1")],
        queue: [ready("ts-c", { runs: [stoppedRun("cheap")] })],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(dispatches).toEqual([]);
    expect(asks.map(({ task, step }) => `${step}:${task.id}`)).toEqual([
      "review:ts-r",
      "climb:ts-c",
    ]);
  });

  test("asks ahead in the queue hold no slot from a granted task behind them", () => {
    const { dispatches, asks } = plan(
      dispatchState(
        allowing(
          { review: "ask", climb: "ask", author: "off" },
          {
            slots: 1,
            grants: [{ scope: "ts-g", steps: ["climb"], remaining: 1, admitted: [] }],
          },
        ),
        {
          queue: [
            ready("ts-c1", { runs: [stoppedRun("cheap")] }),
            ready("ts-c2", { runs: [stoppedRun("cheap")] }),
            ready("ts-g", { runs: [stoppedRun("cheap")] }),
          ],
          review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
          scopes: new Map([["ts-g", new Set(["ts-g"])]]),
        },
      ),
    );

    expect(planned(dispatches)).toEqual(["author:ts-g"]);
    expect(asks.map(({ task }) => task.id)).toEqual(["ts-r", "ts-c1", "ts-c2"]);
  });

  test("a route through two gates takes the step only when both permit it", () => {
    // The author gate and then a second gate on the review step before one
    // author block: each
    // gate is a step the policy rules on, and each grant records its own
    // admission.
    const twoGates = new Map([
      [
        "foreman",
        {
          _tag: "Runs" as const,
          drawn: true,
          pipeline: {
            nodes: [
              ...STANDARD_PIPELINES.worktree.nodes.map((node) =>
                node.id === "start" ? { ...node, next: "second" } : node,
              ),
              { kind: "gate" as const, id: "second", step: "review" as const, next: "author" },
            ],
          },
        },
      ],
    ]);
    const queued = {
      queue: [ready("ts-a")],
      pipelines: twoGates,
      scopes: new Map([["ts-a", new Set(["ts-a"])]]),
    };
    const planned2 = (steps: Partial<Policy["default"]>, overrides: Partial<Policy> = {}) =>
      plan(dispatchState(allowing(steps, overrides), queued));

    expect(planned2({ author: "on", review: "off" }).dispatches).toEqual([]);
    expect(
      planned2({ author: "on", review: "ask" }).asks.map(({ task, step }) => `${step}:${task.id}`),
    ).toEqual(["review:ts-a"]);
    const both = planned2(
      { author: "on" },
      { grants: [{ scope: "ts-a", steps: ["review"], remaining: 1, admitted: [] }] },
    );
    expect(both.dispatches.map(({ permits }) => permits)).toEqual([
      [{ _tag: "Default" }, { _tag: "Granted", scope: "ts-a", admits: true }],
    ]);
  });
});

describe("the quota gate", () => {
  const ready = (id: string, project = "foreman") => ({
    id,
    title: `Task ${id}`,
    priority: 1,
    project,
    labels: [],
    status: "open" as const,
    parent: Option.none(),
    runs: [],
    charges: [],
    parked: undefined,
    tip: undefined,
  });

  const state = (overrides: Record<string, unknown> = {}) => ({
    workers: [],
    queue: [],
    held: [],
    review: [],
    outOfQuota: new Set<string>(),
    policy: {
      ...DEFAULT_POLICY,
      slots: 3,
      default: { author: "on", climb: "on", review: "on", publish: "off", land: "on" } as const,
    },
    scopes: new Map<string, ReadonlySet<string>>(),
    pipelines: PROJECT_PIPELINES,
    placed: [],
    changes: new Map(),
    pullRequests: new Map(),
    ...overrides,
  });

  test("passes over a queued task whose rung has no allowance left", () => {
    const dispatches = dispatchesFor(
      state({ queue: [ready("ts-walled"), ready("ts-open")], outOfQuota: new Set(["ts-walled"]) }),
    );

    expect(dispatches.map((dispatch) => dispatch.task.id)).toEqual(["ts-open"]);
  });

  test("passes over a review whose reviewer's rung has no allowance left", () => {
    // The reviewer's rung is the one above the author's, so a review can be
    // stopped by an account the author never touched.
    const dispatches = dispatchesFor(
      state({
        review: [active(authoredOn(task("ts-walled", []), "cheap", true), undefined)],
        outOfQuota: new Set(["ts-walled"]),
      }),
    );

    expect(dispatches).toEqual([]);
  });

  test("leaves the task in the queue rather than counting an attempt", () => {
    // The whole point of the gate: an account with nothing left says nothing
    // about the work or the model, so the task must stay exactly where it was
    // and climb nothing. A pass-over is the only thing that happens.
    const walled = ready("ts-walled");
    const current = state({ queue: [walled], outOfQuota: new Set([walled.id]) });

    expect(dispatchesFor(current)).toEqual([]);
    expect(current.queue).toHaveLength(1);
  });
});
