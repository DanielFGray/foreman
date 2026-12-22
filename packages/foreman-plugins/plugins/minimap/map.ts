/**
 * The minimap's geometry: the floor and the camera's view, fitted into a
 * `WIDTH` by `HEIGHT` drawing, and the way back from a point of the drawing to
 * a point of the world. Pure.
 *
 * No plugin draws it yet: the floor and its camera are the 3D floor's, which
 * does not publish them to other plugins.
 */
import { Option } from "effect";
import type { Shape } from "trellis/panels/vocabulary";

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Where each project and each terminal's card stands on the floor. */
export interface FloorView {
  readonly projects: ReadonlyArray<{ readonly name: string; readonly rect: Rect }>;
  readonly cards: ReadonlyArray<{ readonly address: string; readonly rect: Rect }>;
}

/** The part of the floor the camera shows. */
export interface CameraView {
  readonly view: Rect;
}

export const WIDTH = 220;
export const HEIGHT = 140;
const PAD = 6;

/** How the world fits the drawing: the world point at its top-left corner, and drawing units per world unit. */
interface Fit {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

/** The smallest rectangle that holds every rectangle; none when there are none. */
const hull = (rects: ReadonlyArray<Rect>): Option.Option<Rect> => {
  const first = rects[0];
  if (first === undefined) return Option.none();
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.w));
  const bottom = Math.max(...rects.map((r) => r.y + r.h));
  return Option.some({ x: left, y: top, w: right - left, h: bottom - top });
};

/** The fit of everything the map shows (the floor and the camera's view), centred. */
const fitOf = (floor: FloorView, camera: Option.Option<CameraView>): Option.Option<Fit> =>
  hull([
    ...floor.projects.map((project) => project.rect),
    ...floor.cards.map((card) => card.rect),
    ...Option.match(camera, { onNone: () => [], onSome: (c) => [c.view] }),
  ]).pipe(
    Option.filter((box) => box.w > 0 && box.h > 0),
    Option.map((box) => {
      const scale = Math.min((WIDTH - 2 * PAD) / box.w, (HEIGHT - 2 * PAD) / box.h);
      return {
        scale,
        x: box.x - (WIDTH / scale - box.w) / 2,
        y: box.y - (HEIGHT / scale - box.h) / 2,
      };
    }),
  );

const place = (fit: Fit, r: Rect) => ({
  x: (r.x - fit.x) * fit.scale,
  y: (r.y - fit.y) * fit.scale,
  w: r.w * fit.scale,
  h: r.h * fit.scale,
});

/** The drawing: a plate, each project's box, each card, and the camera's view on top. */
export const shapesOf = (
  floor: FloorView,
  camera: Option.Option<CameraView>,
): ReadonlyArray<Shape> => {
  const plate: Shape = { _tag: "Rect", x: 0, y: 0, w: WIDTH, h: HEIGHT, fill: "surface" };
  return Option.match(fitOf(floor, camera), {
    onNone: () => [plate],
    onSome: (fit): ReadonlyArray<Shape> => [
      plate,
      ...floor.projects.map((project): Shape => ({
        _tag: "Rect",
        ...place(fit, project.rect),
        fill: "mantle",
        stroke: "muted",
      })),
      ...floor.cards.map((card): Shape => ({
        _tag: "Rect",
        ...place(fit, card.rect),
        fill: "muted",
      })),
      ...Option.match(camera, {
        onNone: () => [],
        onSome: (c): ReadonlyArray<Shape> => [
          { _tag: "Rect", ...place(fit, c.view), stroke: "accent" },
        ],
      }),
    ],
  });
};

/** The world point under a point of the drawing; none while the map shows nothing. */
export const worldAt = (
  floor: FloorView,
  camera: Option.Option<CameraView>,
  x: number,
  y: number,
): Option.Option<{ readonly x: number; readonly y: number }> =>
  fitOf(floor, camera).pipe(
    Option.map((fit) => ({ x: fit.x + x / fit.scale, y: fit.y + y / fit.scale })),
  );
