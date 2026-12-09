import { describe, expect, test } from "bun:test";
import {
  alertMarksOf,
  BELT_MAX,
  beltsOf,
  beltSlots,
  blockStatsOf,
  floorOf,
  handsOf,
  needsYouOf,
  startCommand,
  agentAt,
  starvedAt,
  RIDE_SPEED,
  ridePath,
  placeOf,
} from "./floor.js";

const box = (project, column, row, tokens = [], extra = {}) => ({
  project,
  column,
  row,
  outside: false,
  holds: [],
  stopped: [],
  unreachable: null,
  tokens,
  ...extra,
});
const token = { key: "t", lane: "queue" };

describe("alertMarksOf", () => {
  const alert = (scope, key, project) => ({ scope, key, project, text: "t", detail: null });

  test("a task alert marks its token, and a line alert marks its project's line", () => {
    const marks = alertMarksOf([
      alert("task", "ts-a", "app"),
      alert("task", "ts-a", "app"),
      alert("line", null, "app"),
      alert("line", "web", "web"),
    ]);
    expect(marks.tasks.get("ts-a")).toHaveLength(2);
    expect(marks.lines.get("app")).toHaveLength(1);
    expect(marks.lines.get("web")).toHaveLength(1);
  });

  test("a floor alert marks nothing, and a line alert with no project is dropped", () => {
    const marks = alertMarksOf([alert("floor", null, null), alert("line", null, null)]);
    expect(marks.tasks.size).toBe(0);
    expect(marks.lines.size).toBe(0);
  });
});

describe("floorOf", () => {
  test("orders the busy lines by column then row, and lists the idle projects by name", () => {
    const floor = floorOf({
      boxes: [
        box("late", 1, 0, [token]),
        box("quiet", 0, 2),
        box("second", 0, 1, [token]),
        box("first", 0, 0, [token]),
        box("broken", 0, 3, [], { stopped: ["no pipeline"] }),
      ],
      links: [],
    });
    expect(floor.lines.map((line) => line.box.project)).toEqual([
      "first",
      "second",
      "broken",
      "late",
    ]);
    expect(floor.idle).toEqual(["quiet"]);
  });

  test("names on each line the projects it waits for", () => {
    const floor = floorOf({
      boxes: [box("lib", 0, 0, [token]), box("app", 1, 0, [token])],
      links: [{ from: "app", to: "lib", count: 3 }],
    });
    expect(floor.lines.map((line) => line.waitsFor)).toEqual([[], [{ project: "lib", count: 3 }]]);
  });
});

describe("agentAt", () => {
  const at = (key, terminal) => ({ key, terminal });
  test("names the one task with an agent at a block, and none when there are none or several", () => {
    expect(agentAt([at("a", null), at("b", "t7")])?.key).toBe("b");
    expect(agentAt([at("a", null)])).toBeNull();
    expect(agentAt([at("a", "t7"), at("b", "t8")])).toBeNull();
  });
});

const block = (id, kind, extra = {}) => ({ id, kind, x: 0, y: 0, w: 100, h: 40, ...extra });
const placed = (node, state, lane = "active") => ({ node, state, lane });
const stat = (node, perHour) => ({ project: "p", node, passed: 1, perHour });
const flags = (stats) => [...stats.values()].map((s) => s.bottleneck);

