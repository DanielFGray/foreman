import { describe, expect, test } from "bun:test";
import {
  agentLocation,
  agentRailModel,
  attentionOf,
  agentTooltip,
  agentWorkLabel,
  followAgent,
  stripAgents,
  stripStatus,
} from "./agent-strip.js";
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
  test("uses pane status, core-only children, remote machines, and the deepest live checkout", () => {
    const listed = [{
      address: "t1",
      status: "done",
      since: 120_000,
      pane: "p1",
      pane_name: "Login",
      space: "s1",
      space_name: "foreman",
      tab: "tab-1",
      tab_name: "author",
      pinned: true,
      seq: 7,
    }];
    const entries = stripAgents(boxes, listed, [
      terminal("t1", "/work/app", { labels: { "fm.task": "ts-a" }, argv: ["codex", "-m", "example-model"] }),
      terminal("t2", "/work/app", { parent: "t1", status: "error" }),
      terminal("t3", "/work/app", { foreground: { cwd: "/work/app/api/pkg" }, status: "working" }),
      terminal("t4", "/work/app2"),
      terminal("t5", "/work/app", { program: { key: "shell" } }),
      terminal("t6", "/work/app", { state: "exited" }),
      terminal("remote/t7", "/work/app"),
    ], [{ terminal: "t1", pane: "p1", cwd: "/work/app" }]);
    expect(entries.map(({ terminal, project, machine, status }) => [terminal, project, machine, status])).toEqual([
      ["t1", "app", null, "done"],
      ["t2", "app", null, "blocked"],
      ["t3", "api", null, "working"],
      ["t4", null, null, "idle"],
      ["remote/t7", null, "remote", "idle"],
    ]);
    expect(entries[0]).toMatchObject({
      name: "Login",
      taskTitle: "Fix login",
      model: "example-model",
      since: 120_000,
      spaceName: "foreman",
      tabName: "author",
      pinned: true,
      seq: 7,
    });
    expect(agentLocation(entries[0])).toBe("foreman · author");
    expect(agentWorkLabel(entries[0])).toBe("app · ts-a Fix login");
  });

  test("includes every listed agent regardless of program name and its live child helpers", () => {
    const listed = [
      { address: "c1", pane: "pc1", status: "working", since: 1000, space: "s1", space_name: "app", tab: "tb1", tab_name: "fix" },
      { address: "a1", pane: "pa1", status: "idle", since: 2000, space: "s1", space_name: "app" },
    ];
    const entries = stripAgents(boxes, listed, [
      terminal("c1", "/work/app", { program: { key: "cursor-agent", name: "Cursor" } }),
      terminal("a1", "/work/app", { program: { key: "agy", name: "Antigravity" } }),
      terminal("h1", "/work/app", { parent: "c1", program: { key: "shell", name: "Shell" }, status: "working" }),
      terminal("h2", "/work/app", { parent: "h1", program: { key: "shell", name: "Shell" }, state: "exited" }),
      terminal("u1", "/work/app", { program: { key: "shell", name: "Shell" } }),
    ], []);
    expect(entries.map(({ terminal, program }) => [terminal, program?.key])).toEqual([
      ["c1", "cursor-agent"],
      ["a1", "agy"],
      ["h1", "shell"],
    ]);
    const model = agentRailModel(entries, { sort: "status" });
    expect(model.order).toEqual(["c1", "a1"]);
    expect(model.groups[0].members[0].helpers.map((h) => h.agent.terminal)).toEqual(["h1"]);
    expect(agentTooltip(entries[0], 61_000)).toContain("In status: 1 min");
  });

  test("assigns a remote worker its project when fm.task matches a Factory token", () => {
    const entries = stripAgents(boxes, [], [
      terminal("remote/t8", "/remote/path", { labels: { "fm.task": "ts-a" } }),
      terminal("remote/t9", "/remote/path"),
    ], []);
    expect(entries.map(({ terminal, machine, project }) => [terminal, machine, project])).toEqual([
      ["remote/t8", "remote", "app"],
      ["remote/t9", "remote", null],
    ]);
  });

  test("uses Herdr's seen status for pane agents and treats hidden done as idle", () => {
    expect(stripStatus("done", "idle")).toBe("done");
    expect(stripStatus(null, "done")).toBe("idle");
    expect(stripStatus(null, "error")).toBe("blocked");
    expect(stripStatus(null, "working")).toBe("working");
  });
});

