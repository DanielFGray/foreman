import { describe, expect, test } from "bun:test";
import {
  ageOf,
  fuzzyRank,
  litOf,
  nextEntry,
  projectsOf,
  switcherItems,
  triageOf,
} from "./triage.js";

const names = (ranked) => ranked.map((hit) => hit.item.text);
const items = (...texts) => texts.map((text) => ({ text }));

describe("fuzzyRank", () => {
  test("an empty query keeps every item in its order", () => {
    expect(names(fuzzyRank("", items("b", "a")))).toEqual(["b", "a"]);
    expect(names(fuzzyRank("  ", items("b", "a")))).toEqual(["b", "a"]);
  });

  test("drops items the query is not a subsequence of", () => {
    expect(names(fuzzyRank("abc", items("a-b-c", "acb", "xyz")))).toEqual(["a-b-c"]);
  });

  test("ignores case", () => {
    expect(names(fuzzyRank("CLA", items("claude")))).toEqual(["claude"]);
  });

  test("ranks a prefix over a word start over a middle hit", () => {
    const ranked = fuzzyRank("fac", items("the ofacx", "the factory", "factory"));
    expect(names(ranked)).toEqual(["factory", "the factory", "the ofacx"]);
  });

  test("ranks a contiguous run over scattered letters", () => {
    expect(names(fuzzyRank("fore", items("f-o-r-e", "foreman")))).toEqual(["foreman", "f-o-r-e"]);
  });

  test("every word of the query must match", () => {
    const ranked = fuzzyRank("app claude", items("claude app", "claude web", "app shell"));
    expect(names(ranked)).toEqual(["claude app"]);
  });

  test("keeps the input order between equal scores", () => {
    expect(names(fuzzyRank("a", items("a1", "a2")))).toEqual(["a1", "a2"]);
  });
});

describe("ageOf", () => {
  test("names the time in state in its largest unit, null when unknown", () => {
    expect(ageOf(null, 1000)).toBeNull();
    expect(ageOf(1000 - 30_000, 1000)).toBe("30s");
    expect(ageOf(0, 5 * 60_000)).toBe("5m");
    expect(ageOf(0, 3 * 3_600_000)).toBe("3h");
    expect(ageOf(0, 50 * 3_600_000)).toBe("2d");
    expect(ageOf(2000, 1000)).toBe("0s");
  });
});

const agent = (address, status, extra = {}) => ({
  address,
  status,
  since: null,
  title: `title ${address}`,
  pane_name: null,
  space: "s1",
  space_name: "space one",
  program: { name: "Claude Code" },
  ...extra,
});
const pane = (terminal, tab, extra = {}) => ({
  pane: `p-${terminal}`,
  terminal,
  tab,
  title: `pane ${terminal}`,
  name: null,
  cwd: "/w",
  status: null,
  program: { name: "zsh" },
  ...extra,
});
const space = (id, tabs, extra = {}) => ({
  id,
  name: `space ${id}`,
  branch: null,
  status: null,
  tabs: tabs.map((tab) => ({ id: tab, changed_at: null })),
  ...extra,
});
const task = (key, terminal, extra = {}) => ({
  key,
  label: `label ${key}`,
  project: "app",
  state: "running",
  terminal,
  ...extra,
});
const factory = (...tokens) => ({ boxes: [{ project: "app", tokens }] });
const hands = (byProject, unplaced = []) => ({ byProject: new Map(byProject), unplaced });

describe("projectsOf", () => {
  test("maps each terminal to its project, or the unplaced tile's name", () => {
    const map = projectsOf(
      hands([["app", [{ terminal: "t1" }]]], [{ name: "loose", chips: [{ terminal: "t2" }] }]),
    );
    expect(map.get("t1")).toBe("app");
    expect(map.get("t2")).toBe("loose");
  });
});

