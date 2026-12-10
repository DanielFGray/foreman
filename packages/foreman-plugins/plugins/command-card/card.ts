/**
 * What the command card shows, from the canvas's keymap table and the client's
 * selection. Pure: the view feeds in the two and draws what comes back.
 */
import type { CanvasAction, Selectable } from "../../src/contract.ts";

/**
 * Whether `action` applies to `selection`. An `always` action applies to any
 * selection, and a `card` or `task` action applies to a selected card or task.
 * A project is selected by no action of its own.
 */
const appliesTo = (action: CanvasAction, selection: Selectable | null): boolean =>
  action.applies === "always" ||
  (action.applies === "card" && selection?._tag === "Card") ||
  (action.applies === "task" && selection?._tag === "Task");

/**
 * The actions the card has a button for: each that applies to the selection.
 * The prefix has none (it only waits for a key), and an action that applies
 * only while a card types has none; `?` lists them with every other binding.
 * An `always` action that is also allowed bare while a card types (the font
 * keys) has a button.
 */
export const buttonsFor = (
  actions: ReadonlyArray<CanvasAction>,
  selection: Selectable | null,
): ReadonlyArray<CanvasAction> =>
  actions.filter((action) => action.name !== "prefix" && appliesTo(action, selection));

/** A button's text: its keys, then what it does. */
export const buttonLabel = (action: CanvasAction): string =>
  action.keys.length === 0
    ? action.description
    : `${action.keys.join(" / ")}  ${action.description}`;

/** One line of the `?` list per action, every binding the keymap has. */
export const helpLines = (actions: ReadonlyArray<CanvasAction>): ReadonlyArray<string> =>
  actions.map((action) =>
    action.keys.length === 0
      ? `(unbound)  ${action.description}`
      : `${action.keys.join(" / ")}  ${action.description}`,
  );

/** `items` in runs of at most `size`: the card lays buttons and help in short rows and columns so it fits the window. */
export const chunks = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

/** Buttons in one row of the card. */
export const BUTTONS_PER_ROW = 4;
/** Lines in one column of the `?` list. */
export const LINES_PER_COLUMN = 12;
