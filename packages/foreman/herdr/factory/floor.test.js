import { describe, expect, test } from "bun:test";
import { floorOf, HEADER, STACK_MAX, boxWidth, COLUMN_GAP } from "./floor.js";

const LANES = ["blocked", "queue", "landed"];
const token = (key, lane) => ({ key, lane });
const box = (project, column, row, tokens = [], extra = {}) => ({ project, column, row, outside: false, holds: [], tokens, ...extra });

describe("floorOf", () => {
  test("stacks a box's boxes down its column and its columns across", () => {
    const floor = floorOf({
      lanes: LANES,
      boxes: [box("b", 0, 1), box("a", 0, 0, [token("t1", "queue")]), box("c", 1, 0)],
      links: [],
    });
    const at = Object.fromEntries(floor.boxes.map((placed) => [placed.box.project, [placed.x, placed.y]]));
    expect(at.a).toEqual([0, 0]);
    expect(at.b[0]).toBe(0);
    expect(at.b[1]).toBeGreaterThan(HEADER);
    expect(at.c).toEqual([boxWidth(LANES) + COLUMN_GAP, 0]);
  });

  test("shows at most STACK_MAX tokens a lane, and counts the rest", () => {
    const tokens = Array.from({ length: STACK_MAX + 5 }, (_, i) => token(`t${i}`, "queue"));
    const [placed] = floorOf({ lanes: LANES, boxes: [box("a", 0, 0, tokens)], links: [] }).boxes;
    expect(placed.tokens.places).toHaveLength(STACK_MAX);
    expect(placed.tokens.more).toEqual([expect.objectContaining({ lane: "queue", count: 5 })]);
  });

  test("runs a link from the holder's right edge to the waiter's left edge, thicker with its count", () => {
    const floor = floorOf({
      lanes: LANES,
      boxes: [box("lib", 0, 0), box("app", 1, 0)],
      links: [{ from: "app", to: "lib", count: 9 }],
    });
    const [link] = floor.links;
    expect(link.points[0][0]).toBe(boxWidth(LANES));
    expect(link.points.at(-1)[0]).toBe(boxWidth(LANES) + COLUMN_GAP);
    expect(link.width).toBe(6);
  });
});
