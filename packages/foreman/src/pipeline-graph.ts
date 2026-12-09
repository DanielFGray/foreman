// A project's work as a graph, for a front end to draw: each task and epic in
// a column right of the items it waits for, the modes its scopes set, and the
// steps the project's pipeline gates on. The front end picks no steps itself:
// sending a card through sets the task's own mode to `on` for `heldSteps`.
// The page places its folded and filtered graph again with `placeGraph`, so
// the rule has one home.
import { Option } from "effect";
import type { Item } from "tasks";
import { columnsOf, type Dependency } from "tasks/graph";
import type { Pipeline } from "./pipeline.ts";
import {
  chainFor,
  modeFor,
  modeForTask,
  type Policy,
  type ScopeChains,
  type Step,
  type StepMode,
  STEPS,
} from "./policy.ts";
import { FINISHED, type GraphItemModes, type GraphView } from "./pipeline-graph-view.ts";

/** What `graphReport` reads. */
export interface GraphWorld {
  readonly project: string;
  /** The project's tasks and epics in the statuses asked for. */
  readonly items: ReadonlyArray<Item>;
  /** Every dependency from the project's items. */
  readonly dependencies: ReadonlyArray<Dependency>;
  /** The status of each blocker the edges name, in any project. */
  readonly statusOf: (id: string) => string | undefined;
  readonly policy: Policy;
  /** Each task's scopes, most specific first (`scopeChainsOf`). */
  readonly scopeChains: ScopeChains;
  readonly pipeline: Pipeline;
  /** The ids of the project's ready work in the dispatcher's queue order (`queueFrom`). */
  readonly queue: ReadonlyArray<string>;
}

/**
 * The project's graph, with the modes each item's scopes set (`modesOf`).
 */
export const graphReport = (world: GraphWorld): GraphView => {
  const { project, items, dependencies, statusOf, policy, scopeChains, pipeline, queue } = world;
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
  const { steps, heldSteps } = gatedSteps(pipeline, policy, project);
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
      modes: modesOf(policy, scopeChains, item, steps),
    })),
    edges,
    steps,
    heldSteps,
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

/**
 * Each step a gate in the pipeline names, with its mode for the project, and
 * the steps the policy holds there (`ask` or `off`): the ones a front end can
 * widen for a task by setting the task's own mode to `on`. When every gated
 * step is on, a drop gives nothing, so a pane takes none.
 */
export const gatedSteps = (
  pipeline: Pipeline,
  policy: Policy,
  project: string,
): Pick<GraphView, "steps" | "heldSteps"> => {
  const gated = new Set(
    pipeline.nodes.flatMap((node) => (node.kind === "gate" ? [node.step] : [])),
  );
  const steps = STEPS.filter((step) => gated.has(step)).map((step) => ({
    step,
    mode: modeFor(policy, project, step),
  }));
  return { steps, heldSteps: steps.filter(({ mode }) => mode !== "on").map(({ step }) => step) };
};

/**
 * Each gated step's effective mode for an item, and the scope that decided it
 * (`modeForTask`): the task's own, then its nearest epic's, then outer epics',
 * then its project's, then the default. An epic is never dispatched itself,
 * so its modes are the ones its own scope holds.
 */
export const modesOf = (
  policy: Policy,
  scopeChains: ScopeChains,
  item: Item,
  steps: ReadonlyArray<{ readonly step: Step; readonly mode: StepMode }>,
): ReadonlyArray<GraphItemModes> => {
  if (item.type === "epic") {
    const own = policy.scopes[item.id] ?? {};
    return steps
      .filter(({ step }) => own[step] !== undefined)
      .map(({ step }) => ({ step, mode: own[step]!, scope: item.id }));
  }
  return steps.map(({ step }) => {
    const { mode, scope } = modeForTask(policy, chainFor(scopeChains, item.id), item, step);
    return { step, mode, scope: scope ?? null };
  });
};
