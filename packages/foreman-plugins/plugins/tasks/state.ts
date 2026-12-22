/**
 * The tasks panel's pure rules: the filter both views share and which tasks it
 * shows. The panel (`index.ts`) draws what these say; the selected task is the
 * detail panel's (`../task-detail`).
 */
import type { Graph } from "../../src/foreman-client.ts";

/** One task of the panel's set: a node of the task graph the fleet publishes. */
export type Task = (typeof Graph.Type)[number];

/**
 * The one filter both views use. An empty string matches everything, and
 * `done: false` hides finished tasks. The projects a view shows are not part
 * of it: they come from the selection and the operator's pins (`scopeOf`).
 */
export interface Filter {
  readonly query: string;
  readonly status: string;
  readonly priority: string;
  readonly label: string;
  readonly epic: string;
  readonly done: boolean;
}

export const NO_FILTER: Filter = {
  query: "",
  status: "",
  priority: "",
  label: "",
  epic: "",
  done: true,
};

/** A task a fleet could dispatch is `ready`; every other task reads as its status. */
export const statusOf = (task: Task): string => (task.dispatch ? "ready" : task.status);

/**
 * The projects the panel shows: the selected project first, then the pinned
 * ones, each only when it is a known project. Empty means every project.
 */
export const scopeOf = (
  focus: string | null,
  pinned: ReadonlyArray<string>,
  known: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  ...new Set(
    [...(focus === null ? [] : [focus]), ...pinned].filter((name) => known.includes(name)),
  ),
];

/**
 * The tasks the filter shows in `scope`, epics included: the dispatch queue's
 * order first, then priority, then id. The list drops the epics (`rowsOf`);
 * the graph draws them.
 */
export const matching = (
  graph: ReadonlyArray<Task>,
  scope: ReadonlyArray<string>,
  filter: Filter,
): ReadonlyArray<Task> => {
  const query = filter.query.trim().toLowerCase();
  return graph
    .filter(
      (task) =>
        inScope(task, scope) &&
        (filter.done || task.status !== "done") &&
        (filter.status === "" || statusOf(task) === filter.status) &&
        (filter.priority === "" || String(task.priority) === filter.priority) &&
        (filter.label === "" || task.labels.includes(filter.label)) &&
        (filter.epic === "" || task.epic === filter.epic || task.id === filter.epic) &&
        [task.id, task.title, ...task.labels].some((text) => text.toLowerCase().includes(query)),
    )
    .sort(
      (a, b) =>
        (a.dispatch?.position ?? Infinity) - (b.dispatch?.position ?? Infinity) ||
        a.priority - b.priority ||
        a.id.localeCompare(b.id),
    );
};

/** The list's rows: the matching tasks, without the epics, which are filters there. */
export const rowsOf = (
  graph: ReadonlyArray<Task>,
  scope: ReadonlyArray<string>,
  filter: Filter,
): ReadonlyArray<Task> => matching(graph, scope, filter).filter((task) => task.type === "task");

const inScope = (task: Task, scope: ReadonlyArray<string>) =>
  scope.length === 0 || scope.includes(task.project);

/** What each filter's select offers: the values the tasks in `scope` hold. */
export interface Choices {
  readonly status: ReadonlyArray<string>;
  readonly priority: ReadonlyArray<string>;
  readonly label: ReadonlyArray<string>;
  readonly epic: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export const choicesOf = (graph: ReadonlyArray<Task>, scope: ReadonlyArray<string>): Choices => {
  const tasks = graph.filter((task) => inScope(task, scope));
  const unique = (values: ReadonlyArray<string>) => [...new Set(values)].sort();
  return {
    status: unique(tasks.map(statusOf)),
    priority: unique(tasks.map((task) => String(task.priority))),
    label: unique(tasks.flatMap((task) => task.labels)),
    epic: tasks.filter((task) => task.type === "epic").map(({ id, title }) => ({ id, title })),
  };
};

/** One row of the list. */
export const rowText = (task: Task): string =>
  `${task.id} [${statusOf(task)}] p${task.priority} ${task.title}`;
