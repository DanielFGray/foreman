/**
 * task-detail: the selected task's detail panel, docked on the right while a
 * task is selected. It follows the canvas's selection (`canvas.selection`), so
 * a row of the tasks list, a node of its graph and a dot on the floor open the
 * same panel, and it draws nothing while the selection is not a task.
 *
 * Every field the project's tracker supports is edited where it stands and
 * saved on its own: a text field shows its own save and revert buttons once it
 * differs from the task, and the priority saves when picked. A field the
 * tracker cannot change is greyed out, and the panel says why. The status
 * moves and the dispatch are the tracker's writes too, and are greyed the same
 * way. The log is read every few seconds while the task is selected (a GitHub or
 * Linear project reads it over the network, so the period is not shorter), and
 * the task is read again when the fleet's graph says it changed.
 *
 * The actions on a running task (kill, reject, intervene) are the command
 * card's buttons: this plugin offers them (`offers.ts`) and draws none.
 * The frame's close button hides the panel (the plugin's own open state); the
 * canvas's selection stays, and the next task picked shows the panel again.
 */
import { Clock, type Duration, Effect, Option, Schema as S, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { FactoryToken } from "foreman/factory-view";
import { BoardTask, type TaskBoard } from "foreman/task-board";
import { Support } from "foreman/tracker";
import { elapsedText } from "../../src/duration.ts";
import { Factory, Graph, TaskActions, TaskGraphs } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanToTask, Select, viewFor, type CanvasSink } from "../../src/views.ts";
import { component, type Tags } from "../../src/vocabulary.ts";
import { Offers } from "../command-card/offers.ts";
import { offersOf } from "./offers.ts";
import {
  MOVES,
  PRIORITIES,
  TEXT_FIELDS,
  fieldEnabled,
  greyedReason,
  dirtyEdits,
  isDirty,
  moveEnabled,
  parseLabels,
  shownOf,
  type Edits,
  type Move,
  type TextField,
} from "./state.ts";

/** How often the open task's log is read again. */
const LOG_EVERY: Duration.Input = "5 seconds";
/** How many of the newest log entries the panel shows. */
const LOG_LINES = 40;

const Field = S.Literals(TEXT_FIELDS);
const Picked = S.Struct({ id: S.String, project: S.String });
/** The selected task as its tracker holds it, what its tracker supports, and what holds its next step. */
const Detail = S.Struct({
  task: BoardTask,
  support: Support,
  /** What the policy holds the task's next step with, as a sentence, or null. */
  hold: S.NullOr(S.String),
});

const Message = UiSchema.TaggedEnum({
  /** The canvas's selection changed: the task selected, or null. */
  Selected: { selection: S.NullOr(Picked) },
  /** The fleet's task graph changed. */
  Graph: { graph: Graph },
  Read: { tokens: S.Array(FactoryToken) },
  Ticked: { now: S.Finite },
  /** The task as the tracker holds it after the read or write numbered `read`. */
  Loaded: { id: S.String, detail: S.NullOr(Detail), note: S.String, read: S.Int },
  Logged: { id: S.String, lines: S.Array(S.String) },
  Failed: { reason: S.String },
  Typed: { field: Field, value: S.String },
  Save: { field: Field },
  Revert: { field: Field },
  PickPriority: { index: S.Int },
  Move: { move: S.Literals(MOVES) },
  Dispatch: {},
  Fly: {},
  /** The frame's close button hid the panel, or a pick showed it again. */
  Visible: { open: S.Boolean },
});

const EditsSchema = S.Struct({
  title: S.optionalKey(S.String),
  description: S.optionalKey(S.String),
  definitionOfDone: S.optionalKey(S.String),
  labels: S.optionalKey(S.String),
});

const Model = S.Struct({
  open: S.Boolean,
  selection: S.NullOr(Picked),
  detail: S.NullOr(Detail),
  edits: EditsSchema,
  log: S.Array(S.String),
  tokens: S.Array(FactoryToken),
  now: S.Finite,
  /** The number of the latest read or write started: an answer to an earlier one is stale. */
  reads: S.Int,
  /** The selected task's node in the last graph, as text: a change reads the task again. */
  seen: S.String,
  /** Whether the operator has been asked to confirm dispatching past `detail.hold`. */
  confirming: S.Boolean,
  busy: S.Boolean,
  note: S.String,
});
type Model = typeof Model.Type;

type Board = Pick<
  TaskBoard["Service"],
  | "tasks"
  | "supports"
  | "hold"
  | "logs"
  | "edit"
  | "setPriority"
  | "setLabels"
  | "move"
  | "dispatch"
>;

const cleared = {
  detail: null,
  edits: {},
  log: [],
  seen: "",
  confirming: false,
  busy: false,
  note: "",
};

