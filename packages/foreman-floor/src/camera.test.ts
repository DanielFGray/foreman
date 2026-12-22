import { describe, expect, test } from "@effect/vitest";
import { dragged, fitted, isInView, tiltAt, toFloor, toScreen, zoomedAt } from "./camera.ts";

const near = (a: { x: number; y: number }, b: { x: number; y: number }) => {
  expect(a.x).toBeCloseTo(b.x, 6);
  expect(a.y).toBeCloseTo(b.y, 6);
};

describe("the camera", () => {
  // Flat, half tilted and fully tilted: a floor point under the pointer is the same rule for each.
  test.each([1, 0.22, 0.1])("at zoom %s the point under the pointer stays there", (zoom) => {
    const camera = { at: { x: 40, y: -30 }, zoom };
    const pointer = { x: 120, y: 75 };
    const held = toFloor(camera, pointer);
    near(toScreen(camera, held), pointer);
    near(toScreen(zoomedAt(camera, zoom * 2, pointer), held), pointer);
    near(toScreen(dragged(camera, { x: 9, y: 4 }), held), { x: 129, y: 79 });
  });

  test("the floor is flat where terminals show, and isometric from far off", () => {
    expect([tiltAt(1), tiltAt(0.25), tiltAt(0.2), tiltAt(0.05)]).toEqual([0, 0, 1, 1]);
  });

  test("a fitted rectangle is whole, in the middle, and no larger than life", () => {
    const pane = { x: 500, y: 400 };
    const camera = fitted({ x: 0, y: 0, w: 1000, h: 100 }, pane);
    near(toScreen(camera, { x: 500, y: 50 }), { x: 0, y: 0 });
    expect(camera.zoom).toBeCloseTo(0.47, 6);
    expect(fitted({ x: 0, y: 0, w: 10, h: 10 }, pane).zoom).toBe(1);
  });

  test("a rectangle is in view until its edge leaves the pane", () => {
    const camera = { at: { x: 0, y: 0 }, zoom: 2 };
    const at = (x: number) => isInView(camera, { x, y: 0, w: 10, h: 10 }, { x: 200, y: 200 });
    expect([at(0), at(49), at(51), at(-59), at(-61)]).toEqual([true, true, false, true, false]);
  });
});
