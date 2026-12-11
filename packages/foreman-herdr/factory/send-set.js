// What the Tasks window's send-through sets: the picked tasks and the
// unfinished tasks they wait for, the confirmation that lists them, and what
// the Send through and Clear buttons offer. Pure, so `bun test` runs it;
// `tasks-window.js` draws it and sends the RPCs.
//
// `graph` is a `GraphView` (`packages/foreman/src/pipeline-graph-view.ts`): each item's
// `waitsFor` lists the unfinished items it waits for, shown or not, `modes`
// lists each gated step's effective mode for the item with the scope that
// decided it, and `heldSteps` are the gated steps the policy holds at project
// level — the ones a task's own mode can widen.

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

// Whether every held step already runs for the item, whichever scope set it.
const runsOn = (item, held) =>
  held.every((step) => (item.modes ?? []).find((one) => one.step === step)?.mode === "on");

// The tasks a send-through covers: each pick and, walking `waitsFor` through
// the graph's items, every task a pick waits for, prerequisites before the
// tasks that wait for them. A task whose scopes already run every held step
// is left out. A prerequisite that is not an item of the graph is
// `{ id, title: null, outside: true }`: it is still unfinished, but the view
// does not show it.
export const sendSetOf = (picks, graph) => {
  const byId = new Map(graph.items.map((item) => [item.id, item]));
  const held = graph.heldSteps ?? [];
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
    if (!runsOn(item, held)) tasks.push({ id, title: item.title, outside: false });
  };
  for (const id of picks) visit(id);
  return tasks;
};

// The confirmation's lines: a heading, then one line per task.
export const confirmLines = (tasks) => [
  `This sets the modes of ${tasks.length} ${tasks.length === 1 ? "task" : "tasks"}:`,
  ...tasks.map((task) =>
    task.outside ? `${task.id} (outside this view)` : `${task.id} ${task.title}`,
  ),
];

// What the buttons offer for the picks: `send` is `{ why }` with the reason
// the button cannot act, or `{ why: null }` when it can; `revoke` is the
// picked tasks whose own scope holds a mode, empty when there is nothing to
// clear.
export const offerOf = (graph, picks) => {
  const picked = graph.items.filter((item) => picks.has(item.id));
  const revoke = picked
    .filter((item) => (item.modes ?? []).some((one) => one.scope === item.id))
    .map((item) => item.id);
  return { send: { why: sendWhy(graph, picks) }, revoke };
};

const sendWhy = (graph, picks) => {
  if ((graph.heldSteps ?? []).length === 0)
    return "Every gated step is already on, so setting a mode would add nothing.";
  if (picks.size === 0) return "Click a task to pick it; shift-click adds more.";
  if (sendSetOf(picks, graph).length === 0) return "Every picked task already runs every held step.";
  return null;
};
