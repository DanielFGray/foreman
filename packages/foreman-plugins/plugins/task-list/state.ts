/**
 * The task-list panel's pure rules: which tasks the filters show, what the
 * edit form holds for a task, which of its changes are writes, and which
 * fields and moves are available. The panel (`index.ts`) draws what these say.
 */
import { Option } from "effect";
import type { BoardTask } from "foreman/task-board";
import { EDITABLE_FIELDS, type Support } from "foreman/tracker";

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

/** A filter that is null shows every task. */
export interface Filter {
  readonly status: Status | null;
  readonly label: string | null;
  readonly epic: string | null;
}

export const NO_FILTER: Filter = { status: null, label: null, epic: null };

/** The tasks the filters show: epics are filters, never rows. */
export const visibleTasks = (
  tasks: ReadonlyArray<BoardTask>,
  filter: Filter,
): ReadonlyArray<BoardTask> =>
  tasks.filter(
    (task) =>
      task.type === "task" &&
      (filter.status === null || task.status === filter.status) &&
      (filter.label === null || task.labels.includes(filter.label)) &&
      (filter.epic === null || Option.contains(task.epic, filter.epic)),
  );

/** The statuses the tasks hold, in the order they first appear. */
export const statusOptions = (tasks: ReadonlyArray<BoardTask>): ReadonlyArray<Status> => [
  ...new Set(tasks.filter((task) => task.type === "task").map((task) => task.status)),
];

/** The labels the tasks carry, sorted. */
export const labelOptions = (tasks: ReadonlyArray<BoardTask>): ReadonlyArray<string> =>
  [...new Set(tasks.flatMap((task) => task.labels))].sort();

/** The epics, by id and title. */
export const epicOptions = (
  tasks: ReadonlyArray<BoardTask>,
): ReadonlyArray<{ readonly id: string; readonly title: string }> =>
  tasks.filter((task) => task.type === "epic").map(({ id, title }) => ({ id, title }));

/** One row of the list. */
export const rowText = (task: BoardTask): string =>
  `${task.id} [${task.status}] p${task.priority} ${task.title}`;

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
