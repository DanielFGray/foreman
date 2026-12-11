// One project's production line: its pipeline as foreman lays it out
// (`DrawingView` in `packages/foreman/src/pipeline-view.ts`: blocks and wire routes in pixels),
// with the project's tokens at the blocks they stand at. Tokens with no block
// (blocked and landed tasks, or a block the drawing lacks) stand in a strip
// above it, blocked first. A waiting token stands on the wire it arrived by,
// queued in front of its block (`beltsOf`); the others stand in rows under it.
//
// Every length is multiplied by `z`, the floor's zoom: GPUI has no transform
// that scales an element, so the drawing scales its own coordinates.
import { div } from "gpui-kit";
import { wiresLayer } from "./parts.js";
import { BELT_MAX, beltsOf, beltSlots, blockStatsOf, GAP, TOKEN, tokensByBlock } from "./floor.js";

const PER_ROW = 6;
const ROWS = 2;
const STRIP = 22;
const STRIP_MAX = 60;
// A block's rate label stands this far above its top edge, clear of the token rows below it.
const STAT_RISE = 12;

// `draw.block(block, tokens)` draws one block with the tokens at it,
// `draw.token(token, x, y, size, wire)` one token (`wire` is the corners of the
// wire it queues on, as top-left positions, for a token on a belt), and `draw.over` is drawn on top of
// the blocks, in the drawing's own coordinates (the editor's "+" buttons).
export const projectDrawing = (t, drawing, tokens, draw, z, blocks = []) => {
  const size = TOKEN * z;
  const step = (TOKEN + GAP) * z;
  const top = STRIP * z;
  const byBlock = tokensByBlock(drawing, tokens);
  const { belts, rows } = beltsOf(drawing, tokens);
  const placed = drawing.blocks.flatMap((block) =>
    (rows.get(block.id) ?? [])
      .slice(0, PER_ROW * ROWS)
      .map((token, k) =>
        draw.token(
          token,
          (block.x + 6) * z + (k % PER_ROW) * step,
          top + (block.y + block.h + 3) * z + Math.floor(k / PER_ROW) * step,
          size,
        ),
      ),
  );
  const counts = drawing.blocks.flatMap((block) => {
    const count = (rows.get(block.id) ?? []).length;
    return count > PER_ROW * ROWS
      ? [
          label(
            t,
            `+${count - PER_ROW * ROWS}`,
            (block.x + 6) * z + PER_ROW * step,
            top + (block.y + block.h + 3) * z,
            z,
          ),
        ]
      : [];
  });
  const queued = belts.flatMap(({ wire, tokens: line, more }) => {
    const slots = beltSlots(wire.points, BELT_MAX + 1);
    return [
      ...line.map((token, k) =>
        draw.token(
          token,
          slots[k].x * z - size / 2,
          top + slots[k].y * z - size / 2,
          size,
          wire.points.map(([x, y]) => [x * z - size / 2, top + y * z - size / 2]),
        ),
      ),
      ...(more > 0
        ? [
            label(
              t,
              `+${more}`,
              slots[BELT_MAX].x * z - size / 2,
              top + slots[BELT_MAX].y * z - size / 2,
              z,
            ),
          ]
        : []),
    ];
  });
  const stats = blockStatsOf(drawing, tokens, blocks);
  const rates = drawing.blocks.flatMap((block) => {
    const text = statText(stats.get(block.id));
    return text === null
      ? []
      : [
          label(
            t,
            text,
            (block.x + 6) * z,
            top + (block.y - STAT_RISE) * z,
            z,
            stats.get(block.id).bottleneck ? t.blocked : t.muted,
          ),
        ];
  });
  const shown = new Set([...byBlock.values()].flat());
  const loose = tokens
    .filter((token) => !shown.has(token))
    .sort((a, b) => Number(b.lane === "blocked") - Number(a.lane === "blocked"));
  const strip = loose.slice(0, STRIP_MAX).map((token, k) => draw.token(token, k * step, 0, size));
  const more =
    loose.length > STRIP_MAX
      ? [label(t, `+${loose.length - STRIP_MAX}`, STRIP_MAX * step, 0, z)]
      : [];
  return div()
    .relative()
    .w(Math.max(drawing.width * z, Math.min(loose.length, STRIP_MAX) * step + 30 * z))
    .h(top + drawing.height * z + ROWS * step + 6 * z)
    .children(strip)
    .children(more)
    .child(
      div()
        .absolute()
        .left(0)
        .top(top)
        .w(drawing.width * z)
        .h(drawing.height * z)
        .child(wiresLayer(drawing, z, t))
        .children(drawing.blocks.map((block) => draw.block(block, byBlock.get(block.id) ?? [])))
        .children(draw.over),
    )
    .children(placed)
    .children(queued)
    .children(counts)
    .children(rates);
};

const statText = (stat) => {
  if (stat === undefined) return null;
  const parts = [
    stat.perHour > 0
      ? `${Number(stat.perHour.toFixed(1))}/h${stat.time === null ? "" : ` · ${Math.round(stat.time.p50)}m`}`
      : null,
    stat.waiting > 0 ? `${stat.waiting} waiting` : null,
    stat.bottleneck ? "bottleneck" : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
};

const label = (t, text, x, y, z, color = t.muted) =>
  div()
    .absolute()
    .left(x)
    .top(y)
    .text_size(10 * z)
    .text_color(color)
    .child(text);
