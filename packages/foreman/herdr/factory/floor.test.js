import { describe, expect, test } from "bun:test";
import { floorOf, jumpOf } from "./floor.js";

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
