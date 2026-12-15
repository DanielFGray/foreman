import { describe, expect, test } from "bun:test";
import { INTAKE, intakeLaunch, intakePlan, intakePrompt, workersOf } from "./hc.ts";
import { intakeSeatOf } from "./intake-command.ts";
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
