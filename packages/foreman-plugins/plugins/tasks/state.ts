/**
 * The tasks panel's pure rules: the filter both views share, which tasks it
 * shows, what the edit form holds for a task, which of its changes are
 * writes, and which fields and moves are available. The panel (`index.ts`)
 * draws what these say.
 */
import { Option } from "effect";
import type { BoardTask } from "foreman/task-board";
import { EDITABLE_FIELDS, type Support } from "foreman/tracker";
import type { Graph } from "../../src/foreman-client.ts";

export type Status = BoardTask["status"];
export type Move = Support["moves"][number];

/** Every status move, in the order the panel offers them. */
export const MOVES = [
  "open",
  "start",
  "done",
  "cancel",
  "propose",
  "draft",
] as const satisfies ReadonlyArray<Move>;
export type Field = Support["fields"][number];

/** One task of the panel's set: a node of the task graph the fleet publishes. */
export type Task = (typeof Graph.Type)[number];

/**
 * The one filter both views use. An empty string matches everything, and
 * `done: false` hides finished tasks. The projects a view shows are not part
 * of it: they come from the camera and the operator's pins (`scopeOf`).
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
 * The projects the panel shows: the camera's project first, then the pinned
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

/** 1 is high, 3 is low: the choices of the priority select, in order. */
export const PRIORITIES = ["1 high", "2 medium", "3 low"] as const;

/** What the edit form holds. */
export interface Draft {
  readonly title: string;
  readonly description: string;
  readonly definitionOfDone: string;
  /** 1 to 3. */
  readonly priority: number;
  /** Comma separated. */
  readonly labels: string;
}

export const EMPTY_DRAFT: Draft = {
  title: "",
  description: "",
  definitionOfDone: "",
  priority: 2,
  labels: "",
};

export const draftOf = (task: BoardTask | undefined): Draft =>
  task === undefined
    ? EMPTY_DRAFT
    : {
        title: task.title,
        description: task.description,
        definitionOfDone: task.definitionOfDone,
        priority: task.priority,
        labels: task.labels.join(", "),
      };

/** The labels a comma separated text names, without repeats or blanks. */
export const parseLabels = (text: string): ReadonlyArray<string> => [
  ...new Set(
    text
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label !== ""),
  ),
];

/** The writes a draft makes on a task: only what changed, and only fields the tracker supports. */
export interface Changes {
  readonly edit: {
    readonly title?: string;
    readonly description?: string;
    readonly definitionOfDone?: string;
  };
  readonly priority: Option.Option<number>;
  readonly labels: Option.Option<ReadonlyArray<string>>;
}

export const changesOf = (task: BoardTask, draft: Draft, support: Support): Changes => {
  const supported = (field: Field) => support.fields.includes(field);
  const labels = parseLabels(draft.labels);
  return {
    edit: {
      title: supported("title") && draft.title !== task.title ? draft.title : undefined,
      description:
        supported("description") && draft.description !== task.description
          ? draft.description
          : undefined,
      definitionOfDone:
        supported("definitionOfDone") && draft.definitionOfDone !== task.definitionOfDone
          ? draft.definitionOfDone
          : undefined,
    },
    priority:
      supported("priority") && draft.priority !== task.priority
        ? Option.some(draft.priority)
        : Option.none(),
    labels:
      supported("labels") && labels.join("\u0000") !== task.labels.join("\u0000")
        ? Option.some(labels)
        : Option.none(),
  };
};

export const isEmpty = (changes: Changes): boolean =>
  Object.values(changes.edit).every((value) => value === undefined) &&
  Option.isNone(changes.priority) &&
  Option.isNone(changes.labels);

/** Whether the task's status allows the move and the project's tracker can make it. */
export const moveEnabled = (
  task: BoardTask | undefined,
  support: Support | undefined,
  move: Move,
): boolean =>
  task !== undefined &&
  support !== undefined &&
  task.moves.includes(move) &&
  support.moves.includes(move);

export const fieldEnabled = (support: Support | undefined, field: Field): boolean =>
  support?.fields.includes(field) === true;

/** The fields a tracker cannot change, for the panel's note; empty when it can change all. */
export const missingFields = (support: Support | undefined): ReadonlyArray<Field> =>
  support === undefined ? [] : EDITABLE_FIELDS.filter((field) => !support.fields.includes(field));
