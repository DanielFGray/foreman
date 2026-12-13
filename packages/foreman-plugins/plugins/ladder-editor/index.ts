/**
 * ladder-editor: the model ladder by level and the reviewers, in a panel in
 * slot `hud.right`, docked there only while open. The "ladder" button in the
 * top bar, or the palette command "ladder: open editor", opens it.
 *
 * The list shows each level cheapest first, with its rungs (state, author on
 * or off, thinking level, model), then the reviewers. Select a rung to
 * enable or disable it, turn its author role on or off, set its thinking
 * level, move it to another level (join one, or take a level of its own above
 * or below one), move its whole level up or down, or remove it. Select a
 * reviewer to set its thinking level or remove it. The model, name and
 * thinking inputs add a rung or a reviewer.
 *
 * Every read and write goes through the `LadderEditor` service
 * (`foreman-ladder`), which calls foreman's own ladder and reviewer verbs. The
 * verbs validate the whole ladder, and a refusal shows in the panel's note
 * line with the verb's own words. The ladder is read again after each write,
 * so the list always shows what the store holds.
 *
 * Thinking levels are free text, as on the command line: blank or `none`
 * passes no flag, so the harness's own default applies.
 */
import { Effect, Match, Option, Schema, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { LadderView, type LadderBoard } from "foreman/ladder-board";
import { Panels } from "../top-bar/panels.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { LadderEditor } from "../../src/foreman-ladder.ts";
import { viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import {
  Edit,
  Selection,
  indexOfSelection,
  levelsOf,
  modelNames,
  newReviewerName,
  newRungName,
  noteOf,
  rowsOf,
  thinkingOf,
} from "./state.ts";

type Editor = LadderBoard["Service"];

const Message = UiSchema.TaggedEnum({
  Visible: { open: Schema.Boolean },
  Toggled: {},
  Loaded: { view: LadderView, note: Schema.String },
  Failed: { reason: Schema.String },
  Picked: { index: Schema.Int },
  TypedThinking: { value: Schema.String },
  TypedName: { value: Schema.String },
  PickedModel: { index: Schema.Int },
  PickedTarget: { index: Schema.Int },
  Edit: { edit: Edit },
});

/** The panel over `editor`; `open` is shared by the button and the palette command. */
export const LadderEditorPanel = (options: {
  readonly editor: Editor;
  readonly open: SubscriptionRef.SubscriptionRef<boolean>;
}) => {
  const { editor } = options;

  const failed = Effect.match({
    onSuccess: (message: typeof Message.Type) => message,
    onFailure: (error: { readonly detail: string }) => Message.Failed({ reason: error.detail }),
  });

  const Load = Command.make("Load", { args: {} }, () =>
    editor.read.pipe(
      Effect.map((view) => Message.Loaded({ view, note: "" })),
      failed,
    ),
  );

  const Toggle = Command.make("Toggle", { args: {} }, () =>
    SubscriptionRef.modify(options.open, (open) => [!open, !open] as const).pipe(
      Effect.map((open) => Message.Visible({ open })),
    ),
  );

  /** One write, through the service method it names, then the ladder read anew. */
  const apply = (edit: Edit) =>
    Match.valueTags(edit, {
      SetEnabled: ({ rung, enabled }) => editor.setEnabled(rung, enabled),
      SetAuthor: ({ rung, on }) => editor.setAuthor(rung, on),
      SetRungThinking: ({ rung, thinking }) =>
        editor.setRungThinking(rung, Option.fromNullOr(thinking)),
      JoinLevel: ({ rung, level }) => editor.joinLevel(rung, level),
      MoveRung: ({ rung, place }) => editor.moveRung(rung, place),
      MoveLevel: ({ level, step }) => editor.moveLevel(level, step),
      AddRung: ({ rung, model, thinking }) =>
        editor.addRung({
          rung,
          model,
          thinking: Option.fromNullOr(thinking),
          place: { _tag: "Bottom" },
        }),
      RemoveRung: ({ rung }) => editor.removeRung(rung),
      AddReviewer: ({ name, model, thinking }) =>
        editor.addReviewer({ name, model, thinking: Option.fromNullOr(thinking) }),
      RemoveReviewer: ({ name }) => editor.removeReviewer(name),
      SetReviewerThinking: ({ name, thinking }) =>
        editor.setReviewerThinking(name, Option.fromNullOr(thinking)),
    });

  const Apply = Command.make("Apply", { args: { edit: Edit } }, ({ edit }) =>
    apply(edit).pipe(
      Effect.andThen(editor.read),
      Effect.map((view) => Message.Loaded({ view, note: noteOf(edit) })),
      failed,
    ),
  );

  return component({
    name: "LadderEditor",
    props: Schema.Struct({}),
    model: Schema.Struct({
      open: Schema.Boolean,
      view: Schema.NullOr(LadderView),
      selection: Schema.NullOr(Selection),
      /** The thinking input: the selected seat's level, or the one a new seat starts at. */
      thinking: Schema.String,
      /** The name input for a new rung or reviewer; blank takes the default. */
      name: Schema.String,
      /** Index into the registry's usable models. */
      model: Schema.Int,
      /** Index into the ladder's levels, cheapest first. */
      target: Schema.Int,
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      open: false,
      view: null,
      selection: null,
      thinking: "",
      name: "",
      model: 0,
      target: 0,
      note: "",
    }),
    update: ($, message) => {
      const model = $.model;
      return Message.match(message, {
        Visible: ({ open }) =>
          open && !model.open ? $.evolve({ open }).run(Load.make({})) : $.evolve({ open }),
        Toggled: () => $.run(Toggle.make({})),
        Loaded: ({ view, note }) =>
          $.evolve({
            view,
            note,
            // A seat that left the list (removed) ends the selection.
            selection:
              indexOfSelection(rowsOf(view), model.selection) === null ? null : model.selection,
            name: note.startsWith("added") ? "" : model.name,
            model: Math.min(model.model, Math.max(0, modelNames(view).length - 1)),
            target: Math.min(model.target, Math.max(0, levelsOf(view).length - 1)),
          }),
        Failed: ({ reason }) => $.evolve({ note: reason }),
        Picked: ({ index }) => {
          const picked = model.view === null ? undefined : rowsOf(model.view)[index]?.selection;
          if (picked === undefined || picked === null || model.view === null) return $.model;
          const current =
            picked.kind === "rung"
              ? model.view.rungs.find((rung) => rung.rung === picked.name)?.thinking
              : model.view.reviewers.find((reviewer) => reviewer.name === picked.name)?.thinking;
          return $.evolve({ selection: picked, thinking: current ?? "", note: "" });
        },
        TypedThinking: ({ value }) => $.evolve({ thinking: value }),
        TypedName: ({ value }) => $.evolve({ name: value }),
        PickedModel: ({ index }) => $.evolve({ model: index }),
        PickedTarget: ({ index }) => $.evolve({ target: index }),
        Edit: ({ edit }) => $.evolve({ note: "" }).run(Apply.make({ edit })),
      });
    },
    subscriptions: () => [
      Subscription.make(
        "open",
        SubscriptionRef.changes(options.open).pipe(Stream.map((open) => Message.Visible({ open }))),
      ),
    ],
    view: (h, model) => {
      const toggle = h.button().on("click", Message.Toggled()).children("close ladder");
      const view = model.view;
      if (!model.open || view === null) return h.stack();

      const rows = rowsOf(view);
      const levels = levelsOf(view);
      const rung =
        model.selection?.kind === "rung"
          ? view.rungs.find((one) => one.rung === model.selection?.name)
          : undefined;
      const reviewer =
        model.selection?.kind === "reviewer"
          ? view.reviewers.find((one) => one.name === model.selection?.name)
          : undefined;
      const models = modelNames(view);
      const chosenModel = models[model.model];
      const targetLevel = levels[model.target];
      /** A rung of the target level other than the selected one, to place beside. */
      const beside = view.rungs.find((one) => one.level === targetLevel && one.rung !== rung?.rung);
      const thinking = thinkingOf(model.thinking);
      /** A button that sends `edit`, or a disabled one when there is nothing to edit. */
      const action = (label: string, edit: Edit | undefined) =>
        edit === undefined
          ? h.button().disabled(true).children(label)
          : h.button().disabled(false).on("click", Message.Edit({ edit })).children(label);
      const place = (where: "Above" | "Below") =>
        rung === undefined || beside === undefined
          ? undefined
          : ({
              _tag: "MoveRung",
              rung: rung.rung,
              place: { _tag: where, rung: beside.rung },
            } satisfies Edit);
      return h
        .panel(
          toggle,
          h
            .list()
            .items(rows.map((row) => row.text))
            .selected(indexOfSelection(rows, model.selection))
            .on("select", (event) => Message.Picked({ index: event.index })),
          h.text("thinking (blank or none clears it)"),
          h
            .input()
            .value(model.thinking)
            .placeholder("low, medium, high")
            .on("change", (event) => Message.TypedThinking({ value: event.value })),
          h.text(rung === undefined ? "select a rung to edit it" : `rung ${rung.rung}`),
          h.row(
            action(
              rung?.enabled === false ? "enable" : "disable",
              rung && { _tag: "SetEnabled", rung: rung.rung, enabled: !rung.enabled },
            ),
            action(
              rung?.author === false ? "author on" : "author off",
              rung && { _tag: "SetAuthor", rung: rung.rung, on: !rung.author },
            ),
            action("set thinking", rung && { _tag: "SetRungThinking", rung: rung.rung, thinking }),
            action("remove rung", rung && { _tag: "RemoveRung", rung: rung.rung }),
          ),
          h.text("move the selected rung's level"),
          h.row(
            action("level up", rung && { _tag: "MoveLevel", level: rung.level, step: "cheaper" }),
            action("level down", rung && { _tag: "MoveLevel", level: rung.level, step: "dearer" }),
          ),
          h.text("move the selected rung to level"),
          h
            .select()
            .options(levels.map((_, index) => `level ${index + 1}`))
            .selected(targetLevel === undefined ? null : model.target)
            .on("select", (event) => Message.PickedTarget({ index: event.index })),
          h.row(
            action(
              "join",
              rung && targetLevel !== undefined
                ? { _tag: "JoinLevel", rung: rung.rung, level: targetLevel }
                : undefined,
            ),
            action("own level above", place("Above")),
            action("own level below", place("Below")),
          ),
          h.text(
            reviewer === undefined ? "select a reviewer to edit it" : `reviewer ${reviewer.name}`,
          ),
          h.row(
            action(
              "set thinking",
              reviewer && { _tag: "SetReviewerThinking", name: reviewer.name, thinking },
            ),
            action("remove reviewer", reviewer && { _tag: "RemoveReviewer", name: reviewer.name }),
          ),
          h.text("add a seat: model, name (blank takes the default), thinking above"),
          h
            .select()
            .options([...models])
            .selected(chosenModel === undefined ? null : model.model)
            .on("select", (event) => Message.PickedModel({ index: event.index })),
          h
            .input()
            .value(model.name)
            .placeholder("name")
            .on("change", (event) => Message.TypedName({ value: event.value })),
          h.row(
            action(
              "add rung",
              chosenModel === undefined
                ? undefined
                : {
                    _tag: "AddRung",
                    rung: newRungName(view, model.name, chosenModel),
                    model: chosenModel,
                    thinking,
                  },
            ),
            action(
              "add reviewer",
              chosenModel === undefined
                ? undefined
                : {
                    _tag: "AddReviewer",
                    name: newReviewerName(model.name, chosenModel),
                    model: chosenModel,
                    thinking,
                  },
            ),
          ),
          h.text(model.note),
        )
        .title("ladder")
        .gap(4);
    },
  });
};

export default definePlugin({
  id: "ladder-editor",
  inject: { editor: LadderEditor, panels: Panels },
  activate: (context, { editor, panels }) =>
    Effect.gen(function* () {
      const open = yield* SubscriptionRef.make(false);
      yield* context.command({
        id: "open",
        title: "ladder: open editor",
        run: SubscriptionRef.set(open, true).pipe(Effect.as(Option.none())),
      });
      yield* context.view(
        viewOf("ladder-editor", "hud.right", "Ladder", LadderEditorPanel({ editor, open })),
      );
      yield* panels.list({ key: "ladder-editor", label: "ladder", open });
    }),
});
