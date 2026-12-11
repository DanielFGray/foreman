/**
 * palette: search the floor and run commands from one box, fixed over the
 * canvas (slot `hud.overlay`). Ctrl+K opens it and Escape closes it; the input
 * has the keyboard while it is open.
 *
 * It lists the commands plugins offer (`context.command`), the projects and
 * terminal cards on the client's floor, and foreman's open tasks. Type words to
 * narrow the rows (a row starts with its kind: `project`, `terminal`, `task`).
 * Enter runs the first row, and a click runs the row it lands on. A project or
 * task flies the camera there, a terminal flies to its card and takes the
 * keyboard, and a command runs.
 *
 * The tasks come from foreman's factory reading, so the palette is active only
 * while the host is connected to `foreman serve`.
 */
import { Effect, Match, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { CanvasAction, CanvasCommand, Selectable } from "../../src/contract.ts";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin, type RegisteredCommand } from "../../src/plugin-host.ts";
import {
  Attach,
  FocusTerminal,
  PanTo,
  PanToPoint,
  PanToTask,
  RunAction,
  Select,
  viewFor,
  type FloorView,
} from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import {
  type Action,
  Entry,
  actionEntries,
  commandEntries,
  commandKey,
  floorEntries,
  search,
  taskEntries,
} from "./entries.ts";

const Message = UiSchema.TaggedEnum({
  Toggled: {},
  Closed: {},
  Typed: { value: Schema.String },
  Submitted: {},
  Chose: { index: Schema.Int },
  /** A command ran; it may ask the canvas for something. */
  Ran: { command: Schema.NullOr(CanvasCommand) },
  Commands: { entries: Schema.Array(Entry) },
  Actions: { entries: Schema.Array(Entry) },
  /** The client's selection: a keymap action chosen here acts on it. */
  Selected: { selection: Schema.NullOr(Selectable) },
  Floor: { entries: Schema.Array(Entry) },
  Tasks: { entries: Schema.Array(Entry) },
});

