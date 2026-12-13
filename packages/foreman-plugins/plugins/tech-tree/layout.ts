import type { Graph } from "../../src/foreman-client.ts";
import type { Shape } from "../../src/vocabulary.ts";

export type Task = (typeof Graph.Type)[number];
export interface Filter {
  projects: readonly string[];
  query: string;
  done: boolean;
  status: string;
  priority: string;
  epic: string;
  label: string;
}

export const height = 440;
const w = 174,
  h = 46,
  step = 206,
  row = 58;
/** The least width the drawing is laid out in, whatever room the panel has. */
const leastWidth = 240;
/** The width the drawing and the text boxes take in a room `room` wide. */
export const width = (room: number) => Math.max(leastWidth, Math.floor(room));
type Point = { x: number; y: number };
type Node = Point & { task: Task };
export const status = (t: Task) => (t.dispatch ? "ready" : t.status);
export const summary = (t: Task) =>
  Object.entries(t.children)
    .filter(([, count]) => count)
    .map(([key, count]) => count + " " + key)
    .join(" · ");

function matching(graph: readonly Task[], filter: Filter) {
  const query = filter.query.trim().toLowerCase();
  return graph
    .filter(
      (t) =>
        (!filter.projects.length || filter.projects.includes(t.project)) &&
        (filter.done || t.status !== "done") &&
        (!filter.status || status(t) === filter.status) &&
        (!filter.priority || String(t.priority) === filter.priority) &&
        (!filter.label || t.labels.includes(filter.label)) &&
        (!filter.epic || t.epic === filter.epic || t.id === filter.epic) &&
        [t.id, t.title, ...t.labels].some((s) => s.toLowerCase().includes(query)),
    )
    .sort(
      (a, b) =>
        (a.dispatch?.position ?? Infinity) - (b.dispatch?.position ?? Infinity) ||
        a.priority - b.priority ||
        a.id.localeCompare(b.id),
    );
}
export function layout(graph: readonly Task[], filter: Filter, priority: boolean) {
  const tasks = matching(graph, filter);
  const byId = new Map(graph.map((t) => [t.id, t]));
  const depth = depths(tasks);
  const nodes = new Map<string, Node>();
  const labels: Array<{ text: string; y: number }> = [];
  let top = 0;
  const place = (t: Task, x: number, y: number) =>
    nodes.set(t.id, { task: t, x: x * step, y: top + 28 + y * row });
  if (priority) {
    for (const [d, items] of [...Map.groupBy(tasks, (t) => depth.get(t.id) ?? 0)].sort(
      ([a], [b]) => a - b,
    )) {
      labels.push({ text: `DEPTH ${d}    /    HIGH → LOW`, y: top });
      const rows = Math.ceil(Math.sqrt(items.length / 4));
      items
        .sort((a, b) => a.priority - b.priority)
        .forEach((t, i) => place(t, Math.floor(i / rows), i % rows));
      top += rows * row + 40;
    }
  } else {
    const lanes = Map.groupBy(tasks, (t) => t.epic ?? (t.type === "epic" ? t.id : t.project));
    for (const [lane, items] of lanes) {
      labels.push({ text: byId.get(lane)?.title ?? lane, y: top });
      const columns = Map.groupBy(items, (t) => depth.get(t.id) ?? 0);
      const across = 2;
      let rows = 0;
      for (const [d, column] of columns) {
        column.forEach((t, i) => place(t, d * across + (i % across), Math.floor(i / across)));
        rows = Math.max(rows, Math.ceil(column.length / across));
      }
      top += rows * row + 40;
    }
  }
  const links = Array.from(nodes.values()).flatMap((to) =>
    to.task.blockedBy.flatMap((id) => {
      const from = nodes.get(id);
      return from ? [{ from, to }] : [];
    }),
  );
  const ready = tasks.filter((t) => t.dispatch);
  const frontier = (ready.length ? ready : tasks.slice(0, 1)).map((t) => nodes.get(t.id)!);
  const first = frontier[0] ?? { x: 0, y: 0 };
  // Center the queue's extent while keeping its head within reach on a large backlog.
  const middle = (axis: "x" | "y") => {
    let min = first[axis],
      max = min;
    for (const node of frontier) {
      min = Math.min(min, node[axis]);
      max = Math.max(max, node[axis]);
    }
    return (min + max) / 2;
  };
  return {
    nodes,
    links,
    labels,
    ready,
    first,
    center: { x: middle("x"), y: middle("y") },
  };
}