describe("blockStatsOf", () => {
  test("a composite sums the rates of the blocks it covers", () => {
    const drawing = {
      blocks: [block("c", "composite", { covers: ["c/a", "c/b"] }), block("x", "agent")],
    };
    const stats = blockStatsOf(
      drawing,
      [],
      [stat("c/a", 1), stat("c/b", 2), stat("c", 0.5), stat("x", 4)],
    );
    expect(stats.get("c").perHour).toBe(3.5);
    expect(stats.get("x").perHour).toBe(4);
  });

  test("a block carries the run time of its own runs, not its composite's", () => {
    const drawing = { blocks: [block("c", "composite", { covers: ["c/a"] }), block("x", "agent")] };
    const time = { p50: 8, p90: 14, total: 24, coverage: { covered: 3, of: 3 } };
    const stats = blockStatsOf(drawing, [], [{ ...stat("x", 1), time }, { ...stat("c/a", 1), time }]);
    expect(stats.get("x").time).toEqual(time);
    expect(stats.get("c").time).toBeNull();
  });

  test("only waiting tokens count as waiting, including those inside a composite", () => {
    const drawing = { blocks: [block("c", "composite", { covers: ["c/a"] })] };
    const tokens = [placed("c/a", "waiting"), placed("c", "running"), placed("c", "waiting")];
    expect(blockStatsOf(drawing, tokens, []).get("c").waiting).toBe(2);
  });

  test("rate zero beats any finite load", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "check")] };
    const tokens = [placed("a", "waiting"), placed("a", "waiting"), placed("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 0.1)]))).toEqual([false, true]);
  });

  test("larger queue per rate wins", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "agent")] };
    const tokens = [placed("a", "waiting"), placed("b", "waiting"), placed("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 1), stat("b", 1)]))).toEqual([
      false,
      true,
    ]);
  });

  test("blocks that do no work through runs never win", () => {
    const drawing = {
      blocks: [block("g", "gate"), block("r", "router"), block("l", "land"), block("a", "agent")],
    };
    const tokens = [
      placed("g", "waiting"),
      placed("r", "waiting"),
      placed("l", "waiting"),
      placed("a", "waiting"),
    ];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 100)]))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  test("a tie goes to the earlier block", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "agent")] };
    const tokens = [placed("a", "waiting"), placed("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 1), stat("b", 1)]))).toEqual([
      true,
      false,
    ]);
  });

  test("nothing waiting means no bottleneck", () => {
    const drawing = { blocks: [block("a", "agent")] };
    expect(flags(blockStatsOf(drawing, [placed("a", "running")], [stat("a", 0)]))).toEqual([false]);
  });
});

describe("beltSlots", () => {
  test("lines tokens up back from the block's end of a straight wire, nearest first", () => {
    const slots = beltSlots(
      [
        [0, 10],
        [100, 10],
      ],
      3,
    );
    expect(slots.map((slot) => slot.y)).toEqual([10, 10, 10]);
    expect(slots[0].x).toBeGreaterThan(slots[1].x);
    expect(slots[1].x).toBeGreaterThan(slots[2].x);
    expect(slots[0].x).toBeLessThan(100);
    expect(slots[0].x - slots[1].x).toBe(15);
  });

  test("turns corners: the line follows the wire back past a bend", () => {
    // 10px of wire into the block, then a bend: the third token is round the corner.
    const slots = beltSlots(
      [
        [0, 0],
        [0, 100],
        [10, 100],
      ],
      3,
    );
    expect(slots[0].y).toBe(100);
    expect(slots[2].x).toBe(0);
    expect(slots[2].y).toBeLessThan(100);
  });

  test("keeps a short wire's tokens on it", () => {
    const slots = beltSlots(
      [
        [0, 0],
        [20, 0],
      ],
      4,
    );
    expect(slots.every((slot) => slot.x >= 0 && slot.x <= 20)).toBe(true);
  });
});

