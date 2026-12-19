import { describe, expect, test } from "bun:test";
import { POWER } from "./power-fixture.js";
import { beltOf, cardOf, lightOf, stallLines } from "./card.js";

const block = (id, kind) => ({ id, kind, x: 0, y: 0, w: 100, h: 40 });
const drawing = {
  blocks: [
    block("source", "source"),
    block("author", "agent"),
    block("verify", "check"),
    block("land", "land"),
  ],
};
const token = (key, node, state = "waiting", lane = "authoring") => ({ key, node, state, lane });
const box = (tokens, extra = {}) => ({
  project: "foreman",
  tokens,
  stopped: [],
  unreachable: null,
  ...extra,
});
const stat = (node, perHour) => ({ project: "foreman", node, passed: 1, perHour, time: null });

describe("stallLines", () => {
  test("lists a stage with no power or a full output, and leaves idle and working stages out", () => {
    expect(
      stallLines({
        queue: { _tag: "output-full", waitsOn: "author" },
        author: { _tag: "no-power", accounts: ["acct-a", "acct-b"], freeAt: null },
        review: { _tag: "working" },
        landing: { _tag: "no-input" },
      }),
    ).toEqual([
      "queue: output full, waits on author",
      "author: no power, acct-a, acct-b return unknown",
    ]);
  });

  test("a card carries its box's stall lines", () => {
    const stalls = { author: { _tag: "output-full", waitsOn: "review" } };
    expect(cardOf(box([], { stalls }), null, null, [], null).stalls).toEqual([
      "author: output full, waits on review",
    ]);
  });
});

describe("beltOf", () => {
  test("with a drawing: blocked, queued, then agent, check and landing blocks in drawing order", () => {
    const belt = beltOf(
      [
        token("a", null, "waiting", "queue"),
        token("b", "author", "running"),
        token("c", "author"),
        token("d", "land"),
      ],
      drawing,
    );
    expect(belt.map((step) => [step.id, step.count])).toEqual([
      ["blocked", 0],
      ["queued", 1],
      ["author", 2],
      ["verify", 0],
      ["land", 1],
    ]);
    expect(belt[2].states).toEqual({ running: 1, waiting: 1 });
    expect(belt[2]).toMatchObject({ tip: "author: 1 running, 1 waiting", first: "b" });
  });

  test("a token at a block the belt hides counts as queued; landed tokens are not on the belt", () => {
    const belt = beltOf(
      [token("a", "source"), token("c", null, "landed", "landed")],
      drawing,
    );
    expect(belt.find((step) => step.id === "queued").count).toBe(1);
    expect(belt.reduce((sum, step) => sum + step.count, 0)).toBe(1);
  });

  test("blocked tasks lead the belt, and its tooltip names what each waits for", () => {
    const belt = beltOf(
      [
        { ...token("b", null, "blocked", "blocked"), label: "fix x", waitsFor: [{ key: "a", status: "open" }] },
        { ...token("c", null, "blocked", "blocked"), label: "fix y", waitsFor: [] },
      ],
      drawing,
    );
    expect(belt[0]).toMatchObject({
      id: "blocked",
      count: 2,
      states: { blocked: 2 },
      tip: "b fix x: waits for a (open)\nc fix y: waits for another task",
      first: "b",
    });
  });

  test("a step with a backlog of waiting tasks is hot", () => {
    const belt = beltOf(
      [token("a", "author"), token("b", "author"), token("c", "verify")],
      drawing,
    );
    expect(belt.map((step) => step.hot)).toEqual([false, false, true, false, false]);
  });

  test("without a drawing it groups by step name in first-seen order, queued first", () => {
    const belt = beltOf(
      [
        token("a", "review"),
        token("b", null, "waiting", "queue"),
        token("c", "author"),
        token("d", "review"),
      ],
      null,
    );
    expect(belt.map((step) => [step.id, step.count])).toEqual([
      ["blocked", 0],
      ["queued", 1],
      ["review", 2],
      ["author", 1],
    ]);
  });
});

