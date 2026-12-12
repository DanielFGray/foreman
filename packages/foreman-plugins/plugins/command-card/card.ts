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
 * The actions the card has a button for: each that acts on the selection, a
 * card or a task. An action that always applies acts on no selection, so it
 * has no button: `?` lists it with its keys, and the palette runs it.
 */
export const buttonsFor = (
  actions: ReadonlyArray<CanvasAction>,
  selection: Selectable | null,
): ReadonlyArray<CanvasAction> =>
  actions.filter((action) => action.applies !== "always" && appliesTo(action, selection));

/** A button's text: its keys, then what it does. */
export const buttonLabel = (action: CanvasAction): string =>
  action.keys.length === 0
    ? action.description
    : `${action.keys.join(" / ")}  ${action.description}`;

/** One row of the `?` list per action, every binding the keymap has. */
export const helpRows = (
  actions: ReadonlyArray<CanvasAction>,
): ReadonlyArray<{ readonly keys: string; readonly description: string }> =>
  actions.map((action) => ({
    keys: action.keys.length === 0 ? "unbound" : action.keys.join(" / "),
    description: action.description,
  }));