describe("beltsOf", () => {
  const drawing = {
    blocks: [
      { id: "gate", kind: "gate" },
      { id: "comp", kind: "composite", covers: ["inner"] },
    ],
    wires: [
      {
        from: "author",
        port: "exit:done",
        to: "gate",
        points: [
          [0, 0],
          [50, 0],
        ],
      },
      {
        from: "src",
        port: "next",
        to: "inner",
        points: [
          [0, 9],
          [50, 9],
        ],
      },
    ],
  };
  const at = (key, node, via, state = "waiting") => ({ key, node, via, state, lane: "review" });
  const arrived = { from: "author", port: "exit:done" };

  test("queues waiting tokens on the wire they arrived by; the rest stay in rows", () => {
    const tokens = [
      at("a", "gate", arrived),
      at("b", "gate", arrived, "running"),
      at("c", "gate", null),
    ];
    const { belts, rows } = beltsOf(drawing, tokens);
    expect(belts).toEqual([
      { block: "gate", wire: drawing.wires[0], tokens: [tokens[0]], more: 0 },
    ]);
    expect(rows.get("gate")).toEqual([tokens[1], tokens[2]]);
  });

  test("shows at most four on a belt and counts the rest", () => {
    const tokens = Array.from({ length: BELT_MAX + 3 }, (_, k) => at(`t${k}`, "gate", arrived));
    const [belt] = beltsOf(drawing, tokens).belts;
    expect(belt.tokens).toEqual(tokens.slice(0, BELT_MAX));
    expect(belt.more).toBe(3);
  });

  test("a wire into a block a composite covers feeds the composite", () => {
    const tokens = [at("a", "inner", { from: "src", port: "next" })];
    expect(beltsOf(drawing, tokens).belts.map((belt) => belt.block)).toEqual(["comp"]);
  });

  test("a token whose wire the drawing lacks stays in its block's row", () => {
    const tokens = [at("a", "gate", { from: "gone", port: "next" })];
    const { belts, rows } = beltsOf(drawing, tokens);
    expect(belts).toEqual([]);
    expect(rows.get("gate")).toEqual(tokens);
  });
});

describe("starvedAt", () => {
  const starved = [
    { node: "c/author", accounts: ["openai"] },
    { node: "review", accounts: ["claude"] },
  ];

  test("a block inside a composite tags the composite that covers it", () => {
    expect(starvedAt(starved, { id: "c", covers: ["c/author"] })).toEqual(["openai"]);
  });

  test("a block tags itself, and a block no entry names is not tagged", () => {
    expect(starvedAt(starved, { id: "review" })).toEqual(["claude"]);
    expect(starvedAt(starved, { id: "author" })).toEqual([]);
  });
});

describe("ridePath", () => {
  const wire = [
    [0, 0],
    [100, 0],
    [100, 50],
    [160, 50],
  ];

  test("a token rides from the wire's start through its corners to the slot", () => {
    const steps = ridePath(wire, [-20, 0], [140, 50]);
    expect(steps.map(({ x, y }) => [x, y])).toEqual([
      [0, 0],
      [100, 0],
      [100, 50],
      [140, 50],
    ]);
  });

  test("a slot on the first leg passes no corner", () => {
    const steps = ridePath(wire, [-20, 0], [60, 0]);
    expect(steps.map(({ x, y }) => [x, y])).toEqual([
      [0, 0],
      [60, 0],
    ]);
  });

  test("a slot at a corner is reached once", () => {
    const steps = ridePath(wire, [-20, 0], [100, 50]);
    expect(steps.map(({ x, y }) => [x, y])).toEqual([
      [0, 0],
      [100, 0],
      [100, 50],
    ]);
  });

  test("every segment takes its length over one speed", () => {
    const steps = ridePath(wire, [0, -30], [140, 50]);
    expect(steps.map(({ ms }) => ms)).toEqual([
      30 / RIDE_SPEED,
      100 / RIDE_SPEED,
      50 / RIDE_SPEED,
      40 / RIDE_SPEED,
    ]);
  });

  test("a token already at the wire's start has no first segment", () => {
    const steps = ridePath(wire, [0, 0], [60, 0]);
    expect(steps).toEqual([{ x: 60, y: 0, ms: 60 / RIDE_SPEED }]);
  });
});

describe("placeOf", () => {
  const token = (node, via = { from: "a", port: "p" }) => ({ node, via });

  test("the same node and wire is the same place", () => {
    expect(placeOf(token("gate"))).toBe(placeOf(token("gate")));
  });

  test("another node or another wire is another place", () => {
    expect(placeOf(token("gate"))).not.toBe(placeOf(token("review")));
    expect(placeOf(token("gate"))).not.toBe(placeOf(token("gate", { from: "a", port: "q" })));
  });
});

