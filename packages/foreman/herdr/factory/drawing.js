// One project's production line: its pipeline as foreman lays it out
// (`DrawingView` in `src/pipeline-view.ts`: blocks and wire routes in pixels),
// with the project's tokens at the blocks they stand at. Tokens with no block
// (blocked and landed tasks, or a block the drawing lacks) stand in a strip
// above it, blocked first.
//
// Every length is multiplied by `z`, the floor's zoom: GPUI has no transform
// that scales an element, so the drawing scales its own coordinates.
import { div } from "gpui-kit";
import { wiresLayer } from "./parts.js";

export const TOKEN = 12;
const GAP = 3;
const PER_ROW = 6;
const ROWS = 2;
const STRIP = 22;
const STRIP_MAX = 60;
// A block's rate label stands this far above its top edge, clear of the token rows below it.
const STAT_RISE = 12;
// Only blocks that do their work through runs can back up for want of capacity.
const WORKING_KINDS = new Set(["agent", "check"]);

// `draw.block(block, tokens)` draws one block with the tokens at it,
// `draw.token(token, x, y, size)` one token, and `draw.over` is drawn on top of
// the blocks, in the drawing's own coordinates (the editor's "+" buttons).
export const projectDrawing = (t, drawing, tokens, draw, z, blocks = []) => {
  const size = TOKEN * z;
  const step = (TOKEN + GAP) * z;
  const top = STRIP * z;
  const byBlock = tokensByBlock(drawing, tokens);
  const placed = drawing.blocks.flatMap((block) =>
    (byBlock.get(block.id) ?? [])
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
    const count = (byBlock.get(block.id) ?? []).length;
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
    .children(counts)
    .children(rates);
};

// The tokens at each block of the drawing, by block id. A token at a block
// inside an expanded composite stands at the composite; a blocked task, or one
// at no block of the drawing, stands at none.
export const tokensByBlock = (drawing, tokens) => {
  const blockOf = (node) =>
    drawing.blocks.find((block) => block.id === node || block.covers?.includes(node))?.id;
  const byBlock = new Map();
  for (const token of tokens) {
    const block = token.node === null || token.lane === "blocked" ? undefined : blockOf(token.node);
    if (block === undefined) continue;
    byBlock.set(block, [...(byBlock.get(block) ?? []), token]);
  }
  return byBlock;
};

// Each drawn block's production numbers, by block id: `perHour` (the BlockStats
// at the block or at a block it covers), `waiting` (tokens in the waiting
// state; a running task is being worked) and `bottleneck`. The bottleneck is
// the agent or check block with the longest queue per unit of rate; a rate of
// zero counts as infinite and ties go to the earlier block. At most one.
export const blockStatsOf = (drawing, tokens, blocks) => {
  const byBlock = tokensByBlock(drawing, tokens);
  const stats = new Map(
    drawing.blocks.map((block) => [
      block.id,
      {
        perHour: blocks
          .filter((stat) => stat.node === block.id || block.covers?.includes(stat.node))
          .reduce((sum, stat) => sum + stat.perHour, 0),
        waiting: (byBlock.get(block.id) ?? []).filter((token) => token.state === "waiting").length,
        bottleneck: false,
      },
    ]),
  );
  let worst;
  let worstLoad = 0;
  for (const block of drawing.blocks) {
    const stat = stats.get(block.id);
    if (!WORKING_KINDS.has(block.kind) || stat.waiting === 0) continue;
    const load = stat.perHour === 0 ? Infinity : stat.waiting / stat.perHour;
    if (worst === undefined || load > worstLoad) {
      worst = stat;
      worstLoad = load;
    }
  }
  if (worst !== undefined) worst.bottleneck = true;
  return stats;
};

const statText = (stat) => {
  if (stat === undefined) return null;
  const parts = [
    stat.perHour > 0 ? `${Number(stat.perHour.toFixed(1))}/h` : null,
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
