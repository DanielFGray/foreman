/**
 * The graph report `pipeline graph --json` prints, as Schemas. Browser-safe:
 * the pure rules in `pipeline-graph.ts` build it, and the page decodes it.
 */
import { Schema as S } from "effect";
import type { TaskState } from "tasks/item";

/** A task or epic in the graph, placed in its column and row. */
export const GraphItemView = S.Struct({
  id: S.String,
  title: S.String,
  type: S.Literals(["task", "epic"]),
  status: S.String,
  priority: S.Finite,
  parent: S.NullOr(S.String),
  /** 0 for an item no shown item blocks; else one past its furthest shown blocker. */
  column: S.Int,
  /** Its place within the column, from 0 at the top. */
  row: S.Int,
  /** Every unfinished item it waits for, shown or not. */
  waitsFor: S.Array(S.String),
});
export type GraphItemView = typeof GraphItemView.Type;

/** A dependency between two shown items: `item` waits for `dependsOn`. */
export const EdgeView = S.Struct({ item: S.String, dependsOn: S.String });

export const GraphView = S.Struct({
  project: S.String,
  items: S.Array(GraphItemView),
  /** The edges between shown items. */
  edges: S.Array(EdgeView),
});
export type GraphView = typeof GraphView.Type;

/** The statuses a graph shows when none are asked for: the work still to do. */
export const GRAPH_STATUSES: ReadonlyArray<TaskState> = ["open", "in_progress"];

/** The statuses that resolve a dependency: its blocker no longer holds anything back. */
export const FINISHED: ReadonlySet<string> = new Set(["done", "canceled"]);
