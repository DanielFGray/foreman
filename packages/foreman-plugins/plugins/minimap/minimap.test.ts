import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Option, Scope, Stream } from "effect";
import type { CanvasCommand, Op } from "../../src/contract.ts";
import { type CameraView, type FloorView, NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { Minimap } from "./index.ts";
import { HEIGHT, WIDTH, shapesOf, worldAt } from "./map.ts";
import { quiet } from "foreman/test-wait";

const floor: FloorView = {
  projects: [{ name: "alpha", rect: { x: 1000, y: 2000, w: 4000, h: 2000 } }],
  cards: [
    { address: "t1", project: "alpha", title: "a", rect: { x: 1200, y: 2300, w: 1000, h: 600 } },
  ],
};
const camera: CameraView = { view: { x: 1000, y: 2000, w: 2000, h: 1000 }, zoom: 0.5 };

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
    expect(rects.at(-1)).toMatchObject({ stroke: "text_bright" });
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

describe("minimap view", () => {
  it.live("a press on the drawing flies the camera to that world point", () =>
    Effect.gen(function* () {
      const commands: Array<CanvasCommand> = [];
      const ops: Array<Op> = [];
      const wire = makeWireHost((sent) => ops.push(...sent));
      const scope = Scope.makeUnsafe();
      yield* viewOf(
        "minimap",
        "hud.bottom",
        "Minimap",
        Minimap({ floor: Stream.make(floor), camera: Stream.make(Option.some(camera)) }),
      )
        .mount(wire, {
          command: (command) => Effect.sync(() => void commands.push(command)),
          ...NO_CANVAS,
        })
        .pipe(Effect.provideService(Scope.Scope, scope));
      yield* quiet();
      const made = ops.find((op) => op._tag === "Create" && op.tag === "shapes");
      const id = made?._tag === "Create" ? made.id : -1;
      expect(ops).toContainEqual({ _tag: "Prop", id, name: "width", value: WIDTH });

      const [, project] = shapesOf(floor, Option.some(camera));
      if (project?._tag !== "Rect") throw new Error("no project drawn");
      expect(
        wire.event(id, "press", { x: project.x + project.w / 2, y: project.y + project.h / 2 }),
      ).toBe(true);
      yield* quiet();
      const [flown] = commands;
      expect(commands).toHaveLength(1);
      expect(flown?._tag).toBe("PanToPoint");
      if (flown?._tag !== "PanToPoint") throw new Error("not a PanToPoint");
      expect(flown.x).toBeCloseTo(3000);
      expect(flown.y).toBeCloseTo(3000);
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
