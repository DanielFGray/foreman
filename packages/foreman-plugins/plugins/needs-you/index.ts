/**
 * needs-you: the one list of what needs the operator, in the left dock. It
 * folds foreman's alerts (the `Factory` service) and the hc terminals that wait
 * for the operator (the `Waiting` service) into one list.
 *
 * A row shows a dot in the status's colour, why the operator is needed, the
 * project when known and, for a waiting terminal, how long it has waited and
 * what its program reports it waits on (a question with its options, a
 * permission, an error). A click on a terminal's row opens the terminal. A click
 * on an alert selects its task or its project, so `task-detail` shows the task
 * and `command-card` offers the answers. An alert that names no project (the
 * dispatcher stopped, the policy file is unreadable) has no click. The panel's
 * title carries the count.
 *
 * Order: the morning checkup first while it waits for an answer, then
 * foreman's alerts, in the order foreman ranks them, then the other terminals
 * oldest first. A `FactoryAlert` carries no time, so the two cannot
 * share one oldest-first order.
 */
import { Clock, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "../../src/foreman-client.ts";
import { definePlugin } from "trellis";
import { component, panel, Panels, ShowTerminal } from "trellis/panels";
import { Waiting, type Item as WaitingTerminal } from "../../src/attention.ts";
import { durationText } from "../../src/duration.ts";
import { taskRole } from "../../src/roles.ts";
import { Selectable, Selection, selectOn, type Selected } from "../../src/selection.ts";

/** What a row's click opens: the task's detail, the project's actions, or the terminal itself. */
export const Goal = Schema.Union([
  ...Selectable.members,
  Schema.TaggedStruct("Terminal", { address: Schema.String }),
]);
export type Goal = typeof Goal.Type;

/**
 * A row: its dot's colour role, its project ("" for none), its text, when it
 * began waiting (ms since the epoch, or null when nothing says), and what its
 * click opens, or null for a row that names nothing.
 */
export const Row = Schema.Struct({
  mark: Schema.String,
  project: Schema.String,
  text: Schema.String,
  since: Schema.NullOr(Schema.Finite),
  goal: Schema.NullOr(Goal),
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
    const task =
      alert.scope === "task" ||
      // An alert on a closed question: no token stands for it, and its task has the action.
      alert.actions.includes("overrule");
    const goal: Goal | null =
      alert.project === null
        ? null
        : task && alert.key !== null
          ? { _tag: "Task", project: alert.project, id: alert.key }
          : { _tag: "Project", name: alert.project };
    return [
      {
        // A task's dot wears its state's colour; anything else waits on the operator.
        mark: token === undefined ? "status_blocked" : taskRole(token.state),
        project: alert.project ?? "",
        text: alertText(alert.text, alert.detail),
        since: null,
        goal,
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
    goal: { _tag: "Terminal", address: terminal.address },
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
  Clicked: { goal: Goal },
});

/** The view of the list, fed by foreman's reading and the waiting terminals; a click sets `selection`. */
export const NeedsYouList = (
  factory: Stream.Stream<FactoryView>,
  waiting: Stream.Stream<ReadonlyArray<WaitingTerminal>>,
  selection: Selected,
) => {
  const Select = selectOn(selection);
  return component({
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
        Clicked: ({ goal }) =>
          goal._tag === "Terminal"
            ? $.run(ShowTerminal.make({ address: goal.address }))
            : $.run(Select.make({ selection: goal })),
      }),
    subscriptions: () => [
      Subscription.make(
        "needs",
        // Foreman's alerts show before hc has answered, and without it.
        Stream.zipLatest(factory, Stream.concat(Stream.succeed([]), waiting)).pipe(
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
            return row.goal === null ? line : line.on("click", Message.Clicked({ goal: row.goal }));
          }),
        )
        .gap(2),
  });
};

export default definePlugin({
  id: "needs-you",
  inject: { factory: Factory, waiting: Waiting, selection: Selection, panels: Panels },
  activate: ({ factory, waiting, selection, panels }) =>
    panels.add(
      panel(
        { name: "list", slot: "left", title: "Needs you" },
        NeedsYouList(factory, waiting, selection),
      ),
    ),
});
