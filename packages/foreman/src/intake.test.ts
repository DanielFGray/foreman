import { describe, expect, it, test } from "@effect/vitest";
import { INTAKE, intakeLaunch, intakePlan, intakePrompt, workersOf } from "./hc.ts";
import { heldDetail, intakeSeatOf, startSeat } from "./intake-command.ts";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { DEFAULT_PACE, type Quota, type Usage } from "./quota.ts";
import type { Ladder } from "./ladder.ts";
import { unread } from "./account.ts";

const terminal = (address: string, labels: Record<string, string>, state = "live") => ({
  address,
  cwd: "/build/proj",
  state,
  labels,
});

describe("intakePlan", () => {
  test("sends the words into the project's live intake terminal", () => {
    const open = [
      terminal("t1", { [INTAKE]: "other" }),
      terminal("t2", { [INTAKE]: "proj", "herdr.space": "s1" }),
    ];
    expect(intakePlan(open, "proj", "/build/proj")).toEqual({ _tag: "send", address: "t2" });
  });

  test("starts a new terminal when the project's intake has finished", () => {
    const open = [terminal("t2", { [INTAKE]: "proj" }, "finished")];
    expect(intakePlan(open, "proj", "/build/proj")._tag).toBe("start");
  });

  test("labels a new terminal for the project's space and never as a worker", () => {
    const open = [terminal("t3", { "herdr.space": "space-9" })];
    const plan = intakePlan(open, "proj", "/build/proj");
    if (plan._tag !== "start") throw new Error("expected a start");
    expect(plan.labels).toEqual({
      [INTAKE]: "proj",
      "herdr.space": "space-9",
      "herdr.tab": "fm-intake-proj",
    });
    expect(Object.keys(plan.labels)).not.toContain("fm.fleet");
    expect(Object.keys(plan.labels)).not.toContain("fm.task");
  });

  test("the roster reads an intake terminal as no worker", () => {
    const open = [{ ...terminal("t2", { [INTAKE]: "proj" }), created_ms: 1 }];
    expect(workersOf(open)).toEqual([]);
  });
});

describe("intakePrompt", () => {
  test("is the instructions alone when the operator said nothing", () => {
    expect(intakePrompt("Be an intake agent.", "  ")).toBe("Be an intake agent.");
  });
  test("follows the instructions with the operator's words", () => {
    expect(intakePrompt("Be an intake agent.", "add dark mode")).toBe(
      "Be an intake agent.\n\nThe operator says:\n\nadd dark mode",
    );
  });
});

const seat = (
  name: string,
  harness: string,
  model: string,
  extra: Partial<Ladder[number]> = {},
) => ({
  name,
  harness,
  model,
  level: 0,
  enabled: true,
  author: true,
  unmetered: false,
  spends: unread("unread", "a placeholder the registry replaces", false),
  ...extra,
});

describe("intakeLaunch", () => {
  test("starts a codex seat with its model and thinking level, not claude", () => {
    const launch = intakeLaunch(
      { ...seat("sol", "codex", "gpt-6.1-sol"), thinking: "high" },
      "/build/proj",
      "Be an intake agent.",
    );
    expect(launch.argv).toEqual([
      "codex",
      "--no-daemon",
      "--model",
      "gpt-6.1-sol",
      "-c",
      "model_reasoning_effort=high",
      "Be an intake agent.",
    ]);
  });

  test("starts an opencode seat with its model in the opencode config", () => {
    const launch = intakeLaunch(
      seat("mimo", "opencode", "opencode/mimo-v2.6-flash-free"),
      "/build/proj",
      "Be an intake agent.",
    );
    expect(launch.argv[0]).toBe("opencode");
    expect(launch.argv.at(-1)).toBe("Be an intake agent.");
    const config = JSON.parse(launch.env["OPENCODE_CONFIG_CONTENT"] ?? "{}");
    expect(config.model).toBe("opencode/mimo-v2.6-flash-free");
  });
});

