/**
 * needs-you: the one list of what needs the operator, in slot `hud.left`,
 * above the lists. It folds foreman's alerts (the `Factory` service) and the
 * hc terminals that wait for the operator (the `Waiting` service of
 * `agent-attention`) into one list, so it is active only while both run.
 *
 * A row names what needs the operator and flies to it: a task alert to the
 * task's dot, a line alert to its project, a waiting terminal to its card. An
 * alert that names no project (the dispatcher stopped, the policy file is
 * unreadable) is a plain row with no click. Answers live on the command card,
 * not here.
 *
 * Order: foreman's alerts first, in the order foreman ranks them, then the
 * terminals oldest first. A `FactoryAlert` carries no time, so the two cannot
 * share one oldest-first order.
 */
import { Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { FocusTerminal, PanTo, PanToTask, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { Waiting, type Item as WaitingTerminal } from "../agent-attention/attention.ts";

/** Where a row's click flies the camera. */
export const Fly = Schema.Union([
  Schema.TaggedStruct("Task", { project: Schema.String, id: Schema.String }),
  Schema.TaggedStruct("Project", { project: Schema.String }),
  Schema.TaggedStruct("Terminal", { address: Schema.String }),
]);
export type Fly = typeof Fly.Type;

/** A row, with where its click flies, or null for a row with nowhere to go. */
export const Row = Schema.Struct({ text: Schema.String, fly: Schema.NullOr(Fly) });
export type Row = typeof Row.Type;

/**
 * What needs the operator: foreman's alerts, then the waiting terminals. A
 * task alert whose agent's terminal already waits is that terminal's row, not
 * a second one, as in the canvas's queue (`attention.gd`).
 */
export const needsYou = (
  view: FactoryView,
  waiting: ReadonlyArray<WaitingTerminal>,
): ReadonlyArray<Row> => {
  const waitingAddresses = new Set(waiting.map((terminal) => terminal.address));
  const terminalOf = new Map(
    view.boxes.flatMap((box) => box.tokens.map((token) => [token.key, token.terminal] as const)),
  );
  const alerts = view.alerts.flatMap((alert): ReadonlyArray<Row> => {
    if (alert.scope === "task" && alert.key !== null) {
      const terminal = terminalOf.get(alert.key);
      if (terminal != null && waitingAddresses.has(terminal)) return [];
    }
    const text = alert.project === null ? alert.text : `${alert.project}: ${alert.text}`;
    const fly: Fly | null =
      alert.project === null
        ? null
        : alert.scope === "task" && alert.key !== null
          ? { _tag: "Task", project: alert.project, id: alert.key }
          : { _tag: "Project", project: alert.project };
    return [{ text, fly }];
  });
  const terminals = [...waiting]
    .sort((a, b) => a.since - b.since || a.address.localeCompare(b.address))
    .map((terminal): Row => ({
      text: `${terminal.title}: ${terminal.urgency}`,
      fly: { _tag: "Terminal", address: terminal.address },
    }));
  return [...alerts, ...terminals];
};

const Message = UiSchema.TaggedEnum({
  Updated: { rows: Schema.Array(Row) },
  Clicked: { fly: Fly },
});

/** The view of the list, fed by foreman's reading and the waiting terminals. */
export const NeedsYouList = (
  factory: Stream.Stream<FactoryView>,
  waiting: Stream.Stream<ReadonlyArray<WaitingTerminal>>,
) =>
  component({
    name: "NeedsYou",
    props: Schema.Struct({}),
    model: Schema.Struct({ rows: Schema.Array(Row) }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ rows: [] }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ rows }) => ({ rows }),
        Clicked: ({ fly }) =>
          fly._tag === "Task"
            ? $.run(PanToTask.make({ project: fly.project, id: fly.id }))
            : fly._tag === "Project"
              ? $.run(PanTo.make({ project: fly.project }))
              : $.run(FocusTerminal.make({ address: fly.address })),
      }),
    subscriptions: () => [
      Subscription.make(
        "needs",
        Stream.zipLatest(factory, waiting).pipe(
          Stream.map(([view, terminals]) => Message.Updated({ rows: needsYou(view, terminals) })),
          // A reading that stops flowing is the plugin deactivating, not a failure to show.
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .stack(
          h.text(`needs you: ${model.rows.length}`),
          model.rows.map((row) =>
            row.fly === null
              ? h.text(row.text)
              : h
                  .button()
                  .on("click", Message.Clicked({ fly: row.fly }))
                  .children(row.text),
          ),
        )
        .gap(4),
  });

export default definePlugin({
  id: "needs-you",
  inject: { factory: Factory, waiting: Waiting },
  activate: (context, { factory, waiting }) =>
    context.view(viewOf("list", "hud.left", NeedsYouList(factory, waiting))).pipe(Effect.asVoid),
});
