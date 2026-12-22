// Where the floor's cards stand. The cards flow in one order (foreman's
// `FloorLayout.order`, then the floor's own order for cards it does not name)
// through columns that fill the floor's width, each card into the shortest
// column. A drag moves a card to another place in that order. This module
// uses no herdr-app globals, so `bun test` runs it.

import { masonry } from "./view.js";

// The space between two cards, at zoom 1.
export const CARD_GAP = 16;

// How many columns at least `least` wide fit in `width`, and the width each
// takes so they fill it exactly. A floor narrower than one column gets one,
// `least` wide, and scrolls.
export const columnsOf = (width, gap, least) => {
  const count = Math.max(1, Math.floor((width + gap) / (least + gap)));
  return { count, width: Math.max(least, (width - (count - 1) * gap) / count) };
};

// Where each card stands, in drawing pixels. `cards` is `{ key, h }` in
// order; every card is `column` wide. Answers `{ places, width, height }`: a
// place `{ x, y, w, h }` per card in order, and the extent of everything.
export const arrange = (cards, width, gap, column) =>
  masonry(
    cards.map((card) => ({ width: column, height: card.h })),
    width,
    gap,
    column,
  );

// Where a card dropped with its centre at `point` goes: before or after the
// standing card whose centre is nearest, as `{ key, after }`, or null on an
// empty floor. `places` is `{ key, x, y, w, h }`, in the same units as `point`.
export const dropAt = (places, point) => {
  let best = null;
  for (const place of places) {
    const centre = { x: place.x + place.w / 2, y: place.y + place.h / 2 };
    const distance = Math.hypot(point.x - centre.x, point.y - centre.y);
    if (best === null || distance < best.distance)
      best = { key: place.key, after: point.y > centre.y, distance };
  }
  return best === null ? null : { key: best.key, after: best.after };
};

// `order` with `key` moved to just before or after `target.key`.
export const reordered = (order, key, target) => {
  const rest = order.filter((one) => one !== key);
  if (target === null || target.key === key) return order;
  const at = rest.indexOf(target.key);
  if (at < 0) return order;
  return [...rest.slice(0, at + (target.after ? 1 : 0)), key, ...rest.slice(at + (target.after ? 1 : 0))];
};
