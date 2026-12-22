import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import { type CameraView, type FloorView, HEIGHT, WIDTH, shapesOf, worldAt } from "./map.ts";

const floor: FloorView = {
  projects: [{ name: "alpha", rect: { x: 1000, y: 2000, w: 4000, h: 2000 } }],
  cards: [{ address: "t1", rect: { x: 1200, y: 2300, w: 1000, h: 600 } }],
};
const camera: CameraView = { view: { x: 1000, y: 2000, w: 2000, h: 1000 } };

describe("minimap geometry", () => {
  test("the floor fits the drawing, and the camera's view is drawn last, inside its project", () => {
    const shapes = shapesOf(floor, Option.some(camera));
    expect(shapes).toHaveLength(4);
    const rects = shapes.flatMap((shape) => (shape._tag === "Rect" ? [shape] : []));
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(WIDTH + 1e-9);
      expect(r.y + r.h).toBeLessThanOrEqual(HEIGHT + 1e-9);
    }
    expect(rects.at(-1)).toMatchObject({ stroke: "accent" });
    // The view is half the project's width: half its drawn width.
    expect(rects.at(-1)?.w).toBeCloseTo((rects[1]?.w ?? 0) / 2);
  });

  test("a point of the drawing maps back to the world point drawn there", () => {
    const [, project] = shapesOf(floor, Option.none());
    if (project?._tag !== "Rect") throw new Error("no project drawn");
    const corner = worldAt(floor, Option.none(), project.x, project.y);
    expect(Option.isSome(corner)).toBe(true);
    expect(Option.getOrThrow(corner).x).toBeCloseTo(1000);
    expect(Option.getOrThrow(corner).y).toBeCloseTo(2000);
  });

  test("an empty floor with no camera is a plate that maps nothing", () => {
    expect(shapesOf({ projects: [], cards: [] }, Option.none())).toHaveLength(1);
    expect(worldAt({ projects: [], cards: [] }, Option.none(), 10, 10)).toEqual(Option.none());
  });
});
