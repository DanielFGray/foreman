import { describe, expect, test } from "@effect/vitest";
import { Option, Schema as S } from "effect";
import { EMPTY_FLEET } from "./dispatcher/index.ts";
import { Policy } from "./policy.ts";
import { publishedOf } from "./published.ts";
import type { Published, PublishedPlacement } from "./published-schema.ts";
import { slotStalls, stageStalls } from "./stalls.ts";

const at = (
  key: string,
  stage: PublishedPlacement["stage"],
  more: Partial<Pick<PublishedPlacement, "state" | "step" | "handedBy">> = {},
): PublishedPlacement => ({
  key,
  label: key,
  project: "app",
  parent: null,
  node: stage ?? "park",
  stands: stage ?? "park",
  via: null,
  state: more.state ?? "waiting",
  gates: [],
  column: "queue",
  stage,
  handedBy: more.handedBy ?? null,
  step: more.step ?? null,
  url: null,
  pr: null,
  terminal: null,
  startedAt: null,
  runs: [],
});

const NO_POWER = { _tag: "no-power", accounts: ["acct-a"], freeAt: "2026-12-19T03:00:00.000Z" };
const IDLE = { _tag: "no-input", waiting: 0, why: null } as const;

describe("stageStalls", () => {
  test("a stage with nothing at it has no input", () => {
    expect(stageStalls([])).toEqual({
      queue: IDLE,
      author: IDLE,
      review: IDLE,
      proof: IDLE,
      landing: IDLE,
    });
  });

  test("one working block makes its stage work, whatever another block of it waits on", () => {
    const stalls = stageStalls([
      at("ts-a", "author", { state: "running" }),
      at("ts-b", "author", { step: { _tag: "no-power", accounts: ["acct-a"], freeAt: null } }),
    ]);
    expect(stalls.author).toEqual({ _tag: "working" });
  });

  test("tasks on two blocks waiting on accounts name every account and the first return", () => {
    const stalls = stageStalls([
      at("ts-a", "review", {
        step: { _tag: "no-power", accounts: ["acct-a"], freeAt: "2026-12-19T05:00:00.000Z" },
      }),
      at("ts-b", "review", { step: { _tag: "no-power", accounts: ["acct-b"], freeAt: null } }),
      at("ts-c", "review", {
        step: { _tag: "no-power", accounts: ["acct-a"], freeAt: "2026-12-19T03:00:00.000Z" },
      }),
    ]);
    expect(stalls.review).toEqual({
      _tag: "no-power",
      accounts: ["acct-a", "acct-b"],
      freeAt: "2026-12-19T03:00:00.000Z",
    });
  });

  test("a check the plan runs makes proof work, and a landing it moves makes landing work", () => {
    const stalls = stageStalls([
      at("ts-a", "proof", { step: { _tag: "moves" }, handedBy: "author" }),
      at("ts-b", "landing", { step: { _tag: "moves" }, handedBy: "review" }),
    ]);
    expect(stalls.proof).toEqual({ _tag: "working" });
    expect(stalls.landing).toEqual({ _tag: "working" });
  });

  test("a held landing has no input, and the review that handed it on is output-full", () => {
    const stalls = stageStalls([
      at("ts-a", "landing", {
        step: { _tag: "held", why: "the checkout has uncommitted changes" },
        handedBy: "review",
      }),
    ]);
    expect(stalls.landing).toEqual({
      _tag: "no-input",
      waiting: 1,
      why: "the checkout has uncommitted changes",
    });
    expect(stalls.review).toEqual({ _tag: "output-full", waitsOn: "landing" });
    // The author handed the task to review, not to the landing.
    expect(stalls.author).toEqual(IDLE);
  });

  test("a stage is output-full on whichever stage it handed work to, whatever the display order", () => {
    const held = { _tag: "held", why: "no free slot" } as const;
    const stalls = stageStalls([
      at("ts-a", "review", { step: held, handedBy: "proof" }),
      at("ts-b", "proof", { step: held, handedBy: "landing" }),
    ]);
    expect(stalls.proof).toEqual({ _tag: "output-full", waitsOn: "review" });
    expect(stalls.landing).toEqual({ _tag: "output-full", waitsOn: "proof" });
  });

  test("a task held at a block no stage handed it to, or one of the handing stage, fills no stage", () => {
    const held = { _tag: "held", why: "no free slot" } as const;
    const stalls = stageStalls([
      at("ts-a", "author", { step: held }),
      at("ts-b", "author", { step: held, handedBy: "author" }),
    ]);
    expect(stalls.review).toEqual(IDLE);
    expect(stalls.proof).toEqual(IDLE);
    expect(stalls.author).toEqual({ _tag: "no-input", waiting: 2, why: "no free slot" });
  });

  test("a review backlog leaves the author stage output-full", () => {
    const stalls = stageStalls([
      at("ts-a", "review", {
        step: { _tag: "held", why: "no free slot" },
        handedBy: "author",
      }),
    ]);
    expect(stalls.author).toEqual({ _tag: "output-full", waitsOn: "review" });
    expect(stalls.review).toEqual({ _tag: "no-input", waiting: 1, why: "no free slot" });
  });

  test("the queue works when the plan starts a task it handed on, and is output-full when none starts", () => {
    expect(
      stageStalls([at("ts-a", "author", { step: { _tag: "moves" }, handedBy: "queue" })]).queue,
    ).toEqual({
      _tag: "working",
    });
    expect(
      stageStalls([
        at("ts-a", "author", {
          step: { _tag: "held", why: "the fleet is paused" },
          handedBy: "queue",
        }),
      ]).queue,
    ).toEqual({ _tag: "output-full", waitsOn: "author" });
    // A ready task the plan was not offered (no work-queue entry) is no input.
    expect(stageStalls([at("ts-a", "author", { handedBy: "queue" })]).queue).toEqual(IDLE);
  });

  test("a stage on break says no power before it says its output is full", () => {
    const stalls = stageStalls([
      at("ts-a", "author", { step: NO_POWER as PublishedPlacement["step"] }),
      at("ts-b", "review", {
        step: { _tag: "held", why: "no free slot" },
        handedBy: "author",
      }),
    ]);
    expect(stalls.author).toEqual(NO_POWER);
  });
});

