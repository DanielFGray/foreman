import { describe, expect, test } from "@effect/vitest";
import { drainedOf, underWay } from "./drain.ts";
import { EMPTY_FLEET } from "./index.ts";
import { DEFAULT_POLICY } from "../policy.ts";
import { active, task, worker } from "./test-fixtures.ts";

const state = (over: Partial<Parameters<typeof drainedOf>[0]> = {}) => ({
  ...EMPTY_FLEET,
  policy: {
    ...DEFAULT_POLICY,
    projects: { app: { checkout: "/work/app", removing: true } },
  },
  projects: [
    { name: "app", directory: "/work/app", verify: undefined, preview: undefined, removing: true },
  ],
  ...over,
});

describe("drainedOf", () => {
  test("a draining project with nothing under way is drained", () => {
    expect(drainedOf(state())).toEqual(["app"]);
  });

  test("a claimed task keeps it", () => {
    const claimed = { ...task("ts-1", [], "in_progress"), project: "app" };
    expect(drainedOf(state({ working: [active(claimed, worker("working", "ts-1"))] }))).toEqual([]);
  });

  test("a worker standing in its checkout keeps it, even with no task", () => {
    const stray = { ...worker("working", "ts-gone"), repository: "/work/app" };
    expect(drainedOf(state({ workers: [stray] }))).toEqual([]);
    expect(underWay(state({ workers: [stray] }), "app").workers).toEqual([stray]);
  });

  test("a project that is not draining is never drained", () => {
    expect(
      drainedOf(
        state({ policy: { ...DEFAULT_POLICY, projects: { app: { checkout: "/work/app" } } } }),
      ),
    ).toEqual([]);
  });

  test("a project the reading did not answer for is not drained", () => {
    expect(drainedOf(state({ projects: [] }))).toEqual([]);
  });

  test("a project whose checkout is missing is drained: nothing there to wait for", () => {
    expect(
      drainedOf(
        state({
          projects: [],
          held: [{ project: "app", reason: "missing", detail: "gone" }],
        }),
      ),
    ).toEqual(["app"]);
  });
});
