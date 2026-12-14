import { Effect, Option } from "effect";
import type { Dependency, Item } from "tasks";
import { queueOf } from "./host.ts";
import type { Published } from "./published-schema.ts";
import type { TaskGraphNode } from "./task-graph-view.ts";
import { Tracker } from "./tracker.ts";

/** Edges belong to the waiting project, so incoming links require reading the other projects too. */
export const taskGraph = (projects: Published["projects"], scope: readonly string[]) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const sources = yield* Effect.forEach(
      projects.filter((p) => p.unreachable === null),
      ({ name }) =>
        Effect.all({ items: tracker.list({ project: name }), edges: tracker.dependencies(name) }),
    );
    const { taskList: queue } = yield* queueOf(Option.none());
    const dispatch = new Map(queue.map(({ id, score }, i) => [id, { position: i + 1, score }]));
    return graphNodes(
      sources.flatMap((s) => s.items),
      sources.flatMap((s) => s.edges),
      scope,
      dispatch,
    );
  });

const graphNodes = (
  items: readonly Item[],
  edges: readonly Dependency[],
  scope: readonly string[],
  dispatch: ReadonlyMap<string, NonNullable<TaskGraphNode["dispatch"]>>,
): TaskGraphNode[] => {
  const ids = new Set(
    items.filter((t) => scope.length === 0 || scope.includes(t.project)).map((t) => t.id),
  );
  const available = new Set(items.map((t) => t.id));
  // Test against the original scope so a neighbor never pulls in its own neighbors.
  const links = edges.filter(
    ({ item, dependsOn }) =>
      available.has(item) && available.has(dependsOn) && (ids.has(item) || ids.has(dependsOn)),
  );
  const incoming = Map.groupBy(links, (e) => e.item);
  const outgoing = Map.groupBy(links, (e) => e.dependsOn);
  const children = Map.groupBy(items, (t) => Option.getOrNull(t.parent));
  return items
    .filter((t) => ids.has(t.id) || incoming.has(t.id) || outgoing.has(t.id))
    .map((t) => {
      const counts = {
        proposed: 0,
        draft: 0,
        open: 0,
        in_progress: 0,
        blocked: 0,
        done: 0,
        canceled: 0,
      };
      for (const child of children.get(t.id) ?? []) counts[child.status]++;
      return {
        id: t.id,
        project: t.project,
        type: t.type,
        title: t.title,
        status: t.status,
        priority: t.priority,
        labels: t.labels,
        epic: Option.getOrNull(t.parent),
        children: counts,
        blockedBy: (incoming.get(t.id) ?? []).map((e) => e.dependsOn),
        blocks: (outgoing.get(t.id) ?? []).map((e) => e.item),
        dispatch: dispatch.get(t.id) ?? null,
      };
    });
};
