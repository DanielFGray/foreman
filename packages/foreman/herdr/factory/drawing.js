// One project's production line: its pipeline as foreman lays it out
// (`DrawingView` in `src/pipeline-view.ts`: blocks and wire routes in pixels),
// with the project's tokens at the blocks they stand at. Tokens with no block
// (blocked and landed tasks, or a block the drawing lacks) stand in a strip
// above it, blocked first.
//
// Every length is multiplied by `z`, the floor's zoom: GPUI has no transform
// that scales an element, so the drawing scales its own coordinates.
import { div, PathBuilder } from "gpui-kit";
import { h_flex } from "gpui-base";

export const TOKEN = 12;
const GAP = 3;
const PER_ROW = 6;
const ROWS = 2;
const STRIP = 22;
const STRIP_MAX = 60;

// `drawToken(token, x, y, size)` draws one token at a place in the line.
export const projectDrawing = (t, drawing, tokens, drawToken, z) => {
  const size = TOKEN * z;
  const step = (TOKEN + GAP) * z;
  const top = STRIP * z;
  // A composite instance stands for the expanded blocks it covers.
  const blockOf = (node) =>
    drawing.blocks.find((block) => block.id === node || block.covers?.includes(node))?.id;
  const byBlock = new Map();
  for (const token of tokens) {
    const block = token.node === null || token.lane === "blocked" ? undefined : blockOf(token.node);
    if (block === undefined) continue;
    byBlock.set(block, [...(byBlock.get(block) ?? []), token]);
  }
  const placed = drawing.blocks.flatMap((block) =>
    (byBlock.get(block.id) ?? [])
      .slice(0, PER_ROW * ROWS)
      .map((token, k) =>
        drawToken(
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
  const shown = new Set([...byBlock.values()].flat());
  const loose = tokens
    .filter((token) => !shown.has(token))
    .sort((a, b) => Number(b.lane === "blocked") - Number(a.lane === "blocked"));
  const strip = loose.slice(0, STRIP_MAX).map((token, k) => drawToken(token, k * step, 0, size));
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
        .child(wiresLayer(t, drawing, z))
        .children(drawing.blocks.map((block) => blockCard(t, block, z))),
    )
    .children(placed)
    .children(counts);
};

const label = (t, text, x, y, z) =>
  div()
    .absolute()
    .left(x)
    .top(y)
    .text_size(10 * z)
    .text_color(t.muted)
    .child(text);

// Every wire as one stroked path, with its label at its anchor; a wire back
// against the flow draws dashed.
const wiresLayer = (t, drawing, z) => {
  const paths = drawing.wires.map((wire) => {
    const [first, ...rest] = wire.points;
    let path = PathBuilder.stroke(1.5 * z);
    if (wire.back) path = path.dash_array([4 * z, 3 * z]);
    path = path.move_to(first[0] * z, first[1] * z);
    for (const [x, y] of rest) path = path.line_to(x * z, y * z);
    return window.paint_path(path.build(), t.border).absolute().left(0).top(0).size_full();
  });
  const labels = drawing.wires
    .filter((wire) => wire.label !== "")
    .map((wire) =>
      div()
        .absolute()
        .left((wire.anchor[0] - 50) * z)
        .top((wire.anchor[1] - 14) * z)
        .w(100 * z)
        .flex()
        .justify_center()
        .child(
          div()
            .text_size(10 * z)
            .text_color(t.muted)
            .child(wire.label),
        ),
    );
  return div()
    .absolute()
    .left(0)
    .top(0)
    .size_full()
    .children([...paths, ...labels]);
};

const blockCard = (t, block, z) =>
  h_flex()
    .absolute()
    .left(block.x * z)
    .top(block.y * z)
    .w(block.w * z)
    .h(block.h * z)
    .px(6 * z)
    .gap(4 * z)
    .items_center()
    .rounded(5 * z)
    .border(1)
    .border_color(t.border)
    .bg(t.surface)
    .text_size(11 * z)
    .child(div().child(block.icon))
    .child(
      div()
        .flex_1()
        .truncate()
        .child(block.summary || block.id),
    );
