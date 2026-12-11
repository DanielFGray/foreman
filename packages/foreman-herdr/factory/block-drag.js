// Where a dragged block lands: the block's place plus how far the pointer
// moved, in the drawing's own lengths, snapped to the layout grid. The floor
// sends the result as the PipelineEdit change `Move`.
//
// This module uses no herdr-app globals, so `bun test` runs it.

// The grid blocks snap to: `PAD` in `packages/foreman/src/pipeline-layout.ts`, the margin the
// belt layout leaves round a drawing, so a snapped block stands on its lines.
export const GRID = 12;

// `value` on the nearest grid line, never before the drawing's edge (a
// position is zero or more).
export const snap = (value) => Math.max(0, Math.round(value / GRID) * GRID);

// Where `block` lands when the pointer goes from `from` to `at` (drawn
// lengths) on a floor at zoom `z`.
export const droppedAt = (block, from, at, z) => ({
  x: snap(block.x + (at.x - from.x) / z),
  y: snap(block.y + (at.y - from.y) / z),
});

// The `Move` change for the drop, or null when the block stays where it is.
export const moveOf = (block, from, at, z) => {
  const to = droppedAt(block, from, at, z);
  return to.x === block.x && to.y === block.y ? null : { _tag: "Move", id: block.id, ...to };
};
