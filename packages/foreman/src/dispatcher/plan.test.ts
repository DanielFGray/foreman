import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import { planFrom as plan } from "./plan.ts";
import { DEFAULT_POLICY, type Policy } from "../policy.ts";
import { place, type PipelineNode } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { labelFor } from "../fleet.ts";
import { authoredOn, authorDone, charged, withRuns } from "../task-fixture.ts";
import type { Item } from "../records.ts";
import { active, PROJECT_PIPELINES, task, worker } from "./test-fixtures.ts";
import { EXAMPLE_PIPELINES } from "../pipeline-fixture.ts";

const dispatchesFor = (...args: Parameters<typeof plan>) => plan(...args).dispatches;

describe("the plan", () => {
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

  const policyWith = (over: Partial<Policy> = {}): Policy => ({
    ...DEFAULT_POLICY,
    slots: 3,
    ...over,
  });

  const dispatchState = (policy: Policy, overrides: Record<string, unknown> = {}) => ({
    workers: [],
    queue: [],
    fallback: [],
    fallbackLimit: 0,
    held: [],
    review: [],
    outOfQuota: new Set<string>(),
    policy,
    pipelines: PROJECT_PIPELINES,
    placed: [],
    changes: new Map(),
    pullRequests: new Map(),
    ...overrides,
  });

  const planned = (dispatches: ReturnType<typeof dispatchesFor>) =>
    dispatches.map(({ role, task }) => `${role}:${task.id}`);

  test("a checkout start waits while its project has uncommitted changes, whether or not a dirty hold is published", () => {
    const checkout = new Map([
      ["foreman", { _tag: "Runs" as const, pipeline: EXAMPLE_PIPELINES.checkout, drawn: false }],
    ]);
    const policy = policyWith();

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
    const policy = policyWith({ mode: "paused" });
    const dispatches = dispatchesFor(
      dispatchState(policy, {
        queue: [ready("ts-a")],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(dispatches).toEqual([]);
  });

  test("a draining policy starts nothing new, and continues the review", () => {
    const policy = policyWith({ mode: "draining" });
    const dispatches = dispatchesFor(
      dispatchState(policy, {
        queue: [ready("ts-a")],
        fallback: [ready("ts-f")],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(planned(dispatches)).toEqual(["review:ts-r"]);
  });

  test("a paused project starts nothing in it", () => {
    const policy = policyWith({ projects: { foreman: { paused: true } } });
    expect(planned(dispatchesFor(dispatchState(policy, { queue: [ready("ts-a")] })))).toEqual([]);
  });

  test("reviews drain the pipeline ahead of new starts", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith(), {
        queue: [ready("ts-a")],
        review: [active(authoredOn(task("ts-r", []), "cheap", true), undefined)],
      }),
    );

    expect(planned(dispatches)).toEqual(["review:ts-r", "author:ts-a"]);
  });

  test("a task an attempt already failed climbs its ladder", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith(), {
        queue: [ready("ts-retry", { charges: [charged("cheap")] }), ready("ts-fresh")],
      }),
    );

    expect(planned(dispatches)).toEqual(["author:ts-retry", "author:ts-fresh"]);
  });

  test("the policy's slots bound the pass", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith({ slots: 2 }), {
        queue: [ready("ts-a"), ready("ts-b"), ready("ts-c")],
      }),
    );

    expect(planned(dispatches)).toEqual(["author:ts-a", "author:ts-b"]);
  });

  test("fallback 0 starts nothing unqueued", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith({ fallback: 0 }), {
        fallback: [ready("ts-a"), ready("ts-b")],
        fallbackLimit: 0,
      }),
    );
    expect(dispatches).toEqual([]);
  });

  test("fallback N starts at most N from the top of the task list", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith({ slots: 5, fallback: 2 }), {
        fallback: [ready("ts-a"), ready("ts-b"), ready("ts-c")],
        fallbackLimit: 2,
      }),
    );
    expect(planned(dispatches)).toEqual(["author:ts-a", "author:ts-b"]);
  });

  test("queued work is dispatched before any fallback task", () => {
    const dispatches = dispatchesFor(
      dispatchState(policyWith({ slots: 2 }), {
        queue: [ready("ts-q")],
        fallback: [ready("ts-f")],
        fallbackLimit: 2,
      }),
    );
    expect(planned(dispatches)[0]).toBe("author:ts-q");
  });

  describe("across pipelines of different lengths", () => {
    // An author followed by a lint gate, so a task starts three work blocks
    // from the end of this pipeline; the worktree example starts two.
    const linted = EXAMPLE_PIPELINES.worktree.nodes.flatMap((node): ReadonlyArray<PipelineNode> =>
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
    const pipelines = new Map([
      ["foreman", { _tag: "Runs" as const, pipeline: { nodes: linted }, drawn: false }],
      ["other", { _tag: "Runs" as const, pipeline: EXAMPLE_PIPELINES.worktree, drawn: false }],
    ]);
    const long = { ...ready("ts-long"), project: "foreman" };
    const short = { ...ready("ts-short"), project: "other" };

    test("queued work keeps the operator's order", () => {
      const dispatches = dispatchesFor(
        dispatchState(policyWith({ slots: 1 }), { queue: [long, short], pipelines }),
      );
      expect(planned(dispatches)).toEqual(["author:ts-long"]);
    });

    test("fallback keeps the task list's score order", () => {
      const dispatches = dispatchesFor(
        dispatchState(policyWith({ slots: 1 }), {
          fallback: [long, short],
          fallbackLimit: 2,
          pipelines,
        }),
      );
      expect(planned(dispatches)).toEqual(["author:ts-long"]);
    });
  });

  describe("an agent block with slots of its own", () => {
    const single = EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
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
        dispatchState(policyWith(), { pipelines, queue, placed: placedIn(...queue) }),
      );
      expect(planned(dispatches)).toEqual(["author:ts-a"]);
    });

    test("counts the tasks already running there", () => {
      const queue = [task("ts-b", [], "open")];
      const runningNow = authoredOn(task("ts-a", [], "in_progress"), "cheap");
      const dispatches = dispatchesFor(
        dispatchState(policyWith(), { pipelines, queue, placed: placedIn(runningNow, ...queue) }),
      );
      expect(dispatches).toEqual([]);
    });

    test("does not count a claim made outside foreman, which runs no agent of the block's", () => {
      const queue = [task("ts-b", [], "open")];
      const handClaim = task("ts-a", [], "in_progress");
      const dispatches = dispatchesFor(
        dispatchState(policyWith(), { pipelines, queue, placed: placedIn(handClaim, ...queue) }),
      );
      expect(planned(dispatches)).toEqual(["author:ts-b"]);
    });
  });

  test("a command takes no slot", () => {
    const checked = EXAMPLE_PIPELINES.worktree.nodes.flatMap((node): ReadonlyArray<PipelineNode> =>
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
    const result = plan(
      dispatchState(policyWith({ slots: 1 }), {
        pipelines: new Map([
          ["foreman", { _tag: "Runs" as const, pipeline: { nodes: checked }, drawn: false }],
        ]),
        queue: [ready("ts-a")],
        review: [handed],
      }),
    );
    expect(result.checks.map(({ task, block }) => `${block.id}:${task.id}`)).toEqual(["lint:ts-c"]);
    expect(planned(result.dispatches)).toEqual(["author:ts-a"]);
  });

  test("a pull-request landing is planned with no ask", () => {
    const land = active(withRuns(task("ts-pr", []), [authorDone("cheap", "c1")], "c1"), undefined);
    const pipeline = {
      nodes: [
        { kind: "source" as const, id: "queue", filter: "", next: "author" },
        { kind: "branch" as const, id: "branch", next: "author" },
        { kind: "worktree" as const, id: "worktree", next: "author" },
        {
          kind: "agent" as const,
          id: "author",
          role: "author" as const,
          model: "ladder",
          exits: [{ id: "done", name: "done", to: "land" }],
        },
        { kind: "land" as const, id: "land", how: "pull-request" as const },
      ],
    };
    const result = plan(
      dispatchState(policyWith(), {
        pipelines: new Map([["foreman", { _tag: "Runs" as const, pipeline, drawn: false }]]),
        review: [land],
        pullRequests: new Map([
          [
            "ts-pr",
            {
              _tag: "Unpublished" as const,
              open: undefined,
            },
          ],
        ]),
      }),
    );
    expect(result.lands.map(({ task }) => task.id)).toEqual(["ts-pr"]);
  });

  test("a landing that a hold keeps this tick says which hold, and moves nothing", () => {
    const land = active(
      withRuns(task("ts-land", []), [authorDone("cheap", "c1")], "c1"),
      undefined,
    );
    const pipeline = {
      nodes: [
        { kind: "source" as const, id: "queue", filter: "", next: "author" },
        { kind: "branch" as const, id: "branch", next: "author" },
        { kind: "worktree" as const, id: "worktree", next: "author" },
        {
          kind: "agent" as const,
          id: "author",
          role: "author" as const,
          model: "ladder",
          exits: [{ id: "done", name: "done", to: "land" }],
        },
        { kind: "land" as const, id: "land" },
      ],
    };
    const result = plan(
      dispatchState(policyWith(), {
        pipelines: new Map([["foreman", { _tag: "Runs" as const, pipeline, drawn: false }]]),
        review: [land],
        held: [
          {
            project: "foreman",
            reason: "busy",
            detail: "ts-other works in the checkout until it leaves the pipeline",
            branch: labelFor("ts-other"),
          },
        ],
      }),
    );
    expect(result.lands).toEqual([]);
    expect(result.landWaits.get("ts-land")).toBe(
      "ts-other works in the checkout until it leaves the pipeline",
    );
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
    fallback: [],
    fallbackLimit: 0,
    held: [],
    review: [],
    outOfQuota: new Set<string>(),
    policy: { ...DEFAULT_POLICY, slots: 3 },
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
    const dispatches = dispatchesFor(
      state({
        review: [active(authoredOn(task("ts-walled", []), "cheap", true), undefined)],
        outOfQuota: new Set(["ts-walled"]),
      }),
    );
    expect(dispatches).toEqual([]);
  });

  test("leaves the task in the queue rather than counting an attempt", () => {
    const walled = ready("ts-walled");
    const current = state({ queue: [walled], outOfQuota: new Set([walled.id]) });
    expect(dispatchesFor(current)).toEqual([]);
    expect(current.queue).toHaveLength(1);
  });
});
