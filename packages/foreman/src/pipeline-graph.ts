// A project's work as a graph, for a front end to draw: each task and epic in
// a column right of the items it waits for, the grant that covers it, and the
// steps the project's pipeline gates on. The front end picks no steps itself:
// sending a card through grants it `grantSteps`. The page places its folded
// and filtered graph again with `placeGraph`, so the rule has one home.
import { Option } from "effect";
import type { Item } from "tasks";
import { columnsOf, type Dependency } from "tasks/graph";
import type { Pipeline } from "./pipeline.ts";
import {
  type Grant,
  modeFor,
  permit,
  type Policy,
  type Scopes,
  type Step,
  STEPS,
} from "./policy.ts";
import { type CoveringGrantView, FINISHED, type GraphView } from "./pipeline-graph-view.ts";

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
  readonly scopes: Scopes;
  readonly pipeline: Pipeline;
  /** The ids of the project's ready work in the dispatcher's queue order (`queueFrom`). */
  readonly queue: ReadonlyArray<string>;
}

/**
 * The project's graph, with the grant that covers each item (`coveringOf`).
 */
export const graphReport = (world: GraphWorld): GraphView => {
  const { project, items, dependencies, statusOf, policy, scopes, pipeline, queue } = world;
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
  const { steps, grantSteps } = gatedSteps(pipeline, policy, project);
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
      grant: coveringOf(policy, scopes, item, grantSteps),
    })),
    edges,
    steps,
    grantSteps,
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
 * the steps a grant from a pane gives: the gated steps that are not on. When
 * every gated step is on, a grant gives nothing, so a pane takes no drop.
 */
export const gatedSteps = (
  pipeline: Pipeline,
  policy: Policy,
  project: string,
): Pick<GraphView, "steps" | "grantSteps"> => {
  const gated = new Set(
    pipeline.nodes.flatMap((node) => (node.kind === "gate" ? [node.step] : [])),
  );
  const steps = STEPS.filter((step) => gated.has(step)).map((step) => ({
    step,
    mode: modeFor(policy, project, step),
  }));
  return { steps, grantSteps: steps.filter(({ mode }) => mode !== "on").map(({ step }) => step) };
};

/**
 * The grant that lets the dispatcher take `grantSteps` for an item. For a
 * task it is what `permit` answers for each step, so a spent count or a grant
 * on other steps marks nothing. An epic is never dispatched itself, so its
 * grant is the one on its own id, which is the one a revoke on its card
 * removes.
 */
export const coveringOf = (
  policy: Policy,
  scopes: Scopes,
  item: Item,
  grantSteps: ReadonlyArray<Step>,
): CoveringGrantView | null => {
  const covering = (grant: Grant, steps: ReadonlyArray<Step>): CoveringGrantView => ({
    scope: grant.scope,
    steps,
    left:
      grant.remaining === undefined ? null : Math.max(0, grant.remaining - grant.admitted.length),
  });
  if (item.type === "epic") {
    const own = policy.grants.find((grant) => grant.scope === item.id);
    return own === undefined ? null : covering(own, own.steps);
  }
  const granted = grantSteps.flatMap((step) => {
    const answer = permit(policy, scopes, item, step);
    return answer._tag === "Granted" ? [{ step, scope: answer.scope }] : [];
  });
  const grant = policy.grants.find((one) => one.scope === granted[0]?.scope);
  return grant === undefined
    ? null
    : covering(
        grant,
        granted.map(({ step }) => step),
      );
};
