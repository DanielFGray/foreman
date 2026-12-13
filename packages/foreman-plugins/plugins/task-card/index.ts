/**
 * task-card: the card of the task the operator selected, in slot `hud.bottom`, beside the minimap and the command card.
 * Clicking a pipeline dot on the canvas selects its task (`canvas.selection`),
 * and the card shows the task's facts: title, id, step, time in step and log.
 *
 * The card shows no buttons: the command card is the one place actions live.
 * The plugin offers each task's row actions there (`Offers`), as `TaskAction`
 * calls over the connection to `foreman serve` (`TaskActions`), the call the
 * herdr floor's action chips send. The log is read through the task board
 * (`Tracker`) when the task is selected.
 *
 * The card is a HUD view, not pinned beside the dot: a world slot (a view that
 * moves with the camera) does not exist yet.
 */
import { Clock, Effect, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FactoryToken, type FactoryView } from "foreman/factory-view";
import type { TaskBoard } from "foreman/task-board";
import type { Selectable } from "../../src/contract.ts";
import { Factory, TaskActions } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { viewFor } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { Offers } from "../command-card/offers.ts";
import { elapsedText, offersOf } from "./card.ts";

/** How many of a task's newest log entries the card shows. */
const LOG_LINES = 12;

const Message = UiSchema.TaggedEnum({
  /** The canvas's selection changed: the task selected, or null. */
  Selected: { id: Schema.NullOr(Schema.String) },
  /** A factory reading: every token on every line. */
  Read: { tokens: Schema.Array(FactoryToken) },
  Ticked: { now: Schema.Finite },
  Logged: { id: Schema.String, lines: Schema.Array(Schema.String) },
});

/** What the card reads from the task board. */
type Board = Pick<TaskBoard["Service"], "logs">;

export const TaskCard = (options: {
  readonly board: Board;
  readonly factory: Stream.Stream<FactoryView>;
  readonly selection: Stream.Stream<Option.Option<Selectable>>;
}) => {
  const ReadLog = Command.make("ReadLog", { args: { id: Schema.String } }, ({ id }) =>
    options.board.logs(id).pipe(
      Effect.map((entries) =>
        Message.Logged({
          id,
          lines: entries.slice(-LOG_LINES).map((entry) => entry.message),
        }),
      ),
      Effect.catch((error: { readonly message: string }) =>
        Effect.succeed(Message.Logged({ id, lines: [`log unreadable: ${error.message}`] })),
      ),
    ),
  );

  return component({
    name: "TaskCard",
    props: Schema.Struct({}),
    model: Schema.Struct({
      id: Schema.NullOr(Schema.String),
      tokens: Schema.Array(FactoryToken),
      now: Schema.Finite,
      log: Schema.Array(Schema.String),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ id: null, tokens: [], now: 0, log: [] }),
    update: ($, message) =>
      Message.match(message, {
        Selected: ({ id }) =>
          id === $.model.id
            ? $.model
            : id === null
              ? $.evolve({ id, log: [] })
              : $.evolve({ id, log: [] }).run(ReadLog.make({ id })),
        Read: ({ tokens }) => $.evolve({ tokens }),
        Ticked: ({ now }) => $.evolve({ now }),
        Logged: ({ id, lines }) => (id === $.model.id ? $.evolve({ log: lines }) : $.model),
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
      return h
        .panel(
          h.text(token?.label ?? "(no longer on a line)"),
          h.text(
            token === undefined
              ? model.id
              : `${model.id} · ${token.project} · step ${token.node ?? "-"} · ${elapsedText(token.startedAt, model.now)}`,
          ),
          h.text(model.log.length === 0 ? "no log" : model.log.join("\n")),
        )
        .title(`task ${model.id}`)
        .gap(4);
    },
  });
};

export default definePlugin({
  id: "task-card",
  inject: { board: Tracker, actions: TaskActions, factory: Factory, offers: Offers },
  activate: (context, { board, actions, factory, offers }) =>
    Effect.gen(function* () {
      yield* offers.offer(factory.pipe(Stream.map((view) => offersOf(view, actions))));
      yield* context.view(
        viewFor("task-card", "hud.bottom", "Task", (canvas) =>
          TaskCard({ board, factory, selection: canvas.selection }),
        ),
      );
    }),
});
