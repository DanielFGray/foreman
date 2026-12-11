/**
 * task-card: the card of the task the operator selected, in slot `hud.bottom`, beside the minimap and the command card.
 * Clicking a pipeline dot on the canvas selects its task (`canvas.selection`),
 * and the card shows the task's title, id, step and time in step, a button for
 * each row action the task takes, and the task's log.
 *
 * The card is a HUD view, not pinned beside the dot: a world slot (a view that
 * moves with the camera) does not exist yet. Row actions are `TaskAction` calls
 * over the connection to `foreman serve` (`TaskActions`), the call the herdr
 * floor's action chips send; the log is read through the task board (`Tracker`).
 */
import { Clock, Effect, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FactoryToken, type FactoryView } from "foreman/factory-view";
import type { TaskBoard } from "foreman/task-board";
import { RowAction } from "foreman/ui-contract";
import type { Selectable } from "../../src/contract.ts";
import { Factory, TaskActions, type TaskActionRunner } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { Select, viewFor } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { type Choice, choicesOf, elapsedText } from "./card.ts";

/** How many of a task's newest log entries the card shows. */
const LOG_LINES = 12;

const Message = UiSchema.TaggedEnum({
  /** The canvas's selection changed: the task selected, or null. */
  Selected: { id: Schema.NullOr(Schema.String) },
  /** A factory reading: every token on every line. */
  Read: { tokens: Schema.Array(FactoryToken) },
  Ticked: { now: Schema.Finite },
  Logged: { id: Schema.String, lines: Schema.Array(Schema.String) },
  Pressed: { label: Schema.String },
  Typed: { value: Schema.String },
  Done: { note: Schema.String },
  Closed: {},
});

/** What the card reads from the task board. */
type Board = Pick<TaskBoard["Service"], "logs">;

export const TaskCard = (options: {
  readonly board: Board;
  readonly actions: TaskActionRunner;
  readonly factory: Stream.Stream<FactoryView>;
  readonly selection: Stream.Stream<Option.Option<Selectable>>;
}) => {
  const failed = Effect.catch((error: { readonly message: string }) =>
    Effect.succeed(Message.Done({ note: error.message })),
  );

  const ReadLog = Command.make("ReadLog", { args: { id: Schema.String } }, ({ id }) =>
    options.board.logs(id).pipe(
      Effect.map((entries) =>
        Message.Logged({
          id,
          lines: entries.slice(-LOG_LINES).map((entry) => entry.message),
        }),
      ),
      failed,
    ),
  );

  const Send = Command.make(
    "Send",
    { args: { id: Schema.String, label: Schema.String, action: RowAction } },
    ({ id, label, action }) =>
      options.actions
        .run(id, action)
        .pipe(Effect.as(Message.Done({ note: `${label} ${id}` })), failed),
  );

  return component({
    name: "TaskCard",
    props: Schema.Struct({}),
    model: Schema.Struct({
      id: Schema.NullOr(Schema.String),
      tokens: Schema.Array(FactoryToken),
      now: Schema.Finite,
      log: Schema.Array(Schema.String),
      /** The label of the button whose confirming second click is awaited. */
      armed: Schema.NullOr(Schema.String),
      notes: Schema.String,
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ id: null, tokens: [], now: 0, log: [], armed: null, notes: "", note: "" }),
    update: ($, message) =>
      Message.match(message, {
        Selected: ({ id }) =>
          id === $.model.id
            ? $.model
            : id === null
              ? $.evolve({ id, log: [], armed: null, notes: "", note: "" })
              : $.evolve({ id, log: [], armed: null, notes: "", note: "" }).run(
                  ReadLog.make({ id }),
                ),
        Read: ({ tokens }) => $.evolve({ tokens }),
        Ticked: ({ now }) => $.evolve({ now }),
        Logged: ({ id, lines }) => (id === $.model.id ? $.evolve({ log: lines }) : $.model),
        Typed: ({ value }) => $.evolve({ notes: value }),
        Pressed: ({ label }) => {
          const model = $.model;
          const token =
            model.id === null ? undefined : model.tokens.find((t) => t.key === model.id);
          const choice = choicesOf(token?.actions ?? []).find((c) => c.label === label);
          if (model.id === null || choice === undefined) return $.model;
          if (choice.confirm && model.armed !== label) return $.evolve({ armed: label });
          const action = choice.action(model.notes);
          return Option.isNone(action)
            ? $.evolve({ armed: null, note: `${label} needs notes` })
            : $.evolve({ armed: null }).run(
                Send.make({ id: model.id, label, action: action.value }),
              );
        },
        Done: ({ note }) =>
          $.model.id === null
            ? $.evolve({ note })
            : $.evolve({ note }).run(ReadLog.make({ id: $.model.id })),
        Closed: () => $.run(Select.make({ selection: null })),
      }),
    subscriptions: () => [
      Subscription.make(
        "selection",
        options.selection.pipe(
          Stream.map((selected) =>
            Message.Selected({
              id: Option.match(selected, {
                onNone: () => null,
                onSome: (value) => (value._tag === "Task" ? value.id : null),
              }),
            }),
          ),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "factory",
        options.factory.pipe(
          Stream.map((view) => Message.Read({ tokens: view.boxes.flatMap((box) => box.tokens) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "clock",
        Stream.tick("1 second").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => Message.Ticked({ now })),
        ),
      ),
    ],
    view: (h, model) => {
      if (model.id === null) return h.stack();
      const token = model.tokens.find((candidate) => candidate.key === model.id);
      const choices: ReadonlyArray<Choice> = choicesOf(token?.actions ?? []);
      return h
        .panel(
          h.text(token?.label ?? "(no longer on a line)"),
          h.text(
            token === undefined
              ? model.id
              : `${model.id} · ${token.project} · step ${token.node ?? "-"} · ${elapsedText(token.startedAt, model.now)}`,
          ),
          choices.map((choice) =>
            h
              .button()
              .on("click", Message.Pressed({ label: choice.label }))
              .children(model.armed === choice.label ? `${choice.label}?` : choice.label),
          ),
          choices.some((choice) => choice.needsNotes)
            ? h
                .input()
                .value(model.notes)
                .placeholder("notes for reject")
                .on("change", (event) => Message.Typed({ value: event.value }))
            : h.stack(),
          h.text(model.note),
          h.text(model.log.length === 0 ? "no log" : model.log.join("\n")),
          h.button().on("click", Message.Closed()).children("close"),
        )
        .title(`task ${model.id}`)
        .gap(4);
    },
  });
};

export default definePlugin({
  id: "task-card",
  inject: { board: Tracker, actions: TaskActions, factory: Factory },
  activate: (context, { board, actions, factory }) =>
    context.view(
      viewFor("task-card", "hud.bottom", (canvas) =>
        TaskCard({ board, actions, factory, selection: canvas.selection }),
      ),
    ),
});
