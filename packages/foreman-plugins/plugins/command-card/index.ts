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
import { buttonLabel, buttonsFor, helpLines } from "./card.ts";

const Message = UiSchema.TaggedEnum({
  Actions: { actions: Schema.Array(CanvasAction) },
  Selected: { selection: Schema.NullOr(Selectable) },
  Pressed: { name: Schema.String },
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
        Pressed: ({ name }) => $.run(RunAction.make({ name })),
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
          Stream.map((selection) =>
            Message.Selected({ selection: Option.getOrNull(selection) }),
          ),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const row = h.row(
        ...buttonsFor(model.actions, model.selection).map((action) =>
          h
            .button()
            .on("click", Message.Pressed({ name: action.name }))
            .children(buttonLabel(action)),
        ),
        h
          .button()
          .on("click", Message.Toggled())
          .children(model.open ? "hide keys" : "?"),
      );
      if (!model.open) return row;
      return h.stack(
        row,
        ...helpLines(model.actions).map((line) => h.text(line)),
      );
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
