import { describe, expect, test } from "bun:test";
import { arrange, GRID, pushAside, snap } from "./places.js";
import { compacted, normalised, settled } from "./places.js";

const card = (key, x, y, w = 100, h = 100) => ({ key, x, y, w, h });

describe("snap", () => {
  test("rounds to the nearest grid line and never goes negative", () => {
    expect(snap(0)).toBe(0);
    expect(snap(GRID * 0.4)).toBe(0);
    expect(snap(GRID * 0.6)).toBe(GRID);
    expect(snap(-50)).toBe(0);
  });
});

describe("pushAside", () => {
  test("leaves cards that stand clear", () => {
    expect(pushAside([card("a", 0, 0), card("b", 200, 0)], "a")).toEqual([]);
  });

  test("moves an overlapped card the shorter way, onto a grid line, with a gap", () => {
    // b is under a's right half: right needs 80, down needs 60 -> down.
    const moved = pushAside([card("a", 0, 0), card("b", 20, 40)], "a");
    expect(moved).toEqual([{ key: "b", x: 20, y: 120 }]);
    expect(moved[0].y % GRID).toBe(0);
  });

  test("a card closer than the gap counts as touching", () => {
    expect(pushAside([card("a", 0, 0), card("b", 110, 0)], "a")).toEqual([
      { key: "b", x: 120, y: 0 },
    ]);
  });

  test("a pushed card pushes the next", () => {
    const moved = pushAside([card("a", 0, 0), card("b", 100, 0), card("c", 220, 0)], "a");
    expect(moved).toEqual([
      { key: "b", x: 120, y: 0 },
      { key: "c", x: 240, y: 0 },
    ]);
  });

  test("never moves the mover or a card up or left", () => {
    const rects = [card("a", 40, 40), card("b", 0, 0), card("c", 300, 300)];
    const moved = pushAside(rects, "a");
    expect(moved.map((m) => m.key)).toEqual(["b"]);
    expect(moved[0].x).toBeGreaterThanOrEqual(0);
    expect(moved[0].y).toBeGreaterThanOrEqual(0);
  });

  test("a mover that is not listed pushes nothing", () => {
    expect(pushAside([card("a", 0, 0)], "x")).toEqual([]);
  });

  test("a grown card pushes its neighbour clear of its new size", () => {
    const moved = pushAside([card("a", 0, 0, 400, 100), card("b", 140, 0)], "a");
    expect(moved).toEqual([{ key: "b", x: 140, y: 120 }]);
  });
});

describe("arrange", () => {
  const cards = [
    { key: "a", w: 100, h: 50 },
    { key: "b", w: 100, h: 50 },
    { key: "c", w: 100, h: 50 },
  ];

  test("with nothing saved, packs as masonry does", () => {
    const { places, below } = arrange(cards, new Map(), 1, 220, 10, 100);
    expect(places.map((p) => [p.x, p.y])).toEqual([[0, 0], [110, 0], [0, 60]]);
    expect(below).toBe(0);
  });

  test("a saved card stands at its place, scaled; the rest wrap below it", () => {
    const saved = new Map([["b", { x: 40, y: 100 }]]);
    const { places, height, below } = arrange(cards, saved, 2, 1000, 10, 100);
    expect(places[1]).toEqual({ x: 80, y: 200, w: 100, h: 50 });
    expect(below).toBe(260);
    expect(places[0]).toEqual({ x: 0, y: 260, w: 100, h: 50 });
    expect(places[2]).toEqual({ x: 110, y: 260, w: 100, h: 50 });
    expect(height).toBe(310);
  });

  test("with every card saved, nothing wraps", () => {
    const saved = new Map(cards.map((c, i) => [c.key, { x: i * 120, y: 0 }]));
    const { places, width, height } = arrange(cards, saved, 1, 1000, 10, 100);
    expect(places.map((p) => p.x)).toEqual([0, 120, 240]);
    expect(width).toBe(340);
    expect(height).toBe(50);
  });
});

describe("normalised", () => {
  test("moves the layout so its top-left card is at the origin, keeping the gaps", () => {
    const places = new Map([
      ["a", { x: 360, y: 1040 }],
      ["b", { x: 0, y: 1160 }],
    ]);
    expect([...normalised(places)]).toEqual([
      ["a", { x: 360, y: 0 }],
      ["b", { x: 0, y: 120 }],
    ]);
  });

  test("a layout already at the origin, or empty, is returned as is", () => {
    const at = new Map([["a", { x: 0, y: 0 }]]);
    expect(normalised(at)).toBe(at);
    const none = new Map();
    expect(normalised(none)).toBe(none);
  });
});

describe("compacted", () => {
  test("a card floats up to the card above it that shares its width, or to the top", () => {
    const moved = compacted([card("a", 0, 0, 100, 100), card("b", 0, 300), card("c", 200, 200)]);
    expect(moved).toEqual([
      { key: "c", x: 200, y: 0 },
      { key: "b", x: 0, y: 100 + 20 },
    ]);
  });

  test("a layout with no gaps does not move", () => {
    expect(compacted([card("a", 0, 0), card("b", 0, 120)])).toEqual([]);
  });
});

describe("settled", () => {
  test("a pushed card's move is kept, and then everything floats up", () => {
    const rects = [card("a", 0, 0), card("b", 0, 500)];
    expect(settled(rects, [{ key: "b", x: 0, y: 600 }])).toEqual([{ key: "b", x: 0, y: 120 }]);
  });
});
