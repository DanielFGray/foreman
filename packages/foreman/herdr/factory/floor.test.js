import { describe, expect, test } from "bun:test";
import { alertMarksOf, blockStatsOf, floorOf, jumpOf } from "./floor.js";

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

describe("jumpOf", () => {
  const at = (key, terminal) => ({ key, terminal });
  test("names the one agent at a block, and none when there are none or several", () => {
    expect(jumpOf([at("a", null), at("b", "t7")])).toBe("t7");
    expect(jumpOf([at("a", null)])).toBeNull();
    expect(jumpOf([at("a", "t7"), at("b", "t8")])).toBeNull();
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
