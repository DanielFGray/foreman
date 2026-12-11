// The Tasks window's tech tree, as pure data: where each task stands, which
// lines join them, which epics frame them and what state each node is in.
// `tasks-window.js` draws it; `bun test` runs this.
//
// `graph` is a `GraphView` (`packages/foreman/src/pipeline-graph-view.ts`): its items have a
// server-placed `column` and `row`, `waitsFor` (the unfinished items each
// waits for) and `modes`; its edges join two shown items.

import { colorName } from "./chart.js";

export const NODE = { width: 184, height: 46 };
const COLUMN_GAP = 64;
const ROW_GAP = 30;
const MARGIN = 14;
// Room above the top node of a frame for the epic's title, and around the nodes.
const FRAME_HEAD = 18;
const FRAME_PAD = 8;

// Nodes, links and frames in pixels from the top-left corner, with the size
// they fill. A frame's `hue` is the theme colour that names its epic, the same
// for the epic on every reload.
//
// An epic that has tasks in the graph is a frame around them, not a node: the
// server places epics as items of their own, and dropping them would leave
// gaps in their columns, so columns and rows are packed again from the nodes
// that remain. Within a column, an epic's tasks stand together so its frame
// does not cover tasks of another epic. An epic with no task in the graph
// stays a node, so it does not vanish.
export const layoutOf = (graph) => {
  const framed = new Set(
    graph.items
      .filter(
        (item) =>
          item.type === "epic" &&
          graph.items.some((child) => child.parent === item.id && child.type === "task"),
      )
      .map((item) => item.id),
  );
  const drawn = graph.items.filter((item) => !framed.has(item.id));
  const columns = [...new Set(drawn.map((item) => item.column))].sort((a, b) => a - b);
  const nodes = new Map();
  for (const [index, column] of columns.entries()) {
    const here = grouped(
      drawn.filter((item) => item.column === column),
      framed,
    );
    for (const [row, item] of here.entries()) {
      nodes.set(item.id, {
        item,
        x: MARGIN + index * (NODE.width + COLUMN_GAP),
        y: MARGIN + FRAME_HEAD + FRAME_PAD + row * (NODE.height + ROW_GAP),
        ...NODE,
      });
    }
  }
  const links = graph.edges.flatMap((edge) => {
    const to = nodes.get(edge.item);
    const from = nodes.get(edge.dependsOn);
    return to === undefined || from === undefined ? [] : [{ ...edge, points: routeOf(from, to) }];
  });
  const frames = graph.items
    .filter((item) => framed.has(item.id))
    .flatMap((epic) => {
      const inside = [...nodes.values()].filter((node) => node.item.parent === epic.id);
      if (inside.length === 0) return [];
      const left = Math.min(...inside.map((node) => node.x)) - FRAME_PAD;
      const top = Math.min(...inside.map((node) => node.y)) - FRAME_PAD - FRAME_HEAD;
      const right = Math.max(...inside.map((node) => node.x + node.width)) + FRAME_PAD;
      const bottom = Math.max(...inside.map((node) => node.y + node.height)) + FRAME_PAD;
      return [
        { epic, hue: colorName(epic.id), x: left, y: top, width: right - left, height: bottom - top },
      ];
    });
  const all = [...nodes.values(), ...frames];
  return {
    nodes: [...nodes.values()],
    links,
    frames,
    width: Math.max(0, ...all.map((box) => box.x + box.width)) + MARGIN,
    height: Math.max(0, ...all.map((box) => box.y + box.height)) + MARGIN,
  };
};

// A column's items by row, each framed epic's tasks gathered at the place of
// the first of them.
const grouped = (items, framed) => {
  const sorted = [...items].sort((a, b) => a.row - b.row || a.id.localeCompare(b.id));
  const out = [];
  for (const item of sorted) {
    if (out.includes(item)) continue;
    out.push(item);
    if (framed.has(item.parent))
      out.push(...sorted.filter((other) => other !== item && other.parent === item.parent));
  }
  return out;
};

// A line from a prerequisite's right edge to the waiting node's left edge,
// bending halfway across the gap between columns.
const routeOf = (from, to) => {
  const start = [from.x + from.width, from.y + from.height / 2];
  const end = [to.x, to.y + to.height / 2];
  const middle = (start[0] + end[0]) / 2;
  return [start, [middle, start[1]], [middle, end[1]], end];
};

// What a node shows. `token` is the floor's token with the task's key, or
// undefined. `locked` is a task that waits for others; `active` one an agent
// holds (`in_progress`), with `step`, the block its token stands at (its lane
// before it stands at one), or null when the floor has no token for it.
// `scoped` says a scope decides at least one of the item's gated steps.
export const nodeStateOf = (item, token) => ({
  locked: item.waitsFor.length > 0,
  scoped: (item.modes ?? []).some((one) => one.scope !== null),
  active: item.status === "in_progress",
  step: token === undefined ? null : (token.node ?? token.lane),
});

// The tokens by task key.
export const tokenIndex = (tokens) => new Map(tokens.map((token) => [token.key, token]));

// Changes when a task enters, leaves or moves on the floor, so the window knows
// when to ask for the graph again. Ignores the states that change every reading.
export const tokensSignature = (tokens) =>
  tokens
    .map((token) => `${token.key}:${token.lane}:${token.node ?? ""}`)
    .sort()
    .join(",");
