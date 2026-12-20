import { describe, expect, test } from "@effect/vitest";
import type { FactoryBox, FactoryToken } from "foreman/factory-view";
import { beltOf, cardOf, formatAge, formatBytes, lightOf, summaryOf } from "./card.ts";

const token = (over: Partial<FactoryToken> = {}): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "queue",
  state: "waiting",
  node: null,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
  changes: null,
  ...over,
});

const box = (over: Partial<FactoryBox> = {}): FactoryBox => ({
  project: "demo",
  column: 0,
  row: 0,
  directory: "/work/demo",
  stopped: [],
  unreachable: null,
  tokens: [],
  stalls: {
    queue: IDLE_STALL,
    author: IDLE_STALL,
    review: IDLE_STALL,
    proof: IDLE_STALL,
    landing: IDLE_STALL,
  },
  ...over,
});

describe("formatBytes", () => {
  test("a number of bytes in words", () => {
    expect(formatBytes(340 * 1024 * 1024)).toBe("340M");
    expect(formatBytes(1.2 * 1024 * 1024 * 1024)).toBe("1.2G");
    expect(formatBytes(20 * 1024)).toBe("20K");
  });
});

describe("formatAge", () => {
  test("how long in words", () => {
    expect(formatAge(30_000)).toBe("30s");
    expect(formatAge(3 * 60_000)).toBe("3m");
    expect(formatAge(2 * 3_600_000)).toBe("2h");
    expect(formatAge(null)).toBe("");
  });
});

describe("the card's power", () => {
  test("a project with no reading has no RAM, no cpu and no chips", () => {
    const card = cardOf(box(), null);
    expect(card.ram).toBe("");
    expect(card.cpu).toBe("");
    expect(card.hands).toEqual([]);
  });

  test("the reading gives the project its RAM and its cpu", () => {
    const card = cardOf(box(), null, {
      machine: {
        total: 1,
        available: 1,
        pressure: { some: 0, full: 0 },
        load: [0, 0, 0],
        cpu: 0,
      },
      terminals: [],
      projects: [{ project: "demo", pss: 340 * 1024 * 1024, cpu: 12 }],
      tasks: [],
      leftovers: [],
      history: [],
      kills: null,
    } as never);
    expect(card.ram).toBe("340M");
    expect(card.cpu).toBe("12% cpu");
  });

  test("the reading gives the project its terminals", () => {
    const card = cardOf(box(), null, {
      machine: {
        total: 1,
        available: 1,
        pressure: { some: 0, full: 0 },
        load: [0, 0, 0],
        cpu: 0,
      },
      terminals: [
        {
          address: "t1",
          task: "ts-1",
          project: "demo",
          pss: 20 * 1024 * 1024,
          cpu: 3,
          processes: 1,
          top: [],
        },
        { address: "t2", task: null, project: "other", pss: 1, cpu: null, processes: 1, top: [] },
      ],
      projects: [],
      tasks: [],
      leftovers: [],
      history: [],
      kills: null,
    } as never);
    expect(card.hands.map((hand) => hand.address)).toEqual(["t1"]);
    expect(card.hands[0]?.ram).toBe("20M");
    expect(card.hands[0]?.cpu).toBe("3%");
    expect(card.hands[0]?.task).toBe("ts-1");
  });

  test("a chip claims no state it cannot know", () => {
    // The reading says how much a terminal holds, not what it is doing. A
    // chip that coloured itself "working" because it holds RAM would lie.
    const card = cardOf(box(), null, {
      machine: {
        total: 1,
        available: 1,
        pressure: { some: 0, full: 0 },
        load: [0, 0, 0],
        cpu: 0,
      },
      terminals: [
        {
          address: "t1",
          task: null,
          project: "demo",
          pss: 20 * 1024 * 1024,
          cpu: null,
          processes: 1,
          top: [],
        },
      ],
      projects: [],
      tasks: [],
      leftovers: [],
      history: [],
      kills: null,
    } as never);
    expect(card.hands[0]).toEqual({ address: "t1", task: null, ram: "20M", cpu: "" });
  });
});