describe("agent rail model", () => {
  test("groups by urgency sections, lifts pinned agents, nests helpers, and emits focusable stepping order", () => {
    const listed = [
      { address: "p1", pane: "pp1", status: "idle", since: 10, space: "s1", space_name: "alpha", pinned: true, seq: 1 },
      { address: "w1", pane: "pw1", status: "working", since: 200, space: "s1", space_name: "alpha", seq: 2 },
      { address: "w2", pane: "pw2", status: "working", since: 500, space: "s2", space_name: "beta", seq: 3 },
      { address: "d1", pane: "pd1", status: "done", since: 300, space: "s2", space_name: "beta", seq: 4 },
      { address: "i1", pane: "pi1", status: "idle", since: 400, space: "s1", space_name: "alpha", seq: 5 },
      { address: "h2", pane: "ph2", status: "working", since: 600, space: "s1", space_name: "alpha", seq: 6 },
    ];
    const entries = stripAgents(boxes, listed, [
      terminal("p1", "/work/app"),
      terminal("w1", "/work/app"),
      terminal("w2", "/work/app"),
      terminal("h1", "/work/app", { parent: "w1", status: "error" }),
      terminal("h2", "/work/app", { parent: "h1", status: "working" }),
      terminal("d1", "/work/app"),
      terminal("i1", "/work/app"),
    ], []);
    const model = agentRailModel(entries, { sort: "status" });
    // w1 bubbles into Needs you because its helper h1 is blocked.
    expect(model.groups.map((g) => [g.id, g.label, g.space, g.members.map((m) => m.agent.terminal)])).toEqual([
      ["pinned", "Pinned", null, ["p1"]],
      ["status-blocked", "Needs you", null, ["w1"]],
      ["status-done", "Done", null, ["d1"]],
      ["status-working", "Working", null, ["w2"]],
      ["status-idle", "Idle", null, ["i1"]],
    ]);
    // Stepping order includes focusable nested helper h2 and excludes pane-less h1.
    expect(model.order).toEqual(["p1", "w1", "h2", "d1", "w2", "i1"]);
    expect(model.count).toBe(7);
    expect(model.needsCount).toBe(1);
    const w1 = model.groups[1].members[0];
    expect(w1.helpers.map((h) => [h.agent.terminal, h.lines])).toEqual([
      ["h1", ["└"]],
      ["h2", ["", "└"]],
    ]);
  });

  test("groups interleaved spaces together and places a pinned child only once", () => {
    const listed = [
      { address: "a1", pane: "pa1", status: "working", space: "s1", space_name: "alpha", seq: 1 },
      { address: "b1", pane: "pb1", status: "idle", space: "s2", space_name: "beta", seq: 2 },
      { address: "c1", pane: "pc1", status: "working", space: "s1", space_name: "alpha", seq: 3 },
      { address: "d1", pane: "pd1", status: "blocked", space: "s2", space_name: "beta", pinned: true, seq: 4 },
    ];
    const entries = stripAgents(boxes, listed, [
      terminal("a1", "/work/app"),
      terminal("b1", "/work/app"),
      terminal("c1", "/work/app"),
      terminal("d1", "/work/app", { parent: "a1" }),
    ], []);
    const model = agentRailModel(entries, { sort: "space" });
    expect(model.groups.map((g) => [g.id, g.label, g.space, g.members.map((m) => m.agent.terminal)])).toEqual([
      ["pinned", "Pinned", null, ["d1"]],
      ["space-s1", "alpha", "s1", ["a1", "c1"]],
      ["space-s2", "beta", "s2", ["b1"]],
    ]);
    expect(model.groups[1].members[0].helpers).toEqual([]);
    expect(model.order).toEqual(["d1", "a1", "c1", "b1"]);
  });

  test("keeps agents() order in space sort and stepping when terminals() arrives in a different order", () => {
    const listed = [
      { address: "x", pane: "px", status: "working", space: "s1", space_name: "alpha", tab: "t1", seq: 1 },
      { address: "y", pane: "py", status: "idle", space: "s1", space_name: "alpha", tab: "t2", seq: 2 },
      { address: "z", pane: "pz", status: "working", space: "s2", space_name: "beta", tab: "t3", seq: 3 },
    ];
    const entries = stripAgents(boxes, listed, [
      terminal("z", "/work/app"),
      terminal("y", "/work/app"),
      terminal("x", "/work/app"),
    ], []);
    const model = agentRailModel(entries, { sort: "space" });
    expect(model.groups.map((g) => [g.id, g.members.map((m) => m.agent.terminal)])).toEqual([
      ["space-s1", ["x", "y"]],
      ["space-s2", ["z"]],
    ]);
    expect(model.order).toEqual(["x", "y", "z"]);
  });

  // Children listed before their parent, a child whose folder is in another
  // checkout, and a child whose parent ended: each keeps its own project and
  // has exactly one placement.
  test("nests live children under their parent whatever their order or checkout", () => {
    const entries = stripAgents(boxes, [], [
      terminal("t3", "/work/app", { parent: "t2" }),
      terminal("t5", "/elsewhere", { parent: "t1" }),
      terminal("t2", "/work/app", { parent: "t1" }),
      terminal("t1", "/work/app"),
      terminal("t4", "/work/app", { parent: "ended" }),
    ], []);
    const model = agentRailModel(entries, { sort: "status" });
    expect(model.groups.map((group) => [
      group.id,
      group.members.map(({ agent, helpers }) => [
        agent.terminal,
        agent.project,
        helpers.map((kid) => [kid.agent.terminal, kid.agent.project, kid.lines]),
      ]),
    ])).toEqual([
      ["status-idle", [
        ["t1", "app", [["t5", null, ["├"]], ["t2", "app", ["└"]], ["t3", "app", ["", "└"]]]],
        ["t4", "app", []],
      ]],
    ]);
    const placed = model.ordered.flatMap(({ agent, helpers }) => [agent, ...helpers.map((kid) => kid.agent)]);
    expect(placed.map((agent) => agent.terminal).sort()).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  });

  test("reads an unlisted terminal's pin from its herdr.pinned label", () => {
    const entries = stripAgents([], [], [
      terminal("t9", "/x", { labels: { "herdr.pinned": "1" } }),
      terminal("t8", "/x", { labels: { "herdr.pinned": "" } }),
    ], []);
    expect(entries.map(({ terminal, pinned }) => [terminal, pinned])).toEqual([["t9", true], ["t8", false]]);
    expect(agentRailModel(entries).groups.map((group) => [group.id, group.members.map((m) => m.agent.terminal)]))
      .toEqual([["pinned", ["t9"]], ["status-idle", ["t8"]]]);
  });

  test("promotes a live child whose parent has ended to a top-level row", () => {
    const entries = stripAgents(boxes, [], [
      terminal("ended", "/work/app", { state: "exited" }),
      terminal("orphan", "/work/app", { parent: "ended" }),
    ], []);
    const model = agentRailModel(entries, { sort: "status" });
    expect(model.groups.map((g) => [g.id, g.label, g.members.map((m) => m.agent.terminal)])).toEqual([
      ["status-idle", "Idle", ["orphan"]],
    ]);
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

test("attention keeps every alert and associates only a task's live terminal", () => {
  const tokens = [{ key: "ts-a", terminal: "t1" }, { key: "ts-b", terminal: "t2" }];
  const alerts = [
    { key: "ts-a", text: "Review", actions: ["accept"] },
    { key: "ts-a", text: "Question", actions: [] },
    { key: "ts-b", text: "Task without rail agent", actions: [] },
    { key: null, text: "Dispatcher stopped", actions: [] },
  ];
  const { tied, other } = attentionOf([{ tokens }], alerts, [{ terminal: "t1" }]);
  expect(tied.get("t1").map((item) => item.alert)).toEqual(alerts.slice(0, 2));
  expect(other.map((item) => item.alert)).toEqual(alerts.slice(2));
  expect(other[0].token).toEqual(tokens[1]);
});
