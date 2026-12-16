import { describe, expect, test } from "bun:test";
import { followAgent, stripAgents, stripGroups, stripStatus } from "./agent-strip.js";
import { beltOf } from "./card.js";

const boxes = [
  { project: "app", directory: "/work/app", tokens: [{ key: "ts-a", label: "Fix login" }] },
  { project: "api", directory: "/work/app/api", tokens: [] },
];
const terminal = (address, cwd, extra = {}) => ({
  address,
  cwd,
  state: "live",
  program: { key: "codex", name: "Codex" },
  ...extra,
});

describe("agent strip", () => {
  test("uses pane status, core-only children, and the deepest live checkout", () => {
    const listed = [{ address: "t1", status: "done", pane: "p1", pane_name: "Login" }];
    const entries = stripAgents(boxes, listed, [
      terminal("t1", "/work/app", { labels: { "fm.task": "ts-a" }, argv: ["codex", "-m", "example-model"] }),
      terminal("t2", "/work/app", { parent: "t1", status: "error" }),
      terminal("t3", "/work/app", { foreground: { cwd: "/work/app/api/pkg" }, status: "working" }),
      terminal("t4", "/work/app2"),
      terminal("t5", "/work/app", { program: { key: "shell" } }),
      terminal("t6", "/work/app", { state: "exited" }),
      terminal("remote/t7", "/work/app"),
    ], [{ terminal: "t1", pane: "p1", cwd: "/work/app" }]);
    expect(entries.map(({ terminal, project, status }) => [terminal, project, status])).toEqual([
      ["t1", "app", "done"],
      ["t2", "app", "blocked"],
      ["t3", "api", "working"],
      ["t4", null, "idle"],
    ]);
    expect(entries[0]).toMatchObject({ name: "Login", taskTitle: "Fix login", model: "example-model" });
  });

  test("orders live children immediately after the parent within their checkout", () => {
    const entries = stripAgents(boxes, [], [
      terminal("t3", "/work/app", { parent: "t2" }),
      terminal("t5", "/elsewhere", { parent: "t1" }),
      terminal("t2", "/work/app", { parent: "t1" }),
      terminal("t1", "/work/app"),
      terminal("t4", "/work/app", { parent: "ended" }),
    ], []);
    expect(stripGroups(boxes, entries).map(({ project, members }) => [
      project, members.map(({ terminal, child }) => [terminal, child]),
    ])).toEqual([
      [null, [["t5", false]]],
      ["app", [["t1", false], ["t2", true], ["t3", true], ["t4", false]]],
    ]);
  });

  test("uses Herdr's seen status for pane agents and treats hidden done as idle", () => {
    expect(stripStatus("done", "idle")).toBe("done");
    expect(stripStatus(null, "done")).toBe("idle");
    expect(stripStatus(null, "error")).toBe("blocked");
    expect(stripStatus(null, "working")).toBe("working");
  });
});

describe("focus zoom", () => {
  const app = { terminal: "t1", project: "app", taskKey: null };
  const api = { terminal: "t2", project: "api", taskKey: "ts-b" };

  test("follows even without a task and keeps zoom when a shell takes focus", () => {
    const start = followAgent({ observed: null, target: null }, app);
    expect(start.target).toBe("t1");
    expect(followAgent(start, undefined)).toEqual({ observed: null, target: "t1" });
    expect(followAgent(start, api).target).toBe("t2");
    expect(followAgent(start, { terminal: "t3", project: null }).target).toBeNull();
  });

  test("stays dismissed on redraw and follows a later focus change", () => {
    const dismissed = { ...followAgent({ observed: null, target: null }, app), target: null };
    expect(followAgent(dismissed, app)).toBe(dismissed);
    expect(followAgent(followAgent(dismissed, undefined), app).target).toBe("t1");
  });

  test("highlights the focused task behind another task in its belt step", () => {
    const tokens = ["ts-a", "ts-b"].map((key) => ({ key, node: "author", lane: "authoring", state: "running" }));
    expect(beltOf(tokens, null, "ts-b").find((step) => step.id === "author")).toMatchObject({
      first: "ts-a", focused: "ts-b", count: 2,
    });
    expect(beltOf(tokens, null, null).some((step) => step.focused)).toBe(false);
  });
});
