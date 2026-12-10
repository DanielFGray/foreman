import { describe, expect, test } from "bun:test";
import { GRID, droppedAt, moveOf, snap } from "./block-drag.js";

const block = { id: "author", x: 120, y: 48 };

describe("snap", () => {
  test("rounds to the nearest grid line", () => {
    expect(snap(17)).toBe(GRID);
    expect(snap(19)).toBe(2 * GRID);
    expect(snap(24)).toBe(24);
  });

  test("never goes before the drawing's edge", () => {
    expect(snap(-30)).toBe(0);
  });
});

describe("droppedAt", () => {
  test("adds the pointer's move, in the drawing's lengths", () => {
    expect(droppedAt(block, { x: 10, y: 10 }, { x: 58, y: 34 }, 1)).toEqual({ x: 168, y: 72 });
  });

  test("a zoomed floor moves the block less than the pointer", () => {
    expect(droppedAt(block, { x: 0, y: 0 }, { x: 48, y: 0 }, 2)).toEqual({ x: 144, y: 48 });
  });

  test("snaps the result", () => {
    expect(droppedAt(block, { x: 0, y: 0 }, { x: 5, y: -7 }, 1)).toEqual({ x: 120, y: 36 });
  });

  test("stops at the edge", () => {
    expect(droppedAt(block, { x: 0, y: 0 }, { x: -500, y: -500 }, 1)).toEqual({ x: 0, y: 0 });
  });
});

describe("moveOf", () => {
  test("is the Move change for the block's new place", () => {
    expect(moveOf(block, { x: 0, y: 0 }, { x: 36, y: 0 }, 1)).toEqual({ _tag: "Move", id: "author", x: 156, y: 48 });
  });

  test("is nothing when the block snaps back to where it was", () => {
    expect(moveOf(block, { x: 0, y: 0 }, { x: 4, y: -3 }, 1)).toBeNull();
  });
});