/** The palette's view over `sources`; `run` runs a plugin's command by its key. */
export const Palette = (sources: {
  readonly commands: Stream.Stream<ReadonlyArray<RegisteredCommand>>;
  readonly actions: Stream.Stream<ReadonlyArray<CanvasAction>>;
  readonly selection: Stream.Stream<Option.Option<Selectable>>;
  readonly floor: Stream.Stream<FloorView>;
  readonly factory: Stream.Stream<FactoryView>;
  readonly run: (key: string) => Effect.Effect<Option.Option<CanvasCommand>>;
}) => {
  const Run = Command.make("RunCommand", { args: { key: Schema.String } }, ({ key }) =>
    sources.run(key).pipe(Effect.map((then) => Message.Ran({ command: Option.getOrNull(then) }))),
  );

  const feed = <A>(stream: Stream.Stream<A>, make: (value: A) => typeof Message.Type) =>
    // A reading that stops flowing is the plugin deactivating, not a failure to show.
    stream.pipe(
      Stream.map(make),
      Stream.catchCause(() => Stream.empty),
    );

  return component({
    name: "Palette",
    props: Schema.Struct({}),
    model: Schema.Struct({
      open: Schema.Boolean,
      query: Schema.String,
      commands: Schema.Array(Entry),
      actions: Schema.Array(Entry),
      selection: Schema.NullOr(Selectable),
      floor: Schema.Array(Entry),
      tasks: Schema.Array(Entry),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      open: false,
      query: "",
      commands: [],
      actions: [],
      selection: null,
      floor: [],
      tasks: [],
    }),
    update: ($, message) => {
      const all = () => [
        ...$.model.commands,
        ...$.model.actions,
        ...$.model.floor,
        ...$.model.tasks,
      ];
      const shown = () => search(all(), $.model.query);
      const choose = (action: Action) => {
        const closed = $.evolve({ open: false, query: "" });
        return Match.value(action).pipe(
          Match.tagsExhaustive({
            Focus: ({ address }) => closed.run(FocusTerminal.make({ address })),
            Pan: ({ project }) => closed.run(PanTo.make({ project })),
            Run: ({ key }) => closed.run(Run.make({ key })),
            Act: ({ name }) => closed.run(RunAction.make({ name, selection: $.model.selection })),
          }),
        );
      };
      return Message.match(message, {
        Toggled: () => $.evolve({ open: !$.model.open, query: "" }),
        Closed: () => $.evolve({ open: false, query: "" }),
        Typed: ({ value }) => $.evolve({ query: value }),
        Submitted: () => {
          const first = shown()[0];
          return first === undefined ? $.model : choose(first.action);
        },
        Chose: ({ index }) => {
          const picked = shown()[index];
          return picked === undefined ? $.model : choose(picked.action);
        },
        Ran: ({ command }) =>
          command === null
            ? $.model
            : Match.value(command).pipe(
                Match.tagsExhaustive({
                  PanTo: ({ project }) => $.run(PanTo.make({ project })),
                  FocusTerminal: ({ address }) => $.run(FocusTerminal.make({ address })),
                  Attach: ({ address }) => $.run(Attach.make({ address })),
                  PanToTask: ({ id, project }) => $.run(PanToTask.make({ id, project })),
                  PanToPoint: ({ x, y }) => $.run(PanToPoint.make({ x, y })),
                  Select: ({ selection }) => $.run(Select.make({ selection })),
                  RunAction: ({ name, selection }) => $.run(RunAction.make({ name, selection })),
                }),
              ),
        Commands: ({ entries }) => $.evolve({ commands: entries }),
        Actions: ({ entries }) => $.evolve({ actions: entries }),
        Selected: ({ selection }) => $.evolve({ selection }),
        Floor: ({ entries }) => $.evolve({ floor: entries }),
        Tasks: ({ entries }) => $.evolve({ tasks: entries }),
      });
    },
    subscriptions: () => [
      Subscription.make(
        "commands",
        feed(sources.commands, (all) => Message.Commands({ entries: commandEntries(all) })),
      ),
      Subscription.make(
        "actions",
        feed(sources.actions, (all) => Message.Actions({ entries: actionEntries(all) })),
      ),
      Subscription.make(
        "selection",
        feed(sources.selection, (selection) =>
          Message.Selected({ selection: Option.getOrNull(selection) }),
        ),
      ),
      Subscription.make(
        "floor",
        feed(sources.floor, (floor) => Message.Floor({ entries: floorEntries(floor) })),
      ),
      Subscription.make(
        "tasks",
        feed(sources.factory, (view) => Message.Tasks({ entries: taskEntries(view) })),
      ),
    ],
    view: (h, model) => {
      const toggle = h.key().chord("ctrl+k").on("press", Message.Toggled());
      if (!model.open) return toggle;
      const rows = search(
        [...model.commands, ...model.actions, ...model.floor, ...model.tasks],
        model.query,
      );
      return h
        .panel(
          toggle,
          h.key().chord("escape").on("press", Message.Closed()),
          h
            .input()
            .autofocus(true)
            .value(model.query)
            .placeholder("search terminals, projects, tasks; run a command")
            .on("change", (event) => Message.Typed({ value: event.value }))
            .on("submit", () => Message.Submitted()),
          h
            .list()
            .items(rows.map((row) => row.label))
            .selected(rows.length === 0 ? null : 0)
            .on("select", (event) => Message.Chose({ index: event.index })),
        )
        .title("palette")
        .gap(4);
    },
  });
};

export default definePlugin({
  id: "palette",
  inject: { factory: Factory },
  activate: (context, { factory }) =>
    context.view(
      viewFor("palette", "hud.overlay", (canvas) =>
        Palette({
          commands: context.commands,
          actions: canvas.actions,
          selection: canvas.selection,
          floor: canvas.floor,
          factory,
          run: (key) =>
            context.commands.pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.flatMap(
                (all) =>
                  (all[0] ?? []).find((command) => commandKey(command) === key)?.run ??
                  Effect.succeedNone,
              ),
            ),
        }),
      ),
    ),
});
