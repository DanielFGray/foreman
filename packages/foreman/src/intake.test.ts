import { describe, expect, test } from "bun:test";
import { INTAKE, intakePlan, intakePrompt, workersOf } from "./hc.ts";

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
