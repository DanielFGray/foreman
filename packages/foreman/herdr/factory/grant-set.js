// What the Tasks window grants: the picked tasks and the unfinished tasks they
// wait for, the confirmation that lists them, and what the Grant and Revoke
// buttons offer. Pure, so `bun test` runs it; `tasks-window.js` draws it and
// sends the RPCs.
//
// `graph` is a `GraphView` (`src/pipeline-graph-view.ts`): each item's
// `waitsFor` lists the unfinished items it waits for, shown or not, and `grant`
// is the covering grant or null.

// The picks after a click on `id`. A plain click picks that task alone, or
// clears the pick when it was the only one; an additive click (shift) adds or
// removes it among the others.
export const pickedAfter = (picks, id, additive) => {
  if (additive) {
    const next = new Set(picks);
    if (!next.delete(id)) next.add(id);
    return next;
  }
  return picks.size === 1 && picks.has(id) ? new Set() : new Set([id]);
};

// The picks that are still items of the graph, after it was loaded again.
export const picksIn = (picks, graph) => {
  const ids = new Set(graph.items.map((item) => item.id));
  return new Set([...picks].filter((id) => ids.has(id)));
};

// The tasks a grant covers: each pick and, walking `waitsFor` through the
// graph's items, every task a pick waits for, prerequisites before the tasks
// that wait for them. A task already granted keeps its grant and is left out.
// A prerequisite that is not an item of the graph is `{ id, title: null,
// outside: true }`: it is still unfinished, but the view does not show it.
export const grantSetOf = (picks, graph) => {
  const byId = new Map(graph.items.map((item) => [item.id, item]));
  const seen = new Set();
  const tasks = [];
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const item = byId.get(id);
    if (item === undefined) {
      tasks.push({ id, title: null, outside: true });
      return;
    }
    for (const blocker of item.waitsFor) visit(blocker);
    if (item.grant === null) tasks.push({ id, title: item.title, outside: false });
  };
  for (const id of picks) visit(id);
  return tasks;
};

// The confirmation's lines: a heading, then one line per task.
export const confirmLines = (tasks) => [
  `This grants ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}:`,
  ...tasks.map((task) =>
    task.outside ? `${task.id} (outside this view)` : `${task.id} ${task.title}`,
  ),
];

// What the buttons offer for the picks: `grant` is `{ why }` with the reason
// the button cannot act, or `{ why: null }` when it can; `revoke` is the
// picked tasks that hold a grant, empty when there is nothing to revoke.
export const offerOf = (graph, picks) => {
  const picked = graph.items.filter((item) => picks.has(item.id));
  const revoke = picked.filter((item) => item.grant !== null).map((item) => item.id);
  return { grant: { why: grantWhy(graph, picks) }, revoke };
};

const grantWhy = (graph, picks) => {
  if (graph.grantSteps.length === 0)
    return "Every gated step is already on, so a grant would add nothing.";
  if (picks.size === 0) return "Click a task to pick it; shift-click adds more.";
  if (grantSetOf(picks, graph).length === 0) return "Every picked task is already granted.";
  return null;
};