describe("lightOf", () => {
  test("something waiting on the operator is an alert", () => {
    expect(lightOf([], 1)).toBe("alert");
  });

  test("a project with no pipeline is unbuilt", () => {
    expect(lightOf([], 0, true)).toBe("unbuilt");
  });

  test("a running task is working", () => {
    expect(lightOf([token({ state: "running" })], 0)).toBe("working");
  });

  test("a waiting task with none running is waiting", () => {
    expect(lightOf([token({ state: "waiting" })], 0)).toBe("waiting");
  });

  test("nothing happening is idle", () => {
    expect(lightOf([token({ state: "idle" })], 0)).toBe("idle");
  });
});

describe("beltOf", () => {
  test("the blocked tasks lead the belt", () => {
    const steps = beltOf(
      [token({ key: "a", lane: "blocked" }), token({ key: "b", lane: "queue" })],
      null,
    );
    expect(steps[0]?.id).toBe("blocked");
    expect(steps[0]?.count).toBe(1);
  });

  test("a step with no tasks is left out", () => {
    const steps = beltOf([token({ key: "a", lane: "queue" })], ["author", "review"]);
    expect(steps.map((step) => step.id)).toEqual(["queued"]);
  });

  test("the tasks at each block of the drawing stand at it, in drawing order", () => {
    const steps = beltOf(
      [
        token({ key: "a", node: "review", lane: "review" }),
        token({ key: "b", node: "author", lane: "authoring" }),
      ],
      ["author", "review"],
    );
    expect(steps.map((step) => step.id)).toEqual(["author", "review"]);
    expect(steps[0]?.count).toBe(1);
    expect(steps[0]?.first).toBe("b");
  });

  test("a task at no block of the drawing queues", () => {
    const steps = beltOf([token({ key: "a", node: null, lane: "queue" })], ["author"]);
    expect(steps.map((step) => step.id)).toEqual(["queued"]);
    expect(steps[0]?.count).toBe(1);
  });

  test("the states of the tasks at a step are counted", () => {
    const steps = beltOf(
      [
        token({ key: "a", state: "running" }),
        token({ key: "b", state: "running" }),
        token({ key: "c", state: "waiting" }),
      ],
      null,
    );
    expect(steps[0]?.states).toEqual({ running: 2, waiting: 1 });
  });

  test("the landed tasks are not on the belt", () => {
    const steps = beltOf([token({ key: "a", lane: "landed" })], null);
    expect(steps).toEqual([]);
  });
});

describe("cardOf", () => {
  test("the card names the project, its tasks and its steps", () => {
    const card = cardOf(
      box({
        tokens: [
          token({ key: "a", lane: "needs-you", state: "waiting" }),
          token({ key: "b", lane: "queue", state: "running" }),
        ],
      }),
      null,
    );
    expect(card.project).toBe("demo");
    expect(card.tasks).toBe(2);
    expect(card.attention.needsYou).toBe(1);
    expect(card.light).toBe("alert");
  });

  test("a stopped pipeline and an unreachable tracker are stuck", () => {
    const card = cardOf(
      box({ stopped: ["the policy file is unreadable"], unreachable: "no tracker" }),
      null,
    );
    expect(card.attention.stuck).toBe(2);
    expect(card.light).toBe("alert");
  });

  test("a project with a drawing of no blocks is unbuilt", () => {
    expect(cardOf(box(), []).light).toBe("unbuilt");
  });
});

describe("summaryOf", () => {
  test("a card with tasks says how many, and the steps", () => {
    const card = cardOf(box({ tokens: [token({ key: "a", lane: "queue" })] }), null);
    expect(summaryOf(card)).toBe("1 task · 1 queued");
  });

  test("a card with no tasks says only that", () => {
    expect(summaryOf(cardOf(box(), null))).toBe("0 tasks");
  });
});

const IDLE_STALL = { _tag: "no-input", waiting: 0, why: null } as const;
