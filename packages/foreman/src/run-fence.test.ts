import { describe, expect, test } from "bun:test";
import type { Run } from "tasks";
import { callerRunOf, isStaleWrite, latestRunOf, openRunOf, RUN_ENV } from "./run-fence.ts";

const run = (id: number, role: Run["role"], open: boolean) => ({ id, role, open }) as Run;

describe("callerRunOf", () => {
  test("reads the run id an agent was launched with", () => {
    expect(callerRunOf({ [RUN_ENV]: "42" })).toBe(42);
  });

  test("a caller that names no run, or names something that is not a run id, names none", () => {
    expect(callerRunOf({})).toBeUndefined();
    expect(callerRunOf({ [RUN_ENV]: "" })).toBeUndefined();
    expect(callerRunOf({ [RUN_ENV]: "0" })).toBeUndefined();
    expect(callerRunOf({ [RUN_ENV]: "4x" })).toBeUndefined();
  });
});

describe("isStaleWrite", () => {
  test("a write from the task's current run applies", () => {
    expect(isStaleWrite(7, 7)).toBe(false);
  });

  test("a write from a run that is no longer current changes nothing", () => {
    expect(isStaleWrite(6, 7)).toBe(true);
  });

  test("a write from a run whose successor is absent changes nothing", () => {
    expect(isStaleWrite(6, undefined)).toBe(true);
  });

  test("a caller that names no run is never stale", () => {
    expect(isStaleWrite(undefined, 7)).toBe(false);
    expect(isStaleWrite(undefined, undefined)).toBe(false);
  });
});

describe("run lookups by role", () => {
  // Runs in id order, as the store lists them: a requeued author's run is
  // closed and a newer author run is open.
  const runs = [run(1, "author", false), run(2, "review", false), run(3, "author", true)];

  test("the open run of a role is its newest open run", () => {
    expect(openRunOf(runs, "author")).toBe(3);
    expect(openRunOf(runs, "review")).toBeUndefined();
  });

  test("the latest run of a role is its newest run, open or closed", () => {
    expect(latestRunOf(runs, "author")).toBe(3);
    expect(latestRunOf(runs, "review")).toBe(2);
  });
});