describe("startCommand", () => {
  test("a project with an open space gets a tab there", () => {
    expect(startCommand({ project: "app", folder: "/w/app", space: "s1" }, ["claude"])).toEqual([
      "tab.new",
      { space: "s1", folder: "/w/app", focus: false, argv: ["claude"] },
    ]);
  });

  test("a project with no space gets a space named for it, and a shell has no argv", () => {
    expect(startCommand({ project: "app", folder: "/w/app", space: null }, null)).toEqual([
      "space.new",
      { name: "app", folder: "/w/app", focus: false },
    ]);
  });
});

describe("handsOf", () => {
  const dir = (project, directory) => box(project, 0, 0, [], { directory });
  const space = (id, folder, tabs = ["tab-" + id], name = id) => ({
    id,
    name,
    folder,
    tabs: tabs.map((tab) => ({ id: tab })),
  });
  const pane = (terminal, tab, extra = {}) => ({
    pane: "p-" + terminal,
    terminal,
    tab,
    title: `title ${terminal}`,
    cwd: "/work/app/src",
    status: null,
    program: { name: "zsh", icon: "icons/zsh.svg", tint: true },
    ...extra,
  });
  const boxes = [dir("app", "/work/app"), dir("far", null)];

  test("a space inside a project's checkout puts its terminals on that project", () => {
    const hands = handsOf(boxes, [space("s1", "/work/app/packages/ui")], [pane("t1", "tab-s1")], []);
    expect(hands.byProject.get("app").map((chip) => chip.terminal)).toEqual(["t1"]);
    expect(hands.unplaced).toEqual([]);
  });

  test("a folder that only shares a name prefix is not inside the checkout", () => {
    const hands = handsOf(boxes, [space("s1", "/work/app-two")], [pane("t1", "tab-s1", { cwd: "/work/app-two" })], []);
    expect(hands.byProject.size).toBe(0);
    expect(hands.unplaced.map((tile) => tile.name)).toEqual(["s1"]);
  });

  test("each project reports the ids of the spaces inside its checkout", () => {
    const hands = handsOf(
      boxes,
      [space("s1", "/work/app"), space("s2", "/work/app/x"), space("s3", "/elsewhere")],
      [],
      [],
    );
    expect(hands.spaceIds.get("app")).toEqual(["s1", "s2"]);
    expect(hands.spaceIds.has("far")).toBe(false);
  });

  test("the deepest checkout wins when one holds another", () => {
    const nested = [dir("app", "/work/app"), dir("inner", "/work/app/inner")];
    const hands = handsOf(nested, [space("s1", "/work/app")], [pane("t1", "tab-s1", { cwd: "/work/app/inner/x" })], []);
    expect([...hands.byProject.keys()]).toEqual(["inner"]);
  });

  test("a space in no project is a tile of its own, with its terminals as chips", () => {
    const hands = handsOf(
      boxes,
      [space("s9", "/home/me", ["a", "b"], "notes")],
      [pane("t1", "a", { cwd: "/home/me" }), pane("t2", "b", { cwd: "/home/me/notes" })],
      [],
    );
    expect(hands.unplaced).toEqual([
      { key: "s9", name: "notes", chips: expect.any(Array), space: "s9", folder: "/home/me" },
    ]);
    expect(hands.unplaced[0].chips.map((chip) => chip.terminal)).toEqual(["t1", "t2"]);
  });

  test("a task's agent terminal is left out, and so is a mod pane", () => {
    const hands = handsOf(
      boxes,
      [space("s1", "/work/app")],
      [pane("t1", "tab-s1"), pane("t2", "tab-s1"), pane(null, "tab-s1", { mod: "factory" })],
      ["t2"],
    );
    expect(hands.byProject.get("app").map((chip) => chip.terminal)).toEqual(["t1"]);
  });

  test("a chip carries program, status and a tooltip of title and folder", () => {
    const hands = handsOf(
      boxes,
      [space("s1", "/work/app")],
      [pane("t1", "tab-s1", { status: "working", program: { name: "Claude Code", icon: null, tint: false } })],
      [],
    );
    expect(hands.byProject.get("app")[0]).toEqual({
      terminal: "t1",
      pane: "p-t1",
      name: "Claude Code",
      since: null,
      program: "Claude Code",
      icon: null,
      tint: false,
      status: "working",
      title: "title t1",
      doing: "title t1",
      folder: "/work/app/src",
    });
  });

  test("a chip says what its agent is doing, in plain words; a shell says nothing", () => {
    const hands = handsOf(
      boxes,
      [space("s1", "/work/app")],
      [
        pane("t1", "tab-s1", { status: "working", title: "⠋ Fix the bug" }),
        pane("t2", "tab-s1", { status: null, title: "zsh" }),
      ],
      [],
    );
    expect(hands.byProject.get("app").map((chip) => chip.doing)).toEqual(["Fix the bug", ""]);
  });

  test("a chip is named by its pane's name, else its agent's title, else its program; time comes from the agent", () => {
    const agent = { address: "t1", title: "fixing bug", since: 42 };
    const chipOf = (extra, agents) =>
      handsOf(boxes, [space("s1", "/work/app")], [pane("t1", "tab-s1", extra)], [], agents).byProject.get("app")[0];
    expect(chipOf({ name: "mine" }, [agent])).toMatchObject({ name: "mine", since: 42 });
    expect(chipOf({}, [agent])).toMatchObject({ name: "fixing bug", since: 42 });
    expect(chipOf({}, [])).toMatchObject({ name: "zsh", since: null });
  });

  test("a terminal goes by its own folder, not by a space folder that names another project", () => {
    const two = [dir("app", "/work/app"), dir("other", "/work/other")];
    const hands = handsOf(
      two,
      [space("s1", "/work/other")],
      [pane("t1", "tab-s1", { cwd: "/work/app" }), pane("t2", "tab-s1", { cwd: "/tmp" })],
      [],
    );
    expect(hands.byProject.get("app").map((chip) => chip.terminal)).toEqual(["t1"]);
    expect(hands.byProject.has("other")).toBe(false);
    expect(hands.spaceIds.get("app")).toEqual(["s1"]);
    expect(hands.unplaced.map((tile) => tile.chips.map((chip) => chip.terminal))).toEqual([["t2"]]);
  });

  test("a terminal with no live folder falls back to its space's folder", () => {
    const hands = handsOf(boxes, [space("s1", "/work/app")], [pane("t1", "tab-s1", { cwd: null })], []);
    expect(hands.byProject.get("app")[0].folder).toBe("/work/app");
  });
});

describe("needsYouOf", () => {
  const agent = (address, status, since = null) => ({
    address,
    status,
    since,
    title: `title ${address}`,
    space_name: "space",
    program: { name: "Claude Code" },
  });
  const alert = { text: "dispatcher failed" };

  test("lists blocked agents that no token shows, longest waiting first", () => {
    const needs = needsYouOf(
      [alert],
      [agent("t1", "blocked", 200), agent("t2", "working"), agent("t3", "blocked", 100), agent("t4", "blocked", 50)],
      ["t4"],
    );
    expect(needs.agents.map((one) => one.terminal)).toEqual(["t3", "t1"]);
    expect(needs.alerts).toEqual([alert]);
  });

  test("counts alerts and agents together", () => {
    expect(needsYouOf([alert, alert], [agent("t1", "blocked")], []).count).toBe(3);
    expect(needsYouOf([], [], []).count).toBe(0);
  });

  test("puts an agent with no time after the timed ones", () => {
    const needs = needsYouOf([], [agent("t1", "blocked"), agent("t2", "blocked", 5)], []);
    expect(needs.agents.map((one) => one.terminal)).toEqual(["t2", "t1"]);
  });
});
