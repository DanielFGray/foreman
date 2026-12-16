import { describe, expect, test } from "@effect/vitest";
import { spendsUnder } from "./scratch-store.ts";
import type { Ladder } from "./ladder.ts";
import { type Pipeline } from "./pipeline.ts";
import { configure } from "./pipeline-belt.ts";
import { CHECKOUT_STAGES, pipelineOf, EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { traceOf, traceReport } from "./pipeline-trace.ts";

const RULES = {
  ladder: [
    {
      name: "cheap",
      harness: "test",
      level: 0,
      model: undefined,
      spends: spendsUnder("test"),
      enabled: true,
      author: true,
      unmetered: false,
    },
  ] as Ladder,
  reviewers: [],
  attemptsPerLevel: 2,
};
const REQUEST = { task: { labels: [], size: 2, priority: 2, parent: undefined }, events: [] };
const SAVED = { pipeline: EXAMPLE_PIPELINES.worktree, drawn: true };

describe("traceReport", () => {
  test("traces the draft when the project has one, else the pipeline it runs", () => {
    const sourceId = EXAMPLE_PIPELINES.worktree.nodes.find((node) => node.kind === "source")!.id;
    // A draft whose source takes only research work leaves this task outside it.
    const draft = pipelineOf(
      configure(EXAMPLE_PIPELINES.worktree, sourceId, {
        kind: "source",
        filter: "label:research",
      }),
    );
    const drafted = traceReport("p", REQUEST, { draft, live: SAVED }, RULES);
    expect(drafted.source).toBe("draft");
    expect(drafted.steps[0]!.placement._tag).toBe("Outside");

    const saved = traceReport("p", REQUEST, { draft: undefined, live: SAVED }, RULES);
    expect(saved.source).toBe("saved");
    expect(saved.steps[0]!.placement._tag).toBe("At");

    const undrawn = traceReport(
      "p",
      REQUEST,
      { draft: undefined, live: { pipeline: EXAMPLE_PIPELINES.worktree, drawn: false } },
      RULES,
    );
    expect(undrawn.source).toBe("undrawn");
  });

  test("writes an absent value as null and names the chosen rung", () => {
    const report = traceReport(
      "p",
      { ...REQUEST, events: ["nonsense"] },
      { draft: undefined, live: SAVED },
      RULES,
    );
    const [start] = report.steps;
    expect(start!.event).toBeNull();
    expect(start!.parked).toBeNull();
    expect(start!.rung).toEqual({ _tag: "Dispatch", name: "cheap" });
    expect(report.refused?.event).toBe("nonsense");
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });
});

describe("traceOf over a pipeline built from nothing", () => {
  test("a task waits Idle on each unfinished drawing until a wired route reaches the author", () => {
    const tags = CHECKOUT_STAGES.slice(1, -1).map((stage) => {
      const trace = traceOf(REQUEST.task, [], { ...RULES, pipeline: pipelineOf(stage) });
      expect(trace.refused).toBeUndefined();
      const placement = trace.steps.at(-1)!.placement;
      return placement._tag === "At" ? `At ${placement.stands}` : placement._tag;
    });
    const reached = tags.indexOf("At author");
    expect(reached).toBeGreaterThan(0);
    expect(tags.slice(0, reached).every((tag) => tag === "Idle")).toBe(true);
    expect(tags.slice(reached).every((tag) => tag === "At author")).toBe(true);
  });
});

describe("a command block offers its own exits", () => {
  const pipeline: Pipeline = {
    nodes: [
      { kind: "source", id: "queue", filter: "", next: "author" },
      {
        kind: "agent",
        id: "author",
        role: "author",
        model: "ladder",
        exits: [{ id: "done", name: "done", to: "notify" }],
      },
      {
        kind: "command",
        id: "notify",
        of: "notify",
        set: {},
        exits: [{ id: "sent", name: "sent", to: "done" }],
      },
      { kind: "done", id: "done" },
    ],
  };

  test("not every command's passed and failed", () => {
    const trace = traceOf(REQUEST.task, ["exit:done"], { ...RULES, pipeline });
    expect(trace.steps.at(-1)!.offers).toEqual(["sent"]);
  });

  test("taking its exit leaves the task at the block until the runner lands", () => {
    const trace = traceOf(REQUEST.task, ["exit:done", "sent"], { ...RULES, pipeline });
    const last = trace.steps.at(-1)!;
    expect(last.placement).toMatchObject({ _tag: "At", node: { id: "notify" } });
    expect(last.offers).toEqual(["sent"]);
  });
});

describe("a route that goes on past its land", () => {
  const pipeline: Pipeline = {
    nodes: [
      { kind: "source", id: "queue", filter: "", next: "branch" },
      { kind: "branch", id: "branch", next: "author" },
      {
        kind: "agent",
        id: "author",
        role: "author",
        model: "ladder",
        exits: [{ id: "done", name: "done", to: "land" }],
      },
      { kind: "land", id: "land", exits: [{ id: "landed", name: "landed", to: "smoke" }] },
      {
        kind: "command",
        id: "smoke",
        of: "check",
        set: { command: "bun run smoke" },
        exits: [
          { id: "passed", name: "passed", to: "finished" },
          { id: "failed", name: "failed", to: "held" },
        ],
      },
      { kind: "done", id: "finished" },
      { kind: "park", id: "held" },
    ],
  };

  test("a landed task goes on to the check after the land, at the tip it landed as", () => {
    const trace = traceOf(REQUEST.task, ["exit:done", "landed"], { ...RULES, pipeline });
    expect(trace.refused).toBeUndefined();
    const [handedOff, landed] = trace.steps.slice(-2);
    expect(landed!.placement).toMatchObject({ _tag: "At", node: { id: "smoke" } });
    expect(landed!.tip).toBe(handedOff!.tip);
    expect(landed!.offers).toEqual(["passed", "failed"]);
  });

  test("a passed check ends the route at the done after the land, and a failed one parks it", () => {
    const trace = traceOf(REQUEST.task, ["exit:done", "landed", "passed", "landed"], {
      ...RULES,
      pipeline,
    });
    expect(trace.refused).toBeUndefined();
    expect(trace.steps.at(-2)!.placement).toMatchObject({ _tag: "At", node: { id: "finished" } });
    expect(trace.steps.at(-1)!.placement).toEqual({ _tag: "Outside" });

    const failed = traceOf(REQUEST.task, ["exit:done", "landed", "failed"], { ...RULES, pipeline });
    expect(failed.steps.at(-1)!.placement).toEqual({ _tag: "Parked", node: "held" });
  });
});
