/**
 * The graph report `pipeline graph --json` prints, as Schemas. Browser-safe:
 * the pure rules in `pipeline-graph.ts` build it, and the page decodes it.
 */
import { Schema as S } from "effect";
import type { TaskState } from "tasks/item";
import { STEP_MODES, STEPS } from "./policy.ts";

const Step = S.Literals(STEPS);

/**
 * One gated step's effective mode for an item, and the scope that decided it:
 * the item's own id or an epic's when a scope set it, null when the project's
 * or the default did.
 */
export const GraphItemModes = S.Struct({
  step: Step,
  mode: S.Literals(STEP_MODES),
  scope: S.NullOr(S.String),
});
export type GraphItemModes = typeof GraphItemModes.Type;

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
  /** Each gated step's effective mode for the item, and the scope that decided it. */
  modes: S.Array(GraphItemModes),
});
export type GraphItemView = typeof GraphItemView.Type;

/** A dependency between two shown items: `item` waits for `dependsOn`. */
export const EdgeView = S.Struct({ item: S.String, dependsOn: S.String });

export const GraphView = S.Struct({
  project: S.String,
  items: S.Array(GraphItemView),
  /** The edges between shown items. */
  edges: S.Array(EdgeView),
  /** Each step a gate in the project's pipeline names, with its mode for the project. */
  steps: S.Array(S.Struct({ step: Step, mode: S.Literals(STEP_MODES) })),
  /** The gated steps the policy holds at project level: the ones a task's own mode can widen. */
  heldSteps: S.Array(Step),
});
export type GraphView = typeof GraphView.Type;

/** The statuses a graph shows when none are asked for: the work still to do. */
export const GRAPH_STATUSES: ReadonlyArray<TaskState> = ["open", "in_progress"];

/** The statuses that resolve a dependency: its blocker no longer holds anything back. */
export const FINISHED: ReadonlySet<string> = new Set(["done", "canceled"]);