/**
 * The panel over `board`, following `sources.selection`, and reading the
 * fleet's task `graph` and `factory` reading. All are injected so a test needs
 * neither a canvas nor the fleet.
 */
export function TaskDetail(
  board: Board,
  sources: {
    readonly selection: CanvasSink["selection"];
    readonly graph: Stream.Stream<typeof Graph.Type, string>;
    readonly factory: Stream.Stream<{
      readonly boxes: ReadonlyArray<{ readonly tokens: ReadonlyArray<FactoryToken> }>;
    }>;
    /** Whether the panel shows: the frame's close button sets it false, and a pick sets it true. */
    readonly open: SubscriptionRef.SubscriptionRef<boolean>;
    /** How often the log is read again; a test shortens it. */
    readonly logEvery?: Duration.Input;
  },
) {
  /** The task as `project`'s tracker holds it. */
  const read = (id: string, project: string) =>
    Effect.all({
      tasks: board.tasks(project),
      support: board.supports(project),
      hold: board.hold(id),
    }).pipe(
      Effect.map(({ tasks, support, hold }) => {
        const task = tasks.find((candidate) => candidate.id === id);
        return task === undefined ? null : { task, support, hold: Option.getOrNull(hold) };
      }),
    );

  const failed = Effect.match({
    onSuccess: (message: typeof Message.Type) => message,
    onFailure: (error: { readonly message: string }) => Message.Failed({ reason: error.message }),
  });

  const Load = Command.make(
    "TaskDetailRead",
    { args: { id: S.String, project: S.String, read: S.Int } },
    ({ id, project, read: number }) =>
      read(id, project).pipe(
        Effect.map((detail) => Message.Loaded({ id, detail, note: "", read: number })),
        failed,
      ),
  );

  const Write = Command.make(
    "TaskDetailSave",
    { args: { task: BoardTask, field: Field, value: S.String, read: S.Int } },
    ({ task, field, value, read: number }) =>
      Effect.gen(function* () {
        if (field === "labels") yield* board.setLabels(task.id, parseLabels(value));
        else yield* board.edit(task.id, { [field]: value });
        const detail = yield* read(task.id, task.project);
        return Message.Loaded({ id: task.id, detail, note: `saved ${field}`, read: number });
      }).pipe(failed),
  );

  const Prioritise = Command.make(
    "TaskDetailPriority",
    { args: { id: S.String, project: S.String, priority: S.Int, read: S.Int } },
    ({ id, project, priority, read: number }) =>
      board.setPriority(id, priority).pipe(
        Effect.andThen(read(id, project)),
        Effect.map((detail) =>
          Message.Loaded({ id, detail, note: "saved priority", read: number }),
        ),
        failed,
      ),
  );

  const Step = Command.make(
    "TaskDetailMove",
    { args: { id: S.String, project: S.String, move: S.Literals(MOVES), read: S.Int } },
    ({ id, project, move, read: number }) =>
      board.move(id, move).pipe(
        Effect.andThen(read(id, project)),
        Effect.map((detail) =>
          Message.Loaded({ id, detail, note: `${id}: ${move}`, read: number }),
        ),
        failed,
      ),
  );

  const Show = Command.make("TaskDetailShow", { args: {} }, () =>
    SubscriptionRef.set(sources.open, true).pipe(Effect.as(Message.Visible({ open: true }))),
  );

  const Send = Command.make(
    "TaskDetailDispatch",
    { args: { id: S.String, project: S.String, read: S.Int } },
    ({ id, project, read: number }) =>
      board.dispatch(id).pipe(
        Effect.andThen(({ rung }) =>
          read(id, project).pipe(
            Effect.map((detail) =>
              Message.Loaded({ id, detail, note: `dispatched ${id} on ${rung}`, read: number }),
            ),
          ),
        ),
        failed,
      ),
  );

  return component({
    name: "TaskDetail",
    props: S.Struct({}),
    model: Model,
    message: Message,
    events: S.Never,
  }).make({
    init: () => ({ ...cleared, open: true, selection: null, tokens: [], now: 0, reads: 0 }),
    update: ($, msg) => {
      const m = $.model;
      const detail = m.detail;
      const sameTask = (id: string) => m.selection?.id === id;
      // Each read or write takes the next number, and only the latest one's answer is kept: a
      // slow read that started before a write cannot put the task back as it was.
      const next = m.reads + 1;
      return Message.match(msg, {
        Selected: ({ selection }) => {
          // A task picked while the panel is hidden shows it again.
          const shown = selection !== null && !m.open;
          if (selection?.id === m.selection?.id) return shown ? $.run(Show.make({})) : m;
          if (selection === null) return $.evolve({ selection, reads: next, ...cleared });
          const loading = $.evolve({ selection, reads: next, ...cleared }).run(
            Load.make({ id: selection.id, project: selection.project, read: next }),
          );
          return shown ? loading.run(Show.make({})) : loading;
        },
        Visible: ({ open }) => $.evolve({ open }),
        Graph: ({ graph }) => {
          const node = graph.find((task) => task.id === m.selection?.id);
          // A write in flight reads the task itself when it ends, so its own change is not read twice.
          if (node === undefined || m.selection === null || m.busy) return m;
          const seen = JSON.stringify(node);
          if (seen === m.seen) return m;
          // The first sighting only records the node: the selection already read the task.
          return m.seen === ""
            ? $.evolve({ seen })
            : $.evolve({ seen, reads: next }).run(
                Load.make({ id: m.selection.id, project: m.selection.project, read: next }),
              );
        },
        Read: ({ tokens }) => $.evolve({ tokens }),
        Ticked: ({ now }) => $.evolve({ now }),
        Loaded: ({ id, detail: loaded, note, read }) =>
          !sameTask(id) || read !== m.reads
            ? m
            : $.evolve({
                detail: loaded,
                edits: loaded === null ? m.edits : dirtyEdits(loaded.task, m.edits),
                confirming: false,
                busy: false,
                note: note === "" ? m.note : note,
              }),
        Logged: ({ id, lines }) => (sameTask(id) ? $.evolve({ log: lines }) : m),
        Failed: ({ reason }) => $.evolve({ note: reason, busy: false, confirming: false }),
        Typed: ({ field, value }) => $.evolve({ edits: { ...m.edits, [field]: value } }),
        Revert: ({ field }) =>
          $.evolve({
            edits: Object.fromEntries(Object.entries(m.edits).filter(([name]) => name !== field)),
          }),
        Save: ({ field }) => {
          const value = m.edits[field];
          return detail === null ||
            value === undefined ||
            m.busy ||
            !isDirty(detail.task, m.edits, field)
            ? m
            : $.evolve({ busy: true, reads: next }).run(
                Write.make({ task: detail.task, field, value, read: next }),
              );
        },
        PickPriority: ({ index }) =>
          detail === null ||
          m.busy ||
          !fieldEnabled(detail.support, "priority") ||
          index + 1 === detail.task.priority
            ? m
            : $.evolve({ busy: true, reads: next }).run(
                Prioritise.make({
                  id: detail.task.id,
                  project: detail.task.project,
                  priority: index + 1,
                  read: next,
                }),
              ),
        Move: ({ move }) =>
          detail === null || m.busy || !moveEnabled(detail.task, detail.support, move)
            ? m
            : $.evolve({ busy: true, reads: next }).run(
                Step.make({ id: detail.task.id, project: detail.task.project, move, read: next }),
              ),
        Dispatch: () =>
          detail === null || m.busy || detail.task.status !== "open"
            ? m
            : detail.hold !== null && !m.confirming
              ? $.evolve({ confirming: true, note: `${detail.hold}; dispatch anyway?` })
              : $.evolve({
                  confirming: false,
                  busy: true,
                  reads: next,
                  note: `dispatching ${detail.task.id}`,
                }).run(Send.make({ id: detail.task.id, project: detail.task.project, read: next })),
        Fly: () =>
          detail === null
            ? m
            : $.run(PanToTask.make({ project: detail.task.project, id: detail.task.id })),
      });
    },
    subscriptions: ({ model }) => [
      Subscription.make(
        "selection",
        sources.selection.pipe(
          Stream.map((selected) =>
            Message.Selected({
              selection: Option.match(selected, {
                onNone: () => null,
                onSome: (value) =>
                  value._tag === "Task" ? { id: value.id, project: value.project } : null,
              }),
            }),
          ),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "factory",
        sources.factory.pipe(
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
      Subscription.make(
        "open",
        SubscriptionRef.changes(sources.open).pipe(Stream.map((open) => Message.Visible({ open }))),
      ),
      model.selection !== null &&
        model.open &&
        Subscription.make(
          "graph",
          sources.graph.pipe(
            Stream.map((graph) => Message.Graph({ graph })),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
      model.selection !== null &&
        model.open &&
        Subscription.make("log", model.selection.id, (id) =>
          Stream.tick(sources.logEvery ?? LOG_EVERY).pipe(
            Stream.mapEffect(() =>
              board.logs(id).pipe(
                Effect.map((entries) =>
                  Message.Logged({
                    id,
                    lines: entries.slice(-LOG_LINES).map((entry) => entry.message),
                  }),
                ),
                Effect.catch((error: { readonly message: string }) =>
                  Effect.succeed(
                    Message.Logged({ id, lines: [`log unreadable: ${error.message}`] }),
                  ),
                ),
              ),
            ),
          ),
        ),
    ],
    view: (h, m) => {
      if (m.selection === null || !m.open) return h.stack();
      const task = m.detail?.task;
      const support = m.detail?.support;
      const token = m.tokens.find((candidate) => candidate.key === m.selection?.id);
      return h
        .panel()
        .title(`task ${m.selection.id}`)
        .gap(8)
        .children(
          h.row(button(h, "Fly to task", Message.Fly(), task === undefined)).gap(12),
          task === undefined
            ? h.text(m.note === "" ? "reading the task…" : m.note).role("muted")
            : h.text(
                [
                  `${task.project} · ${task.status}`,
                  token === undefined
                    ? ""
                    : `step ${token.node ?? "-"} · ${elapsedText(token.startedAt, m.now)}`,
                ]
                  .filter((part) => part !== "")
                  .join(" · "),
              ),
          ...(task === undefined || support === undefined
            ? []
            : [
                textField(h, m, task, support, "title"),
                textField(h, m, task, support, "description"),
                textField(h, m, task, support, "definitionOfDone"),
                priority(h, m, task, support),
                textField(h, m, task, support, "labels"),
                actions(h, m, task, support, m.detail?.hold ?? null),
              ]),
          h.text(m.note).role("muted"),
          h.text("log"),
          h.text(m.log.length === 0 ? "no log" : m.log.join("\n")),
        );
    },
  });
}

type DetailTags = Tags<typeof Message.Type>;
type Task = BoardTask;
type Supported = Support;

const button = (h: DetailTags, title: string, message: typeof Message.Type, disabled = false) =>
  h.button().disabled(disabled).on("click", message).children(title);

/** The text a field's label shows. */
const LABELS: Record<TextField | "priority", string> = {
  title: "title",
  description: "description",
  definitionOfDone: "definition of done",
  priority: "priority",
  labels: "labels, comma separated",
};

/** One text field in place: its label, its input, its save and revert once it differs, and why it is greyed. */
function textField(h: DetailTags, m: Model, task: Task, support: Supported, field: TextField) {
  const value = shownOf(task, m.edits as Edits, field);
  const enabled = fieldEnabled(support, field);
  const change = (event: { readonly value: string }) =>
    Message.Typed({ field, value: event.value });
  const input =
    field === "title" || field === "labels"
      ? h
          .input()
          .value(value)
          .placeholder(LABELS[field])
          .disabled(!enabled)
          .on("change", change)
          .on("submit", () => Message.Save({ field }))
      : h
          .textarea()
          .value(value)
          .placeholder(LABELS[field])
          .disabled(!enabled)
          .on("change", change);
  const dirty = isDirty(task, m.edits as Edits, field);
  return h
    .stack(
      h.text(LABELS[field]).role("muted"),
      input,
      dirty
        ? h
            .row(
              button(h, `save ${field}`, Message.Save({ field }), m.busy),
              button(h, `revert ${field}`, Message.Revert({ field })),
            )
            .gap(12)
        : null,
      enabled ? null : h.text(greyedReason(task, support, field)).role("muted"),
    )
    .gap(4);
}

function priority(h: DetailTags, m: Model, task: Task, support: Supported) {
  const enabled = fieldEnabled(support, "priority");
  return h
    .stack(
      h.text(LABELS.priority).role("muted"),
      h
        .select()
        .options([...PRIORITIES])
        .selected(task.priority - 1)
        .disabled(!enabled || m.busy)
        .on("select", (event) => Message.PickPriority({ index: event.index })),
      enabled ? null : h.text(greyedReason(task, support, "priority")).role("muted"),
    )
    .gap(4);
}

/** The status moves, and the dispatch the operator's override sends. */
function actions(h: DetailTags, m: Model, task: Task, support: Supported, hold: string | null) {
  return h
    .stack(
      h.flow(
        ...MOVES.map((move: Move) =>
          button(h, move, Message.Move({ move }), m.busy || !moveEnabled(task, support, move)),
        ),
      ),
      button(
        h,
        m.confirming ? "confirm dispatch" : "dispatch",
        Message.Dispatch(),
        task.status !== "open" || m.busy,
      ),
      hold !== null && !m.confirming ? h.text(hold).role("muted") : null,
    )
    .gap(6);
}

export default definePlugin({
  id: "task-detail",
  inject: {
    board: Tracker,
    graph: TaskGraphs,
    factory: Factory,
    actions: TaskActions,
    offers: Offers,
  },
  activate: (context, { board, graph, factory, actions, offers }) =>
    Effect.gen(function* () {
      // The row actions of a running task are the command card's buttons, not this panel's.
      yield* offers.offer(factory.pipe(Stream.map((view) => offersOf(view, actions))));
      const open = yield* SubscriptionRef.make(true);
      yield* context.view(
        viewFor(
          "task-detail",
          "hud.right",
          "Task",
          (canvas) => TaskDetail(board, { selection: canvas.selection, graph, factory, open }),
          SubscriptionRef.set(open, false),
        ),
      );
    }),
});