describe("intakeSeatOf", () => {
  const ladder: Ladder = [
    seat("sol", "codex", "gpt-6.1-sol"),
    seat("retired", "codex", "gpt-5", { enabled: false }),
  ];

  test("is the rung the policy names, from the ladder", () => {
    expect(intakeSeatOf(ladder, "sol", "proj")).toMatchObject({ name: "sol", harness: "codex" });
  });

  test("refuses with the command that sets a rung when none is named", () => {
    expect(intakeSeatOf(ladder, undefined, "proj")).toContain("foreman policy intake <rung>");
  });

  test("refuses a rung the ladder does not hold", () => {
    expect(intakeSeatOf(ladder, "gone", "proj")).toBe("intake rung gone is not in the ladder");
  });

  test("refuses a disabled rung", () => {
    expect(intakeSeatOf(ladder, "retired", "proj")).toContain("is disabled");
  });
});

describe("the intake seat is checked before a new agent starts", () => {
  const sol = seat("sol", "codex", "gpt-6.1-sol");
  const now = new Date("2026-12-15T00:00:00Z");
  const soon = new Date("2026-12-16T00:00:00Z");
  const spentUsage: Usage = {
    account: "openai subscription",
    plan: undefined,
    allowances: [{ window: "monthly", usedPercent: 100, resetsAt: soon, minutes: 43200 }],
  };
  // 43% of a week used with 40% of it elapsed: ahead of its clock, so on break.
  const onBreakUsage: Usage = {
    account: "openai subscription",
    plan: undefined,
    allowances: [
      {
        window: "weekly",
        usedPercent: 43,
        resetsAt: new Date(now.getTime() + 0.6 * 7 * 24 * 3600 * 1000),
        minutes: 10080,
      },
    ],
  };
  const roomUsage: Usage = {
    account: "openai subscription",
    plan: undefined,
    allowances: [{ window: "weekly", usedPercent: 5, resetsAt: soon, minutes: 10080 }],
  };

  test("a spent account holds the seat", () => {
    expect(heldDetail(spentUsage, sol, now, DEFAULT_PACE)).toBe(
      "openai subscription has no allowance left, so sol cannot start intake",
    );
  });

  test("an account on break holds the seat and names the break", () => {
    expect(heldDetail(onBreakUsage, sol, now, DEFAULT_PACE)).toContain(
      "openai subscription is on break until",
    );
  });

  test("an account with room does not hold the seat", () => {
    expect(heldDetail(roomUsage, sol, now, DEFAULT_PACE)).toBeUndefined();
  });

  const quotaReading = (usage: Usage) =>
    ({ usage: () => Effect.succeed(usage) }) as unknown as Quota["Service"];
  const atFixtureTime = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now.getTime());
      return yield* effect;
    }).pipe(Effect.provide(TestClock.layer()));

  it.live("starting refuses a spent seat with the reason", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        atFixtureTime(
          startSeat([sol], quotaReading(spentUsage), () => DEFAULT_PACE, "sol", "proj"),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("has no allowance left");
    }),
  );

  it.live("starting refuses a seat on break with the reason", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        atFixtureTime(
          startSeat([sol], quotaReading(onBreakUsage), () => DEFAULT_PACE, "sol", "proj"),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("is on break until");
    }),
  );

  it.live("starting permits the seat after its break ends", () =>
    Effect.gen(function* () {
      const result = Effect.gen(function* () {
        yield* TestClock.setTime(now.getTime() + 24 * 60 * 60 * 1000);
        return yield* startSeat(
          [sol],
          quotaReading(onBreakUsage),
          () => DEFAULT_PACE,
          "sol",
          "proj",
        );
      }).pipe(Effect.provide(TestClock.layer()));
      expect(yield* result).toMatchObject({ name: "sol" });
    }),
  );

  it.live("starting refuses an unresolved rung", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        atFixtureTime(
          startSeat([sol], quotaReading(roomUsage), () => DEFAULT_PACE, "gone", "proj"),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("is not in the ladder");
    }),
  );

  it.live("starting returns the seat when its account has room", () =>
    Effect.gen(function* () {
      expect(
        yield* atFixtureTime(
          startSeat([sol], quotaReading(roomUsage), () => DEFAULT_PACE, "sol", "proj"),
        ),
      ).toMatchObject({ name: "sol", harness: "codex" });
    }),
  );
});
