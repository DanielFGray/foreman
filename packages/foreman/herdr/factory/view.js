// The floor's geometry, kept apart from drawing so `bun test` runs it. A mod
// cannot read where an element is and can only scroll a scroll area to reveal
// one of its children, so the floor mirrors its own packing (`masonry`) from
// the lines' measured sizes and scrolls to a rectangle it computed.
//
// A size is { width, height }; a rectangle is { x, y, w, h }, in pixels.

// Where the floor's items land: masonry columns `column` wide, as many as fit
// `width`, each item into the column that is shortest so far (the leftmost of
// equals), so a short card never leaves a row's worth of gap under it. An item
// marked `wide` (an expanded line) stands alone across the floor, below every
// column, and the columns start again under it. The mark is the caller's, not
// a measured width: an item drawn inside a column measures as wide as the
// column, so its width cannot say it belongs outside one. `bands` says how to draw it: an item alone
// (`{ wide: index }`) or columns of indexes (`{ columns: [[index]] }`).
export const masonry = (sizes, width, gap, column) => {
  const count = Math.max(1, Math.floor((width + gap) / (column + gap)));
  const places = [];
  const bands = [];
  let top = 0;
  let heights = null;
  let widest = 0;
  const close = () => {
    if (heights !== null) top += Math.max(...heights);
    heights = null;
  };
  sizes.forEach(({ width: w, height: h, wide }, at) => {
    if (wide === true) {
      close();
      places.push({ x: 0, y: top, w, h });
      bands.push({ wide: at });
      top += h + gap;
    } else {
      if (heights === null) {
        heights = Array(count).fill(0);
        bands.push({ columns: heights.map(() => []) });
      }
      const c = heights.indexOf(Math.min(...heights));
      places.push({ x: c * (column + gap), y: top + heights[c], w, h });
      bands.at(-1).columns[c].push(at);
      heights[c] += h + gap;
    }
    widest = Math.max(widest, places[at].x + w);
  });
  close();
  return { places, bands, width: widest, height: Math.max(0, top - gap) };
};

// The largest zoom in [min, max] at which `lines` (sizes at zoom 1), packed
// in `column`-wide columns at the view's width, fit inside the view. Lengths scale with the zoom, so a
// bisection on the zoom finds it; wrapping makes the fit step, not smooth.
export const fitZoom = (lines, view, gap, column, min, max) => {
  const fits = (z) => {
    const at = masonry(
      lines.map((l) => ({ width: l.width * z, height: l.height * z })),
      view.width,
      gap * z,
      column * z,
    );
    return at.width <= view.width && at.height <= view.height;
  };
  if (fits(max)) return max;
  if (!fits(min)) return min;
  let low = min;
  let high = max;
  for (let i = 0; i < 30; i++) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return low;
};

// The zoom at which a rectangle of `size` (at zoom 1) fills the view.
export const fillZoom = (size, view, min, max) =>
  Math.min(max, Math.max(min, Math.min(view.width / size.width, view.height / size.height)));

// What to reveal for a target: the target, cut to the view's size when it is
// larger, so the scroll shows its top left.
export const revealRect = (rect, view) => ({
  x: rect.x,
  y: rect.y,
  w: Math.min(rect.w, view.width),
  h: Math.min(rect.h, view.height),
});

// Whether the view already shows the whole content (a pixel of slack).
export const viewFits = (content, view) =>
  content.width <= view.width + 1 && content.height <= view.height + 1;

// The overview: every line's rectangle and the view's, scaled into `box`.
// Null when the view fits the content. `offset` is the scroll position.
export const minimapOf = (content, view, offset, places, box) => {
  if (viewFits(content, view)) return null;
  const scale = Math.min(box.width / content.width, box.height / content.height);
  const scaled = (r) => ({ x: r.x * scale, y: r.y * scale, w: r.w * scale, h: r.h * scale });
  return {
    scale,
    width: content.width * scale,
    height: content.height * scale,
    lines: places.map(scaled),
    view: scaled({ x: offset.x, y: offset.y, w: view.width, h: view.height }),
  };
};

// The view-sized rectangle centred on a point of the minimap, kept inside the content.
export const centeredAt = (point, map, view, content) => {
  const at = (p, size, whole) => Math.max(0, Math.min(whole - size, p / map.scale - size / 2));
  return {
    x: at(point.x, view.width, content.width),
    y: at(point.y, view.height, content.height),
    w: view.width,
    h: view.height,
  };
};

// The view-sized rectangle whose top left is `at`, kept inside the content, so
// revealing it scrolls the view exactly there.
export const alignedRect = (at, view, content) => ({
  x: Math.max(0, Math.min(content.width - view.width, at.x)),
  y: Math.max(0, Math.min(content.height - view.height, at.y)),
  w: view.width,
  h: view.height,
});
