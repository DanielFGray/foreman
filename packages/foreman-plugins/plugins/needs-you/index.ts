/**
 * needs-you: the one list of what needs the operator, in slot `hud.left`,
 * above the lists. It folds foreman's alerts (the `Factory` service) and the
 * hc terminals that wait for the operator (the `Waiting` service of
 * `agent-attention`) into one list, so it is active only while both run.
 *
 * A row shows a dot in the status's colour, why the operator is needed, the
 * project when known and, for a waiting terminal, how long it has waited and
 * what its program reports it waits on (a question with its options, a
 * permission, an error). It flies to what it names: a task alert to the
 * task's dot, a line alert to its project, a waiting terminal to its card. An
 * alert on a closed question selects the question in its project.
 * An alert that names no project (the dispatcher stopped, the
 * policy file is unreadable) has no click. The panel's title carries the
 * count. Answers live on the command card, not here.
 *
 * Order: the morning checkup first while it waits for an answer, then
 * foreman's alerts, in the order foreman ranks them, then the other terminals
 * oldest first. A `FactoryAlert` carries no time, so the two cannot
 * share one oldest-first order.
 */
import { Clock, Effect, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { FocusTerminal, PanTo, PanToTask, Select, viewOf } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { Waiting, type Item as WaitingTerminal } from "../agent-attention/attention.ts";
import { durationText } from "../../src/duration.ts";

/** Where a row's click flies the camera. */
export const Fly = Schema.Union([
  Schema.TaggedStruct("Task", { project: Schema.String, id: Schema.String }),
  Schema.TaggedStruct("Project", { project: Schema.String }),
  Schema.TaggedStruct("Terminal", { address: Schema.String }),
  // A task the floor draws no dot for: fly to its project and select it, so the
  // command card offers its actions.
  Schema.TaggedStruct("Unplaced", { project: Schema.String, id: Schema.String }),
]);
export type Fly = typeof Fly.Type;

/**
 * A row: its dot's colour role, its project ("" for none), its text, when it
 * began waiting (ms since the epoch, or null when nothing says), and where its
 * click flies, or null for a row with nowhere to go.
 */
export const Row = Schema.Struct({
  mark: Schema.String,
  project: Schema.String,
  text: Schema.String,
  since: Schema.NullOr(Schema.Finite),
  fly: Schema.NullOr(Fly),
});
export type Row = typeof Row.Type;

/**
 * What needs the operator: a checkup that waits for an answer, foreman's
 * alerts, then the other waiting terminals. A
 * task alert whose agent's terminal already waits is that terminal's row, not
 * a second one.
 */
export const needsYou = (
  view: FactoryView,
  waiting: ReadonlyArray<WaitingTerminal>,
): ReadonlyArray<Row> => {
  const waitingAddresses = new Set(waiting.map((terminal) => terminal.address));
  const tokenOf = new Map(
    view.boxes.flatMap((box) => box.tokens.map((token) => [token.key, token] as const)),
  );
  const alerts = view.alerts.flatMap((alert): ReadonlyArray<Row> => {
    const token = alert.scope === "task" && alert.key !== null ? tokenOf.get(alert.key) : undefined;
    if (token?.terminal != null && waitingAddresses.has(token.terminal)) return [];
    const fly: Fly | null =
      alert.project === null
        ? null
        : alert.scope === "task" && alert.key !== null
          ? { _tag: "Task", project: alert.project, id: alert.key }
          : alert.key !== null && alert.actions.includes("overrule")
            ? { _tag: "Unplaced", project: alert.project, id: alert.key }
            : { _tag: "Project", project: alert.project };
    return [
      {
        // A task's dot wears its token's colour on the floor; anything else
        // waits on the operator.
        mark: token === undefined ? "status_blocked" : `token_${token.state}`,
        project: alert.project ?? "",
        text: alertText(alert.text, alert.detail),
        since: null,
        fly,
      },
    ];
  });
  const terminalRow = (terminal: WaitingTerminal): Row => ({
    mark: terminal.urgency === "blocked" ? "status_blocked" : "status_done",
    project: "",
    text: [terminal.urgency === "done" ? "finished" : "blocked", terminal.title, terminal.question]
      .filter(Boolean)
      .join(" · "),
    since: terminal.since > 0 ? terminal.since : null,
    fly: { _tag: "Terminal", address: terminal.address },
  });
  const asking = (terminal: WaitingTerminal) =>
    terminal.checkup === true && terminal.urgency === "blocked";
  const terminals = [...waiting].sort(
    (a, b) => a.since - b.since || a.address.localeCompare(b.address),
  );
  return [
    ...terminals.filter(asking).map(terminalRow),
    ...alerts,
    ...terminals.filter((terminal) => !asking(terminal)).map(terminalRow),
  ];
};

const alertText = (title: string, detail: string | null): string =>
  [detail, title.replace(/^needs you:\s*/u, "")].filter(Boolean).join(" · ");

const Message = UiSchema.TaggedEnum({
  Updated: { rows: Schema.Array(Row) },
  Ticked: { now: Schema.Finite },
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
    model: Schema.Struct({ rows: Schema.Array(Row), now: Schema.Finite }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ rows: [], now: 0 }),
    update: ($, message) =>
      Message.match(message, {
        Updated: ({ rows }) => $.evolve({ rows }),
        Ticked: ({ now }) => $.evolve({ now }),
        Clicked: ({ fly }) =>
          fly._tag === "Task"
            ? $.run(PanToTask.make({ project: fly.project, id: fly.id }))
            : fly._tag === "Project"
              ? $.run(PanTo.make({ project: fly.project }))
              : fly._tag === "Terminal"
                ? $.run(FocusTerminal.make({ address: fly.address }))
                : $.run(PanTo.make({ project: fly.project })).run(
                    Select.make({ selection: { _tag: "Task", id: fly.id, project: fly.project } }),
                  ),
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
      // The ages count up while nothing else changes.
      Subscription.make(
        "clock",
        Stream.tick("30 seconds").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => Message.Ticked({ now })),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .panel()
        .title(`needs you · ${model.rows.length}`)
        .children(
          model.rows.map((row) => {
            const text = [row.text, row.project].filter(Boolean).join(" · ");
            const line = h
              .line()
              .mark(row.mark)
              .text(text)
              .wrap(true)
              .figure(
                row.since === null || model.now === 0 ? "" : durationText(model.now - row.since),
              )
              .tip(text);
            return row.fly === null ? line : line.on("click", Message.Clicked({ fly: row.fly }));
          }),
        )
        .gap(2),
  });

export default definePlugin({
  id: "needs-you",
  inject: { factory: Factory, waiting: Waiting },
  activate: (context, { factory, waiting }) =>
    context
      .view(viewOf("list", "hud.left", "Needs you", NeedsYouList(factory, waiting)))
      .pipe(Effect.asVoid),
});
