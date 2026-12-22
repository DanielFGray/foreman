// A project's work as a graph, for a front end to draw: each task and epic in
// a column right of the items it waits for. The front end picks no steps
// itself. The page places its folded and filtered graph again with
// `placeGraph`, so the rule has one home.
import { Option } from "effect";
import type { Item } from "tasks";
import { columnsOf, type Dependency } from "tasks/graph";
import type { Pipeline } from "./pipeline.ts";
import { FINISHED, type GraphView } from "./pipeline-graph-view.ts";

/** What `graphReport` reads. */
export interface GraphWorld {
  readonly project: string;
  /** The project's tasks and epics in the statuses asked for. */
  readonly items: ReadonlyArray<Item>;
  /** Every dependency from the project's items. */
  readonly dependencies: ReadonlyArray<Dependency>;
  /** The status of each blocker the edges name, in any project. */
  readonly statusOf: (id: string) => string | undefined;
  readonly pipeline: Pipeline;
  /** The ids of the project's ready work in the dispatcher's queue order (`queueFrom`). */
  readonly queue: ReadonlyArray<string>;
}

/** The project's graph, with each item placed by what it waits for. */
export const graphReport = (world: GraphWorld): GraphView => {
  const { project, items, dependencies, statusOf, queue } = world;
  const rankOf = new Map(queue.map((id, index) => [id, index]));
  const shown = new Set(items.map((item) => item.id));
  const unfinished = dependencies.filter(
    (edge) => !FINISHED.has(statusOf(edge.dependsOn) ?? "done"),
  );
  const edges = dependencies.filter((edge) => shown.has(edge.item) && shown.has(edge.dependsOn));
  const placed = placeGraph(
    items.map((item) => ({
      item,
      id: item.id,
      priority: item.priority,
      parent: Option.getOrNull(item.parent),
      rank: rankOf.get(item.id),
    })),
    edges,
  );
  return {
    project,
    items: placed.map(({ item, parent, column, row }) => ({
      id: item.id,
      title: item.title,
      type: item.type,
      status: item.status,
      priority: item.priority,
      parent,
      column,
      row,
      waitsFor: unfinished.filter((edge) => edge.item === item.id).map((edge) => edge.dependsOn),
    })),
    edges,
  };
};

/** What placement reads of a node. */
export interface Placeable {
  readonly id: string;
  readonly priority: number;
  /** The node's epic, which keeps a family together in a column. */
  readonly parent: string | null;
  /** Position in the dispatcher's queue; absent for work the queue does not hold. */
  readonly rank?: number | undefined;
}

/**
 * Puts each node in a column one past its furthest blocker among `nodes`, and
 * gives it a row in that column: queued nodes first, in queue rank, then the
 * rest by priority, then epic, then id. Returns the nodes in that order. An edge to a node not in `nodes` places nothing.
 */
export const placeGraph = <A extends Placeable>(
  nodes: ReadonlyArray<A>,
  edges: ReadonlyArray<Dependency>,
): ReadonlyArray<A & { readonly column: number; readonly row: number }> => {
  const columns = columnsOf(
    nodes.map((node) => node.id),
    edges,
  );
  const ordered = [...nodes].sort(
    (a, b) =>
      (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
      a.priority - b.priority ||
      (a.parent ?? a.id).localeCompare(b.parent ?? b.id) ||
      a.id.localeCompare(b.id),
  );
  const filled = new Map<number, number>();
  return ordered.map((node) => {
    const column = columns.get(node.id) ?? 0;
    const row = filled.get(column) ?? 0;
    filled.set(column, row + 1);
    return { ...node, column, row };
  });
};
