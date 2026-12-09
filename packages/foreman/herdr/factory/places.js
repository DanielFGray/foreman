// Where the floor's cards stand. A card the operator placed has a saved place
// (foreman's `FloorLayout`: the top-left corner at zoom 1, on a grid); a card
// without one is wrapped into rows below the placed ones, as the floor always
// did. Dragging snaps a card to the grid, and a card that grows or lands on
// others pushes them aside. This module uses no herdr-app globals, so
// `bun test` runs it.
//
// Rectangles here are `{ key, x, y, w, h }` at zoom 1 unless a function says
// otherwise.

import { masonry } from "./view.js";

// The grid a placed card snaps to, and the least space a push leaves between
// two cards, at zoom 1.
export const GRID = 20;
export const PUSH_GAP = GRID;

export const snap = (value) => Math.max(0, Math.round(value / GRID) * GRID);

// The places moved together so the top-left-most card stands at the origin.
// A push only moves cards right and down, so without this the layout drifts
// away from the corner and the floor opens on empty space. The cards keep
// their places relative to each other.
export const normalised = (places) => {
  if (places.size === 0) return places;
  const all = [...places.values()];
  const dx = Math.min(...all.map((at) => at.x));
  const dy = Math.min(...all.map((at) => at.y));
  if (dx === 0 && dy === 0) return places;
  return new Map([...places].map(([key, at]) => [key, { x: at.x - dx, y: at.y - dy }]));
};

const ceilToGrid = (value) => Math.ceil(value / GRID) * GRID;

// The cards `mover` overlaps, or comes closer to than PUSH_GAP, are moved
// right or down, whichever takes the shorter move, to the next grid line that
// clears it; cards they now overlap move in turn. Cards only move right and
// down, so the cascade ends. Answers the cards that moved, `mover` excluded,
// as `{ key, x, y }`.
export const pushAside = (rects, mover) => {
  const now = new Map(rects.map((rect) => [rect.key, { ...rect }]));
  if (!now.has(mover)) return [];
  const moved = new Set();
  const queue = [mover];
  // Each step moves one card right or down by at least a grid step, so the
  // cascade is finite; the cap guards against a bug here freezing the window.
  for (let steps = 0; queue.length > 0 && steps < 10_000; steps++) {
    const pusher = now.get(queue.shift());
    for (const other of now.values()) {
      if (other.key === pusher.key || other.key === mover || !touches(pusher, other)) continue;
      const right = ceilToGrid(pusher.x + pusher.w + PUSH_GAP) - other.x;
      const down = ceilToGrid(pusher.y + pusher.h + PUSH_GAP) - other.y;
      if (right <= down) other.x += right;
      else other.y += down;
      moved.add(other.key);
      queue.push(other.key);
    }
  }
  return [...moved].map((key) => ({ key, x: now.get(key).x, y: now.get(key).y }));
};

// The cards floated up as far as they go: each, top to bottom, rises to the
// grid line PUSH_GAP below the lowest card above it that shares any of its
// width, or to the top. A push only moves cards down and right, and a card
// that shrinks leaves its gap, so without this the placed layer fills with
// empty rows. Columns and order are kept. Answers the cards that moved, as
// `{ key, x, y }`.
export const compacted = (rects) => {
  const done = [];
  const moved = [];
  for (const rect of [...rects].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const y = done
      .filter((above) => above.x < rect.x + rect.w && rect.x < above.x + above.w)
      .reduce((low, above) => Math.max(low, ceilToGrid(above.y + above.h + PUSH_GAP)), 0);
    done.push({ ...rect, y });
    if (y !== rect.y) moved.push({ key: rect.key, x: rect.x, y });
  }
  return moved;
};

// The moves a push made, then the moves floating every card up makes after
// them (`compacted`), as one list of `{ key, x, y }`, one entry per card.
export const settled = (rects, moves) => {
  const at = new Map(rects.map((rect) => [rect.key, { ...rect }]));
  for (const move of moves) Object.assign(at.get(move.key), { x: move.x, y: move.y });
  const final = new Map(moves.map((move) => [move.key, move]));
  for (const move of compacted([...at.values()])) final.set(move.key, move);
  return [...final.values()];
};

// Whether two cards overlap or stand closer than PUSH_GAP.
const touches = (a, b) =>
  a.x < b.x + b.w + PUSH_GAP &&
  b.x < a.x + a.w + PUSH_GAP &&
  a.y < b.y + b.h + PUSH_GAP &&
  b.y < a.y + a.h + PUSH_GAP;

// Where each card stands, in drawing pixels at `scale` (the zoom). `cards` is
// `{ key, w, h }` in drawing pixels, in floor order; `saved` maps a key to its
// place at zoom 1. Placed cards stand at their saved places; the rest pack
// into `column`-wide columns `width` wide, starting below the placed ones, as
// `masonry` does. Answers `{ places, width, height, below }`: a place per card
// in order, the extent of everything, and the y where the packed cards start.
export const arrange = (cards, saved, scale, width, gap, column) => {
  const placed = cards.map((card) => saved.get(card.key));
  const standing = cards.flatMap((card, at) =>
    placed[at] === undefined
      ? []
      : [{ x: placed[at].x * scale, y: placed[at].y * scale, w: card.w, h: card.h }],
  );
  const bottom = standing.reduce((low, rect) => Math.max(low, rect.y + rect.h), 0);
  const right = standing.reduce((far, rect) => Math.max(far, rect.x + rect.w), 0);
  const below = standing.length === 0 ? 0 : bottom + gap;
  const rest = cards.filter((_, at) => placed[at] === undefined);
  const wrapped = masonry(
    rest.map((card) => ({ width: card.w, height: card.h })),
    width,
    gap,
    column,
  );
  let next = 0;
  const places = cards.map((card, at) => {
    if (placed[at] !== undefined)
      return { x: placed[at].x * scale, y: placed[at].y * scale, w: card.w, h: card.h };
    const spot = wrapped.places[next++];
    return { x: spot.x, y: spot.y + below, w: card.w, h: card.h };
  });
  return {
    places,
    width: Math.max(right, wrapped.width),
    height: rest.length === 0 ? bottom : below + wrapped.height,
    below,
  };
};
