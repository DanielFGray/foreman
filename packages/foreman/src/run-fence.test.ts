import { describe, expect, test } from "bun:test";
import type { Run } from "tasks";
import {
  callerRunOf,
  ignoredLine,
  isOpenRun,
  isStaleWrite,
  openRunOf,
  RUN_ENV,
} from "./run-fence.ts";

const run = (id: number, role: Run["role"], open: boolean) => ({ id, role, open }) as Run;

describe("callerRunOf", () => {
  test("reads the run id an agent was launched with", () => {
    expect(callerRunOf({ [RUN_ENV]: "42" })).toEqual({ _tag: "Named", run: 42 });
  });

  test("a caller that sets no run names none", () => {
    expect(callerRunOf({})).toEqual({ _tag: "None" });
  });

  // A bad credential is never an unrestricted caller.
  test("a value that is not a run id is malformed", () => {
    for (const value of ["", "0", "4x", "1x", "-3", "1.5", " 2"]) {
      expect(callerRunOf({ [RUN_ENV]: value })).toEqual({ _tag: "Malformed", value });
    }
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

  test("a run is open only while it is open", () => {
    expect(isOpenRun(runs, 3)).toBe(true);
    expect(isOpenRun(runs, 1)).toBe(false);
    expect(isOpenRun(runs, 9)).toBe(false);
  });
});

describe("ignoredLine", () => {
  test("names the write and the runs, and carries no text of the write", () => {
    expect(ignoredLine("exit", 6, 7)).toBe(
      "foreman: ignored the exit from run 6: the open run is 7",
    );
    expect(ignoredLine("log note", 6, undefined)).toBe(
      "foreman: ignored the log note from run 6: the task has no open run",
    );
  });
});
