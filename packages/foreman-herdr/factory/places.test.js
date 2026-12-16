import { describe, expect, test } from "bun:test";
import { arrange, columnsOf, dropAt, reordered } from "./places.js";

describe("columnsOf", () => {
  test("as many columns as fit at the least width, widened to fill the width", () => {
    expect(columnsOf(1000, 16, 340)).toEqual({ count: 2, width: 492 });
    expect(columnsOf(1100, 16, 340)).toEqual({ count: 3, width: (1100 - 32) / 3 });
  });

  test("a floor narrower than one column gets one at the least width", () => {
    expect(columnsOf(200, 16, 340)).toEqual({ count: 1, width: 340 });
  });

  test("the widened columns pack exactly that many across", () => {
    const { count, width } = columnsOf(1100, 16, 340);
    const laid = arrange(
      Array.from({ length: count }, (_, at) => ({ key: `c${at}`, h: 100 })),
      1100,
      16,
      width,
    );
    expect(laid.places.every((place) => place.y === 0)).toBe(true);
    expect(laid.width).toBeCloseTo(1100);
  });
});

describe("dropAt and reordered", () => {
  const places = [
    { key: "a", x: 0, y: 0, w: 100, h: 100 },
    { key: "b", x: 116, y: 0, w: 100, h: 100 },
    { key: "c", x: 0, y: 116, w: 100, h: 100 },
  ];

  test("a drop goes before the nearest card above its centre, after it below", () => {
    expect(dropAt(places, { x: 160, y: 20 })).toEqual({ key: "b", after: false });
    expect(dropAt(places, { x: 40, y: 200 })).toEqual({ key: "c", after: true });
    expect(dropAt([], { x: 0, y: 0 })).toBeNull();
  });

  test("moves a card before or after the target, and leaves the order on no target", () => {
    expect(reordered(["a", "b", "c"], "c", { key: "a", after: false })).toEqual(["c", "a", "b"]);
    expect(reordered(["a", "b", "c"], "a", { key: "c", after: true })).toEqual(["b", "c", "a"]);
    expect(reordered(["a", "b", "c"], "a", null)).toEqual(["a", "b", "c"]);
  });
});
