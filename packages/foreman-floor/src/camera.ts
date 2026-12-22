/**
 * The camera over the floor, and how the floor tilts. From far off the floor is
 * isometric, so a busy block stands out by its height; near it is flat, so a
 * terminal is never drawn askew. Pure.
 */
import type { Rect } from "foreman/floor-view";

export interface Vec {
  readonly x: number;
  readonly y: number;
}

/** `at` is the floor point in the middle of the pane; `zoom` is screen pixels for one unit of the flat floor. */
export interface Camera {
  readonly at: Vec;
  readonly zoom: number;
}

const FULL_TILT_BELOW = 0.2;
/** From this zoom up the floor is flat, and cards show live terminals. */
export const FLAT_FROM = 0.25;
const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 4;
/** The part of the pane that a fitted rectangle fills. */
const FILL = 0.94;

export const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/** 1 for the isometric floor, 0 for the flat one. */
export const tiltAt = (zoom: number) => {
  const t = Math.min(1, Math.max(0, (zoom - FULL_TILT_BELOW) / (FLAT_FROM - FULL_TILT_BELOW)));
  return 1 - t * t * (3 - 2 * t);
};

/** The screen point, from the pane's middle, of a floor point. */
export const toScreen = ({ at, zoom }: Camera, point: Vec): Vec => {
  const { cos, sin, squash } = turn(zoom);
  const [x, y] = [point.x - at.x, point.y - at.y];
  return { x: (cos * x - sin * y) * zoom, y: (sin * x + cos * y) * squash * zoom };
};

/** The floor point under a screen point given from the pane's middle. */
export const toFloor = ({ at, zoom }: Camera, screen: Vec): Vec => {
  const { cos, sin, squash } = turn(zoom);
  const [x, y] = [screen.x / zoom, screen.y / zoom / squash];
  return { x: at.x + cos * x + sin * y, y: at.y - sin * x + cos * y };
};

/** The camera moved so that the floor follows a drag by `by` on the screen. */
export const dragged = (camera: Camera, by: Vec): Camera => ({
  ...camera,
  at: toFloor(camera, { x: -by.x, y: -by.y }),
});

/** The camera at another zoom, with the floor point under `screen` still under it. */
export const zoomedAt = (camera: Camera, zoom: number, screen: Vec): Camera => {
  const held = toFloor(camera, screen);
  const next = clampZoom(zoom);
  const under = toFloor({ at: held, zoom: next }, screen);
  return { at: { x: 2 * held.x - under.x, y: 2 * held.y - under.y }, zoom: next };
};

/** The camera that shows all of `rect` in a pane of this size, no nearer than `limit`. */
export const fitted = (rect: Rect, pane: Vec, limit = 1): Camera => {
  const zoom = clampZoom(Math.min(limit, (pane.x / rect.w) * FILL, (pane.y / rect.h) * FILL));
  return { at: { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }, zoom };
};

/** Whether any of `rect` is in a pane of this size. For a flat floor only. */
export const isInView = ({ at, zoom }: Camera, rect: Rect, pane: Vec) =>
  Math.abs(rect.x + rect.w / 2 - at.x) * 2 < rect.w + pane.x / zoom &&
  Math.abs(rect.y + rect.h / 2 - at.y) * 2 < rect.h + pane.y / zoom;

/** The CSS transform of the floor, whose origin stands in the pane's middle. */
export const transformOf = ({ at, zoom }: Camera) => {
  const tilt = tiltAt(zoom);
  const lean =
    tilt === 0
      ? ""
      : `rotateX(${Math.acos(1 - tilt / 2)}rad) rotateZ(${angle(tilt)}rad) scaleZ(${tilt}) `;
  return `scale3d(${zoom}, ${zoom}, ${zoom}) ${lean}translate(${-at.x}px, ${-at.y}px)`;
};

const angle = (tilt: number) => (tilt * Math.PI) / 4;

const turn = (zoom: number) => {
  const tilt = tiltAt(zoom);
  return { cos: Math.cos(angle(tilt)), sin: Math.sin(angle(tilt)), squash: 1 - tilt / 2 };
};
