import { describe, expect, test } from "bun:test";
import { type DoctorReading, doctorChecks, doctorLines, doctorPasses } from "./doctor.ts";

const healthy: DoctorReading = {
  config: { file: "/c/config.jsonc", present: true },
  hc: true,
  rungs: [{ enabled: true, author: true }],
  reviewers: 1,
  projects: [{ name: "app", directory: "/b/app", present: true, drawn: true }],
  policy: { mode: "running" },
};

const failing = (reading: DoctorReading) =>
  doctorChecks(reading)
    .filter((check) => !check.ok)
    .map((check) => check.name);

describe("doctor", () => {
  test("a healthy reading passes every check", () => {
    const checks = doctorChecks(healthy);
    expect(doctorPasses(checks)).toBe(true);
    expect(doctorLines(checks).every((line) => line.startsWith("ok"))).toBe(true);
  });

  test("an absent config is ok and says defaults apply", () => {
    const checks = doctorChecks({ ...healthy, config: { file: "/c/x", present: false } });
    expect(checks[0]?.ok).toBe(true);
    expect(checks[0]?.detail).toContain("defaults apply");
  });

  test("a config that fails to parse fails", () => {
    expect(failing({ ...healthy, config: { file: "/c/x", present: true, error: "bad" } })).toEqual([
      "config",
    ]);
  });

  test("unreachable hc fails hc alone: the projects are the policy's", () => {
    expect(failing({ ...healthy, hc: { unread: "no socket" } })).toEqual(["hc"]);
  });

  test("a registered checkout that is gone fails, naming the project", () => {
    const gone = { name: "app", directory: "/b/app", present: false, drawn: true };
    const bad = doctorChecks({ ...healthy, projects: [gone] }).find((c) => !c.ok);
    expect(bad).toMatchObject({ name: "checkout app", project: "app" });
    expect(bad?.fix).toContain("foreman project remove app");
  });

  test("an empty ladder names the commands that fill it", () => {
    const checks = doctorChecks({ ...healthy, rungs: [] });
    expect(checks.find((c) => c.name === "author rung")?.fix).toContain("foreman ladder add");
  });

  test("rungs that are disabled or not authors fail", () => {
    expect(
      failing({
        ...healthy,
        rungs: [
          { enabled: false, author: true },
          { enabled: true, author: false },
        ],
      }),
    ).toEqual(["author rung"]);
  });

  test("no reviewers fails with the add command", () => {
    const checks = doctorChecks({ ...healthy, reviewers: 0 });
    expect(checks.find((c) => !c.ok)?.fix).toBe("foreman reviewers add <model>");
  });

  test("an unreadable registry fails both registry checks", () => {
    expect(failing({ ...healthy, rungs: { unread: "x" }, reviewers: { unread: "x" } })).toEqual([
      "author rung",
      "reviewer",
    ]);
  });

  test("no registered project fails with the add command", () => {
    const checks = doctorChecks({ ...healthy, projects: [] });
    expect(checks.find((c) => !c.ok)?.fix).toBe("foreman project add <checkout>");
  });

  test("an undrawn project fails with the start command", () => {
    const checks = doctorChecks({
      ...healthy,
      projects: [{ name: "app", directory: "/b/app", present: true, drawn: false }],
    });
    const bad = checks.find((c) => !c.ok);
    expect(bad?.name).toBe("pipeline app");
    expect(bad?.fix).toContain("StartFrom");
    expect(bad?.fix).toContain("foreman pipeline save app");
  });

  test("paused and idle policies fail with their own fix", () => {
    const fixOf = (mode: "paused" | "idle") =>
      doctorChecks({ ...healthy, policy: { mode } }).find((c) => !c.ok)?.fix;
    expect(fixOf("paused")).toBe("foreman policy resume");
    expect(fixOf("idle")).toBe("foreman policy set author on");
  });

  test("a paused fleet offers resume, and a check about one project names it", () => {
    const paused = doctorChecks({ ...healthy, policy: { mode: "paused" } }).find((c) => !c.ok);
    expect(paused?.act).toBe("resume");
    const undrawn = doctorChecks({
      ...healthy,
      projects: [{ name: "app", directory: "/b/app", present: true, drawn: false }],
    }).find((c) => !c.ok);
    expect(undrawn).toMatchObject({ project: "app" });
  });

  test("an idle fleet offers nothing: resuming does not turn a step on", () => {
    const idle = doctorChecks({ ...healthy, policy: { mode: "idle" } }).find((c) => !c.ok);
    expect(idle?.act).toBeUndefined();
  });

  test("a failing check prints its fix on the next line", () => {
    const lines = doctorLines(doctorChecks({ ...healthy, reviewers: 0 }));
    const at = lines.findIndex((line) => line.startsWith("FAIL"));
    expect(lines[at + 1]).toContain("fix:");
  });
});