describe("cardOf", () => {
  const production = { blocks: [stat("author", 1), stat("land", 0.5)] };

  test("flow is the landing rate and the hours to clear the waiting tasks at it", () => {
    const tokens = [token("a", "author"), token("b", "author"), token("c", "verify", "running")];
    const card = cardOf(box(tokens), production, POWER, [], drawing);
    expect(card.flow).toEqual({ perHour: 0.5, clearsInHours: 4 });
  });

  test("no flow without a drawing, a landing block or production", () => {
    const tokens = [token("a", "author")];
    expect(cardOf(box(tokens), production, POWER, [], null).flow).toBeNull();
    expect(cardOf(box(tokens), null, POWER, [], drawing).flow).toBeNull();
    const noLanding = { blocks: [block("author", "agent")] };
    expect(cardOf(box(tokens), production, POWER, [], noLanding).flow).toBeNull();
  });

  test("attention counts needs-you and stuck tasks", () => {
    const tokens = [token("a", "author", "waiting", "needs-you")];
    const card = cardOf(box(tokens, { stopped: ["x"], unreachable: "down" }), null, null, [], null);
    expect(card.attention).toMatchObject({ needsYou: 1, stuck: 2 });
  });

  test("the top finding is the line's bottleneck, then hog, then slow check; other lines' are ignored", () => {
    const slow = {
      kind: "slow-check",
      project: "foreman",
      block: "verify",
      p50: 8,
      p90: 9,
      total: 24,
      runs: 3,
      waiting: 0,
    };
    const other = {
      kind: "bottleneck",
      project: "other",
      block: "author",
      waiting: 3,
      perHour: 1,
      clearsInHours: 3,
    };
    const hog = {
      kind: "hog",
      scope: "line",
      name: "foreman",
      project: "foreman",
      pss: 1 << 30,
      share: 0.5,
      brownout: false,
    };
    const waste = { kind: "waste", rung: 1, ended: 5, failed: 5 };
    const top = (findings) => cardOf(box([]), null, null, findings, null).attention.finding;
    expect(top([slow, other, hog, waste])).toContain("holds");
    expect(top([slow, other, waste])).toContain("takes 8 min");
    expect(top([other, waste])).toBeNull();
  });

  test("power is the line's RAM and CPU, and carries no trend", () => {
    const card = cardOf(box([]), null, POWER, [], null);
    expect(card.power).toMatchObject({ text: "10.9 GB", cpu: 315 });
    expect(card.power).not.toHaveProperty("trend");
    expect(cardOf(box([], { project: "none" }), null, POWER, [], null).power).toBeNull();
  });

  test("every project gets one card shape: only busy steps, no zero counts", () => {
    const empty = cardOf(box([]), production, POWER, [], { blocks: [] });
    expect(empty).toMatchObject({ steps: [], flow: null, tasks: 0 });
    const busy = cardOf(box([token("a", "author")]), production, POWER, [], drawing);
    expect(busy.steps.map((step) => [step.id, step.count])).toEqual([["author", 1]]);
  });

  test("a failed drawing has no belt order, so the steps group by step name", () => {
    const card = cardOf(box([token("a", "author")]), null, null, [], { failed: "boom" });
    expect(card.steps.map((step) => step.id)).toEqual(["author"]);
  });
});

describe("lightOf", () => {
  test("alerts win, then a running agent, then waiting tasks, else idle", () => {
    expect(lightOf([token("a", "author", "running")], 1)).toBe("alert");
    expect(lightOf([token("a", "author", "running"), token("b", null)], 0)).toBe("working");
    expect(lightOf([token("b", null)], 0)).toBe("waiting");
    expect(lightOf([], 0)).toBe("idle");
    expect(lightOf([token("b", null)], 0, true)).toBe("unbuilt");
    expect(lightOf([], 2, true)).toBe("alert");
  });
});
