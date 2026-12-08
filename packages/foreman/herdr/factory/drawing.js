// One project's pipeline as foreman lays it out (`DrawingView` in
// `src/pipeline-view.ts`: blocks and wire routes in pixels), with the
// project's tokens on the blocks they stand at. Tokens with no block (blocked
// and landed tasks, or a block the drawing lacks) stand in a strip above it.
import { div, PathBuilder } from "gpui-kit";
import { h_flex } from "gpui-base";

const TOKEN = 12;
const GAP = 3;
const PER_ROW = 6;
const STRIP = 22;

// `drawToken(token, x, y)` draws one token at a place in the drawing.
export const projectDrawing = (t, drawing, tokens, drawToken) => {
  // A composite instance stands for the expanded blocks it covers.
  const blockOf = (node) => drawing.blocks.find((block) => block.id === node || block.covers?.includes(node))?.id;
  const byBlock = new Map();
  for (const token of tokens) {
    const block = token.node === null ? undefined : blockOf(token.node);
    if (block === undefined) continue;
    byBlock.set(block, [...(byBlock.get(block) ?? []), token]);
  }
  const blocks = drawing.blocks.map((block) => blockCard(t, block));
  const placed = drawing.blocks.flatMap((block) =>
    (byBlock.get(block.id) ?? []).slice(0, PER_ROW * 2).map((token, k) =>
      drawToken(token, block.x + 6 + (k % PER_ROW) * (TOKEN + GAP), STRIP + block.y + block.h + 3 + Math.floor(k / PER_ROW) * (TOKEN + GAP)),
    ),
  );
  const counts = drawing.blocks.flatMap((block) => {
    const count = (byBlock.get(block.id) ?? []).length;
    return count > PER_ROW * 2
      ? [div().absolute().left(block.x + block.w - 30).top(STRIP + block.y + block.h + 3).text_size(10).text_color(t.muted).child(`+${count - PER_ROW * 2}`)]
      : [];
  });
  const shown = new Set([...byBlock.values()].flat());
  const loose = tokens.filter((token) => !shown.has(token));
  const strip = loose.slice(0, 60).map((token, k) => drawToken(token, k * (TOKEN + GAP), 0));
  return div()
    .relative()
    .w(Math.max(drawing.width, 60 * (TOKEN + GAP)))
    .h(STRIP + drawing.height + 2 * (TOKEN + GAP) + 8)
    .children(strip)
    .child(div().absolute().left(0).top(STRIP).w(drawing.width).h(drawing.height).child(wiresLayer(t, drawing)).children(blocks))
    .children(placed)
    .children(counts);
};

// Every wire as one stroked path, with its label at its anchor; a wire back
// against the flow draws dashed.
const wiresLayer = (t, drawing) => {
  const paths = drawing.wires.map((wire) => {
    const [first, ...rest] = wire.points;
    let path = PathBuilder.stroke(1.5);
    if (wire.back) path = path.dash_array([4, 3]);
    path = path.move_to(first[0], first[1]);
    for (const [x, y] of rest) path = path.line_to(x, y);
    return window.paint_path(path.build(), t.border).absolute().left(0).top(0).size_full();
  });
  const labels = drawing.wires
    .filter((wire) => wire.label !== "")
    .map((wire) =>
      div().absolute().left(wire.anchor[0] - 50).top(wire.anchor[1] - 14).w(100).flex().justify_center()
        .child(div().text_size(10).text_color(t.muted).child(wire.label)),
    );
  return div().absolute().left(0).top(0).size_full().children([...paths, ...labels]);
};

const blockCard = (t, block) =>
  h_flex()
    .absolute()
    .left(block.x)
    .top(block.y)
    .w(block.w)
    .h(block.h)
    .px(6)
    .gap(4)
    .items_center()
    .rounded(5)
    .border(1)
    .border_color(t.border)
    .bg(t.surface)
    .child(div().child(block.icon))
    .child(div().flex_1().truncate().text_size(11).child(block.summary || block.id));
