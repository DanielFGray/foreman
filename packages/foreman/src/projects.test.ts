import { describe, expect, test } from "@effect/vitest";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import { projectOf, projectSet } from "./projects.ts";

describe("projectOf", () => {
  test("names the project from its git common directory, so a linked worktree gets its checkout's name", () => {
    expect(projectOf("/build/foo/.git")).toBe("foo");
    expect(projectOf("/home/me/build/foo/.git")).toBe("foo");
  });
});

describe("projectSet", () => {
  const policy = (projects: Policy["projects"]) => ({ projects });

  test("lists the registered projects by name, whether or not a space is open", () => {
    expect(
      projectSet(
        policy({
          prog: { checkout: "/build/prog", removing: true },
          foreman: { checkout: "/build/foreman" },
        }),
      ),
    ).toEqual([
      { name: "foreman", directory: "/build/foreman", removing: false },
      // Draining: it stays in the set so its work finishes, and takes no new work.
      { name: "prog", directory: "/build/prog", removing: true },
    ]);
  });

  test("leaves out an entry with no checkout, which holds settings of an unregistered project", () => {
    expect(projectSet(policy({ foreman: { tracker: "github" } }))).toEqual([]);
  });

  test("is empty for the default policy", () => {
    expect(projectSet(DEFAULT_POLICY)).toEqual([]);
  });
});
