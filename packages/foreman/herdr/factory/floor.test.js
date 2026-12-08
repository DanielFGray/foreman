import { describe, expect, test } from "bun:test";
import { floorOf, HEADER, LINE, STACK_MAX } from "./floor.js";

const LANES = ["blocked", "queue", "landed"];
const token = (key, lane) => ({ key, lane });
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

describe("floorOf", () => {
  test("orders the busy boxes by column then row, and lists the idle projects by name", () => {
    const floor = floorOf({
      lanes: LANES,
      boxes: [
        box("late", 1, 0, [token("t1", "queue")]),
        box("quiet", 0, 2),
        box("second", 0, 1, [token("t2", "queue")]),
        box("first", 0, 0, [token("t3", "landed")]),
        box("broken", 0, 3, [], { stopped: ["no pipeline"] }),
      ],
      links: [],
    });
    expect(floor.boxes.map((sized) => sized.box.project)).toEqual(["first", "second", "broken", "late"]);
    expect(floor.idle).toEqual(["quiet"]);
  });

  test("shows at most STACK_MAX tokens a lane, and counts the rest", () => {
    const tokens = Array.from({ length: STACK_MAX + 5 }, (_, i) => token(`t${i}`, "queue"));
    const [sized] = floorOf({ lanes: LANES, boxes: [box("a", 0, 0, tokens)], links: [] }).boxes;
    expect(sized.tokens.places).toHaveLength(STACK_MAX);
    expect(sized.tokens.more).toEqual([expect.objectContaining({ lane: "queue", count: 5 })]);
  });

  test("puts a line per project a box waits for above its lanes", () => {
    const tokens = [token("t1", "blocked")];
    const plain = floorOf({ lanes: LANES, boxes: [box("app", 1, 0, tokens)], links: [] }).boxes[0];
    const [waiting] = floorOf({
      lanes: LANES,
      boxes: [box("lib", 0, 0, [token("t2", "queue")]), box("app", 1, 0, tokens)],
      links: [{ from: "app", to: "lib", count: 3 }],
    }).boxes.filter((sized) => sized.box.project === "app");
    expect(waiting.waitsFor).toEqual([{ project: "lib", count: 3 }]);
    expect(waiting.height).toBe(plain.height + LINE);
    expect(waiting.tokens.places[0].y).toBe(plain.tokens.places[0].y + LINE);
    expect(plain.tokens.places[0].y).toBeGreaterThan(HEADER);
  });
});