// Only visible prerequisites take space. Process each edge once, even for long chains.
function depths(tasks: readonly Task[]) {
  const ids = new Set(tasks.map((t) => t.id));
  const pending = new Map(tasks.map((t) => [t.id, t.blockedBy.filter((id) => ids.has(id)).length]));
  const queue = tasks.filter((t) => !pending.get(t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  for (const t of queue) {
    for (const id of t.blocks) {
      const child = byId.get(id);
      if (!child) continue;
      depth.set(id, Math.max(depth.get(id) ?? 0, (depth.get(t.id) ?? 0) + 1));
      const left = (pending.get(id) ?? 0) - 1;
      pending.set(id, left);
      if (!left) queue.push(child);
    }
  }
  return depth;
}

export function drawing(
  tree: ReturnType<typeof layout>,
  width: number,
  offset: Point,
  priority: boolean,
) {
  const start = (axis: "x" | "y", room: number) =>
    Math.max(
      tree.first[axis] - room + 12,
      Math.min(tree.first[axis] - 12, tree.center[axis] - room / 2),
    ) + offset[axis];
  const left = start("x", width - w),
    top = start("y", height - h);
  const shapes: Shape[] = [{ _tag: "Rect", x: 0, y: 0, w: width, h: height, fill: "floor" }];
  const text = (x: number, y: number, text: string, fill: string, size = 13) =>
    shapes.push({ _tag: "Text", x, y, text, fill, size });
  const hits: Node[] = [];
  for (const label of tree.labels) {
    const y = label.y - top;
    if (y < -24 || y >= height) continue;
    shapes.push({ _tag: "Rect", x: 0, y, w: width, h: 23, fill: "surface" });
    text(10, y + 2, short(label.text, Math.floor(width / 10)), "label", 14);
  }
  shapes.push(...connections(tree.links, { left, top, width }, priority));
  for (const node of tree.nodes.values()) {
    const { task: t } = node,
      x = node.x - left,
      y = node.y - top;
    if (x + w < 0 || y + h < 0 || x >= width || y >= height) continue;
    hits.push({ ...node, x, y });
    const role = t.dispatch ? "token_running" : (roles[t.status] ?? "label");
    const counts = summary(t);
    const badge = t.dispatch ? "#" + t.dispatch.position : status(t);
    shapes.push({
      _tag: "Rect",
      x,
      y,
      w,
      h,
      fill: "surface",
      stroke: role,
      tip: [t.title, status(t), counts].filter(Boolean).join("\n"),
    });
    text(x + 7, y + 4, short(t.title, 20), "text_bright");
    text(x + 7, y + 24, short(`${badge}  P${t.priority}  ${counts || t.project}`, 22), role, 12);
  }
  if (!tree.nodes.size) text(18, 18, "No matching tasks", "muted", 16);
  return {
    shapes,
    at: (p: Point) =>
      hits.find((n) => p.x >= n.x && p.x < n.x + w && p.y >= n.y && p.y < n.y + h)?.task,
  };
}
export const short = (s: string, len: number) => (s.length > len ? s.slice(0, len - 1) + "…" : s);

function connections(
  links: ReturnType<typeof layout>["links"],
  { left, top, width }: { left: number; top: number; width: number },
  priority: boolean,
) {
  const lines: Shape[] = [];
  for (const { from, to } of links) {
    const x = from.x - left,
      y = from.y - top,
      u = to.x - left,
      v = to.y - top;
    if (
      Math.max(x, u) + w < 0 ||
      Math.min(x, u) > width ||
      Math.max(y, v) + h < 0 ||
      Math.min(y, v) > height
    )
      continue;
    // Route via the gutters so an intervening task never looks like an endpoint.
    const edge = u <= x ? x : x + w;
    const gutter = edge + (u <= x ? -12 : 12);
    const points: [number, number][] = priority
      ? [
          [edge, y + h / 2],
          [gutter, y + h / 2],
          [gutter, v - 6],
          [u + w / 2, v - 6],
          [u + w / 2, v],
        ]
      : [
          [x + w / 2, y + h],
          [x + w / 2, y + h + 6],
          [u - 12, y + h + 6],
          [u - 12, v + h / 2],
          [u, v + h / 2],
        ];
    lines.push({ _tag: "Polyline", points, stroke: "muted", width: 1.5 });
  }
  return lines;
}

const roles: Partial<Record<Task["status"], string>> = {
  blocked: "token_blocked",
  in_progress: "token_waiting",
  done: "token_landed",
};
