/**
 * The task detail panel's pure rules: which fields and status moves a
 * project's tracker lets the operator change, what an edit in progress holds,
 * and whether it differs from the task. The panel (`index.ts`) draws what
 * these say.
 */
import type { BoardTask } from "foreman/task-board";
import type { Support } from "foreman/tracker";

export type Move = Support["moves"][number];
export type Field = Support["fields"][number];

/** Every status move, in the order the panel offers them. */
export const MOVES = [
  "open",
  "start",
  "done",
  "cancel",
  "propose",
  "draft",
] as const satisfies ReadonlyArray<Move>;

/** 1 is high, 3 is low: the choices of the priority select, in order. */
export const PRIORITIES = ["1 high", "2 medium", "3 low"] as const;

/** The fields typed as text, each saved on its own. Priority is a select and saves when picked. */
export const TEXT_FIELDS = ["title", "description", "definitionOfDone", "labels"] as const;
export type TextField = (typeof TEXT_FIELDS)[number];

/** What the operator has typed and not yet saved, by field. A field with no entry shows the task's. */
export type Edits = Partial<Record<TextField, string>>;

/** The labels a comma separated text names, without repeats or blanks. */
export const parseLabels = (text: string): ReadonlyArray<string> => [
  ...new Set(
    text
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label !== ""),
  ),
];

/** The task's value of a text field, as the field's text holds it. */
export const textOf = (task: BoardTask, field: TextField): string =>
  field === "labels" ? task.labels.join(", ") : task[field];

/** What the field shows: the operator's edit, else the task's value. */
export const shownOf = (task: BoardTask, edits: Edits, field: TextField): string =>
  edits[field] ?? textOf(task, field);

/** Whether the field holds an edit that would change the task. */
export const isDirty = (task: BoardTask, edits: Edits, field: TextField): boolean => {
  const edit = edits[field];
  if (edit === undefined) return false;
  return field === "labels"
    ? parseLabels(edit).join("\u0000") !== task.labels.join("\u0000")
    : edit !== task[field];
};

/** The edits that still differ from the task: what stays after the task is read again. */
export const dirtyEdits = (task: BoardTask, edits: Edits): Edits =>
  Object.fromEntries(
    TEXT_FIELDS.flatMap((field) =>
      isDirty(task, edits, field) ? [[field, edits[field]] as const] : [],
    ),
  );

export const fieldEnabled = (support: Support | undefined, field: Field): boolean =>
  support?.fields.includes(field) === true;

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

/** Why a field is greyed out, or an empty text when it is not. */
export const greyedReason = (
  task: BoardTask,
  support: Support | undefined,
  field: Field,
): string =>
  fieldEnabled(support, field) ? "" : `the ${task.project} tracker cannot change the ${field}`;
