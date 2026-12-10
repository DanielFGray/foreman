/**
 * command-card: the canvas's actions as buttons for the operator's selection,
 * in slot `hud.bottom`. A button runs its action as its key would. `?` lists
 * every binding the keymap has, including the typing actions.
 *
 * The actions come from the client's keymap table (`CanvasSink.actions`), the
 * same table the palette lists, so no key is described twice.
 */
import { Option, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { CanvasAction, Selectable } from "../../src/contract.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { RunAction, viewFor, type CanvasSink } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import {
  BUTTONS_PER_ROW,
  LINES_PER_COLUMN,
  buttonLabel,
  buttonsFor,
  chunks,
  helpLines,
} from "./card.ts";

const Message = UiSchema.TaggedEnum({
  Actions: { actions: Schema.Array(CanvasAction) },
  Selected: { selection: Schema.NullOr(Selectable) },
  /** A button was pressed: it carries the selection it was drawn for. */
  Pressed: { name: Schema.String, selection: Schema.NullOr(Selectable) },
  Toggled: {},
});

/** The card, fed by the client's keymap table and selection. */
export const CommandCard = (sources: Pick<CanvasSink, "actions" | "selection">) =>
  component({
    name: "CommandCard",
    props: Schema.Struct({}),
    model: Schema.Struct({
      actions: Schema.Array(CanvasAction),
      selection: Schema.NullOr(Selectable),
      open: Schema.Boolean,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ actions: [], selection: null, open: false }),
    update: ($, message) =>
      Message.match(message, {
        Actions: ({ actions }) => $.evolve({ actions }),
        Selected: ({ selection }) => $.evolve({ selection }),
        Pressed: ({ name, selection }) => $.run(RunAction.make({ name, selection })),
        Toggled: () => $.evolve({ open: !$.model.open }),
      }),
    subscriptions: () => [
      Subscription.make(
        "actions",
        sources.actions.pipe(
          Stream.map((actions) => Message.Actions({ actions: [...actions] })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "selection",
        sources.selection.pipe(
          Stream.map((selection) => Message.Selected({ selection: Option.getOrNull(selection) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const buttons = [
        ...buttonsFor(model.actions, model.selection).map((action) =>
          h
            .button()
            .on("click", Message.Pressed({ name: action.name, selection: model.selection }))
            .children(buttonLabel(action)),
        ),
        h
          .button()
          .on("click", Message.Toggled())
          .children(model.open ? "hide keys" : "?"),
      ];
      // Short rows and columns: a row of every button is wider than the window.
      const rows = chunks(buttons, BUTTONS_PER_ROW).map((run) => h.row(...run));
      if (!model.open) return h.stack(...rows);
      const columns = chunks(helpLines(model.actions), LINES_PER_COLUMN).map((lines) =>
        h.stack(...lines.map((line) => h.text(line))),
      );
      return h.stack(h.row(...columns), ...rows);
    },
  });

export default definePlugin({
  id: "command-card",
  activate: (context) =>
    context.view(
      viewFor("command-card", "hud.bottom", (canvas) =>
        CommandCard({ actions: canvas.actions, selection: canvas.selection }),
      ),
    ),
});