describe("slotStalls", () => {
  const reading = (slots: number, more: Partial<Pick<Published, "agents" | "placements">>) => ({
    ...publishedOf(EMPTY_FLEET, Option.none()),
    policy: S.decodeSync(Policy)({ slots }),
    ...more,
  });

  test("live agents hold slots first, then the agents the plan starts; the rest are free", () => {
    const slots = slotStalls(
      reading(3, {
        agents: [{ task: "ts-a", role: "author" }],
        placements: [
          at("ts-b", "review", { step: { _tag: "moves" } }),
          at("ts-c", "author", { step: NO_POWER as PublishedPlacement["step"] }),
          // A check holds no slot.
          at("ts-d", "proof", { step: { _tag: "moves" } }),
        ],
      }),
    );
    expect(slots).toEqual([
      { task: "ts-a", stall: { _tag: "working" } },
      { task: "ts-b", stall: { _tag: "working" } },
      { task: null, stall: NO_POWER },
    ]);
  });

  test("a free slot with no agent step waiting has no input", () => {
    expect(slotStalls(reading(1, {}))).toEqual([{ task: null, stall: IDLE }]);
  });

  test("a fleet over its limit shows a slot for every live agent", () => {
    const slots = slotStalls(
      reading(1, {
        agents: [
          { task: "ts-a", role: "author" },
          { task: "ts-a", role: "review" },
        ],
      }),
    );
    expect(slots.map((slot) => slot.task)).toEqual(["ts-a", "ts-a"]);
  });
});
