import { describe, expect, test } from "bun:test";
import {
  alignedRect,
  centeredAt,
  fillZoom,
  fitZoom,
  masonry,
  minimapOf,
  revealRect,
  viewFits,
} from "./view.js";

const size = (width, height) => ({ width, height });

describe("masonry", () => {
  test("puts each card in the shortest column, so a short card leaves no row gap", () => {
    // Two columns of 100: a tall card, then short ones fill under the short side.
    const { places, width, height } = masonry(
      [size(100, 200), size(100, 50), size(100, 50), size(100, 50)],
      250,
      10,
      100,
    );
    expect(places.map((p) => [p.x, p.y])).toEqual([
      [0, 0],
      [110, 0],
      [110, 60],
      [110, 120],
    ]);
    expect(width).toBe(210);
    expect(height).toBe(200);
  });

  test("a wide item stands alone, and the columns restart under it", () => {
    const { places, bands, height } = masonry(
      [size(100, 30), size(100, 80), { ...size(400, 20), wide: true }, size(100, 10)],
      250,
      10,
      100,
    );
    expect(places.map((p) => [p.x, p.y])).toEqual([
      [0, 0],
      [110, 0],
      [0, 90],
      [0, 120],
    ]);
    expect(bands).toEqual([{ columns: [[0], [1]] }, { wide: 2 }, { columns: [[3], []] }]);
    expect(height).toBe(130);
  });

  test("an item is wide by its mark, not its width, so a line drawn in a column can leave it", () => {
    const { bands } = masonry([{ ...size(100, 30), wide: true }, size(300, 10)], 250, 10, 100);
    expect(bands).toEqual([{ wide: 0 }, { columns: [[1], []] }]);
  });

  test("a view narrower than one column still has one column", () => {
    const { places } = masonry([size(100, 10), size(100, 10)], 50, 10, 100);
    expect(places.map((p) => [p.x, p.y])).toEqual([
      [0, 0],
      [0, 20],
    ]);
  });

  test("no items make an empty floor", () => {
    expect(masonry([], 100, 10, 50)).toEqual({ places: [], bands: [], width: 0, height: 0 });
  });
});

describe("fitZoom", () => {
  const view = size(400, 300);
  const fitsAt = (lines, z) => {
    const at = masonry(
      lines.map((l) => size(l.width * z, l.height * z)),
      view.width,
      10 * z,
      300 * z,
    );
    return at.width <= view.width + 0.01 && at.height <= view.height + 0.01;
  };

  test("is the largest zoom at which the wrapped lines fit the view", () => {
    const lines = [size(300, 200), size(300, 200)];
    const z = fitZoom(lines, view, 10, 300, 0.4, 2);
    expect(z).toBeGreaterThan(0.4);
    expect(fitsAt(lines, z)).toBe(true);
    expect(fitsAt(lines, z + 0.02)).toBe(false);
  });

  test("clamps to the zoom limits", () => {
    expect(fitZoom([size(10, 10)], view, 10, 10, 0.4, 2)).toBe(2);
    expect(fitZoom([size(9000, 9000)], view, 10, 9000, 0.4, 2)).toBe(0.4);
    expect(fitZoom([], view, 10, 10, 0.4, 2)).toBe(2);
  });
});

describe("fillZoom", () => {
  test("scales a rectangle to fill the tighter side of the view, within limits", () => {
    expect(fillZoom(size(200, 100), size(400, 400), 0.4, 2)).toBe(2);
    expect(fillZoom(size(800, 100), size(400, 400), 0.4, 2)).toBe(0.5);
    expect(fillZoom(size(8000, 100), size(400, 400), 0.4, 2)).toBe(0.4);
  });
});

describe("revealRect", () => {
  test("keeps a rectangle that fits and cuts a larger one to the view's size", () => {
    const rect = { x: 10, y: 20, w: 100, h: 50 };
    expect(revealRect(rect, size(400, 300))).toEqual(rect);
    expect(revealRect(rect, size(60, 30))).toEqual({ x: 10, y: 20, w: 60, h: 30 });
  });
});

describe("viewFits", () => {
  test("holds when the content is no larger than the view, with a pixel of slack", () => {
    expect(viewFits(size(400, 300), size(400, 300))).toBe(true);
    expect(viewFits(size(401, 301), size(400, 300))).toBe(true);
    expect(viewFits(size(500, 300), size(400, 300))).toBe(false);
    expect(viewFits(size(400, 340), size(400, 300))).toBe(false);
  });
});

describe("minimapOf", () => {
  const content = size(1000, 500);
  const view = size(250, 250);
  const places = [
    { x: 0, y: 0, w: 500, h: 500 },
    { x: 500, y: 0, w: 500, h: 250 },
  ];

  test("is hidden when the view already shows the whole content", () => {
    expect(minimapOf(content, content, { x: 0, y: 0 }, places, size(200, 100))).toBeNull();
  });

  test("scales the content into the box and places the view rectangle", () => {
    const map = minimapOf(content, view, { x: 500, y: 250 }, places, size(200, 200));
    expect(map.scale).toBe(0.2);
    expect(map.width).toBe(200);
    expect(map.height).toBe(100);
    expect(map.lines[1]).toEqual({ x: 100, y: 0, w: 100, h: 50 });
    expect(map.view).toEqual({ x: 100, y: 50, w: 50, h: 50 });
  });

  test("a click maps back to a view-sized rectangle centred there, inside the content", () => {
    const map = minimapOf(content, view, { x: 0, y: 0 }, places, size(200, 200));
    expect(centeredAt({ x: 100, y: 50 }, map, view, content)).toEqual({
      x: 375,
      y: 125,
      w: 250,
      h: 250,
    });
    expect(centeredAt({ x: 0, y: 0 }, map, view, content)).toEqual({ x: 0, y: 0, w: 250, h: 250 });
    expect(centeredAt({ x: 200, y: 100 }, map, view, content)).toEqual({
      x: 750,
      y: 250,
      w: 250,
      h: 250,
    });
  });
});

describe("alignedRect", () => {
  test("is a view-sized rectangle at the point, kept inside the content", () => {
    const view = size(250, 250);
    const content = size(1000, 500);
    expect(alignedRect({ x: 100, y: 50 }, view, content)).toEqual({
      x: 100,
      y: 50,
      w: 250,
      h: 250,
    });
    expect(alignedRect({ x: 900, y: 400 }, view, content)).toEqual({
      x: 750,
      y: 250,
      w: 250,
      h: 250,
    });
    expect(alignedRect({ x: 0, y: 0 }, view, size(100, 100))).toEqual({
      x: 0,
      y: 0,
      w: 250,
      h: 250,
    });
  });
});