describe("switcherItems", () => {
  const build = (over = {}) =>
    switcherItems({
      agents: [agent("t1", "blocked", { since: 5 }), agent("t2", "idle")],
      panes: [pane("t1", "tab1"), pane("t2", "tab1"), pane("t3", "tab1"), pane("t4", "tab2")],
      spaces: [space("s1", ["tab1"], { status: "blocked" }), space("s2", ["tab2"])],
      factory: factory(task("ts-1", "t2")),
      projects: new Map([["t3", "app"]]),
      ...over,
    });

  test("lists tasks, agents, terminals and spaces once each", () => {
    expect(build().map((item) => item.id)).toEqual([
      "task:ts-1",
      "terminal:t1",
      "terminal:t3",
      "terminal:t4",
      "space:s1",
      "space:s2",
    ]);
    expect(build().map((item) => item.kind)).toEqual([
      "task",
      "agent",
      "terminal",
      "terminal",
      "space",
      "space",
    ]);
  });

  test("a task's agent is listed as the task only", () => {
    expect(build().some((item) => item.id === "terminal:t2")).toBe(false);
  });

  test("an agent carries its status, time in state and project", () => {
    const item = build({ projects: new Map([["t1", "app"]]) }).find(
      (one) => one.id === "terminal:t1",
    );
    expect(item).toMatchObject({ status: "blocked", since: 5, project: "app", terminal: "t1" });
    expect(item.text).toContain("title t1");
    expect(item.text).toContain("app");
  });

  test("a shell terminal has no status; a space lights its terminals", () => {
    const list = build();
    expect(list.find((one) => one.id === "terminal:t3").status).toBeNull();
    const first = list.find((one) => one.id === "space:s1");
    expect(first.lights).toEqual(["t1", "t2", "t3"]);
    expect(first.status).toBe("blocked");
  });

  test("a task's status follows its state", () => {
    const status = (state) => build({ factory: factory(task("ts-1", null, { state })) })[0].status;
    expect(status("running")).toBe("working");
    expect(status("blocked")).toBe("blocked");
    expect(status("landed")).toBe("done");
    expect(status("waiting")).toBe("idle");
  });

  test("a pane's own name beats its title", () => {
    const item = build({ panes: [pane("t3", "tab1", { name: "build box" })] }).find(
      (one) => one.id === "terminal:t3",
    );
    expect(item.name).toBe("build box");
  });

  test("a mod pane is no terminal", () => {
    const list = build({ panes: [pane(null, "tab1")] });
    expect(list.filter((one) => one.kind === "terminal")).toEqual([]);
  });
});

describe("litOf", () => {
  test("collects every key and terminal the hits light", () => {
    const hits = [{ item: { lights: ["a", "b"] } }, { item: { lights: ["c"] } }];
    expect([...litOf(hits)].sort()).toEqual(["a", "b", "c"]);
  });
});

describe("triageOf", () => {
  const tokens = [{ key: "ts-1", terminal: "t5" }];
  const alerts = [
    { text: "x", key: "ts-1" },
    { text: "floor", key: null },
  ];

  test("counts blocked agents with the alerts, a token's agent once", () => {
    const triage = triageOf(
      alerts,
      [
        agent("t1", "blocked", { since: 9 }),
        agent("t5", "blocked"),
        agent("t2", "working"),
        agent("t3", "idle"),
        agent("t4", "done"),
      ],
      tokens,
      new Map(),
    );
    expect(triage.need.map((entry) => entry.id)).toEqual(["alert:0", "alert:1", "terminal:t1"]);
    expect(triage.working.map((entry) => entry.id)).toEqual(["terminal:t2"]);
    expect(triage.idle.map((entry) => entry.id)).toEqual(["terminal:t3", "terminal:t4"]);
  });

  test("an entry names its task when its agent is a task's", () => {
    const triage = triageOf([], [agent("t5", "working")], tokens, new Map());
    expect(triage.working[0]).toMatchObject({ key: "ts-1", terminal: "t5" });
  });

  test("an alert on a task points at the task's terminal", () => {
    const triage = triageOf(alerts, [], tokens, new Map());
    expect(triage.need[0]).toMatchObject({ key: "ts-1", terminal: "t5" });
    expect(triage.need[1]).toMatchObject({ key: null, terminal: null });
  });

  test("the longest-waiting blocked agent comes first", () => {
    const triage = triageOf(
      [],
      [agent("t1", "blocked", { since: 200 }), agent("t2", "blocked", { since: 100 })],
      [],
      new Map(),
    );
    expect(triage.need.map((entry) => entry.terminal)).toEqual(["t2", "t1"]);
  });

  test("lights a task by key and terminal", () => {
    const triage = triageOf([], [agent("t5", "working")], tokens, new Map());
    const lit = litOf(triage.working.map((entry) => ({ item: entry })));
    expect([...lit].sort()).toEqual(["t5", "ts-1"]);
  });
});

describe("nextEntry", () => {
  const entry = (id, shows = true) => ({
    id,
    key: shows ? id : null,
    terminal: null,
    lights: [id],
  });
  const list = [entry("a"), entry("b"), entry("c")];

  test("steps to the entry after the current one and wraps", () => {
    expect(nextEntry(list, "a").id).toBe("b");
    expect(nextEntry(list, "c").id).toBe("a");
  });

  test("starts at the first when the current is not in the list", () => {
    expect(nextEntry(list, null).id).toBe("a");
    expect(nextEntry(list, "zzz").id).toBe("a");
  });

  test("skips entries with nothing to show; null when none shows", () => {
    expect(nextEntry([entry("a"), entry("x", false), entry("c")], "a").id).toBe("c");
    expect(nextEntry([entry("x", false)], null)).toBeNull();
    expect(nextEntry([], null)).toBeNull();
  });
});
