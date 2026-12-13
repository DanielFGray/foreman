/**
 * tasks: the fleet's tasks in one floating panel, as a list or as a graph.
 *
 * Both views read one set of tasks (the task graph the fleet publishes), one
 * filter (`state.ts`) and one selection, so switching view keeps what the
 * operator searched for and picked. The panel shows the camera's project and
 * the projects the operator pins; with neither it shows every project.
 *
 * A row or a node only selects: it asks the canvas to select the task
 * (`Select`), and the canvas's selection is the one selection, so a dot on the
 * floor highlights its row and a row opens the same detail panel
 * (`../task-detail`) that a dot does. The panel writes only to add a task,
 * through the `Tracker` service (`foreman-tracker`).
 */
import { Effect, Option, Schema as S, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { TaskBoard } from "foreman/task-board";
import { Graph, TaskGraphs } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { Select, viewFor, type CanvasSink } from "../../src/views.ts";
import { component, type Tags } from "../../src/vocabulary.ts";
import { Panels } from "../top-bar/panels.ts";
import { drawing, height, layout, short, width } from "./layout.ts";
import {
  NO_FILTER,
  choicesOf,
  rowText,
  rowsOf,
  scopeOf,
  type Filter as FilterState,
} from "./state.ts";

const Filter = S.Struct({
  query: S.String,
  status: S.String,
  priority: S.String,
  label: S.String,
  epic: S.String,
  done: S.Boolean,
});
const Point = S.Struct({ x: S.Finite, y: S.Finite });
const Room = S.Struct({ w: S.Finite, h: S.Finite });
const Mode = S.Literals(["list", "graph"]);
const Message = UiSchema.TaggedEnum({
  Visible: { open: S.Boolean },
  Hide: {},
  Settled: {},
  Room: { room: Room },
  Projects: { projects: S.Array(S.String) },
  Focused: { project: S.NullOr(S.String) },
  Graph: { graph: Graph },
  Show: { mode: Mode },
  Lanes: {},
  Filter: { filter: Filter },
  Pin: { index: S.Int },
  Pan: { offset: Point },
  Pick: { id: S.String },
  PickRow: { index: S.Int },
  /** The canvas's selection changed: the task selected, or null. */
  Selected: { id: S.NullOr(S.String) },
  Noted: { note: S.String, created: S.Boolean },
  Failed: { reason: S.String },
  NewTitle: { value: S.String },
  Create: {},
});

const Model = S.Struct({
  open: S.Boolean,
  room: Room,
  mode: Mode,
  /** The graph's lanes: false draws epic lanes, true the dependency depths. */
  priority: S.Boolean,
  graph: Graph,
  /** The registered projects. */
  projects: S.Array(S.String),
  /** What the camera last settled on, whether or not it is a registered project. */
  focus: S.NullOr(S.String),
  /** The projects the operator keeps in view, whatever the camera does. */
  pinned: S.Array(S.String),
  filter: Filter,
  offset: Point,
  /** The task the canvas has selected, whichever view or dot selected it. */
  selected: S.NullOr(S.String),
  busy: S.Boolean,
  newTitle: S.String,
  note: S.String,
  error: S.String,
});
type Model = typeof Model.Type;

type Board = Pick<TaskBoard["Service"], "projects" | "create">;

/** The room a panel assumes until its canvas says how much it has. */
const firstRoom = { w: 420, h: 640 };
const origin = { x: 0, y: 0 };
/**
 * The panel over `board` and the fleet's task `graph`, following `focus` and
 * `selection` and lying out to `room`. It draws only while `open`, which the
 * top bar's button flips. All are injected so a test needs neither a canvas
 * nor the fleet.
 */
export function Tasks(
  graph: Stream.Stream<typeof Graph.Type, string>,
  board: Board,
  focus: CanvasSink["focus"],
  selection: CanvasSink["selection"],
  room: CanvasSink["room"],
  open: SubscriptionRef.SubscriptionRef<boolean>,
) {
  const failed = Effect.match({
    onSuccess: (message: typeof Message.Type) => message,
    onFailure: (error: { readonly message: string }) => Message.Failed({ reason: error.message }),
  });

  const Shut = Command.make("TasksShut", { args: {} }, () =>
    SubscriptionRef.set(open, false).pipe(Effect.as(Message.Settled())),
  );

  const Make = Command.make(
    "TasksCreate",
    { args: { project: S.String, title: S.String } },
    ({ project, title }) =>
      board.create({ project, title, description: "", labels: [] }).pipe(
        Effect.map((id) => Message.Noted({ note: `created ${id}`, created: true })),
        failed,
      ),
  );

  return component({
    name: "Tasks",
    props: S.Struct({}),
    model: Model,
    message: Message,
    events: S.Never,
  }).make({
    init: () => ({
      selected: null,
      busy: false,
      note: "",
      open: false,
      room: firstRoom,
      mode: "list",
      priority: false,
      graph: [],
      projects: [],
      focus: null,
      pinned: [],
      filter: NO_FILTER,
      offset: origin,
      newTitle: "",
      error: "",
    }),
    update: ($, msg) => {
      const m = $.model;
      const scope = scopeOf(m.focus, m.pinned, m.projects);
      /** Ask the canvas to select `id`; its answer comes back as `Selected`. */
      const pick = (id: string) => {
        const task = m.graph.find((candidate) => candidate.id === id);
        return task === undefined
          ? m
          : $.run(Select.make({ selection: { _tag: "Task", id, project: task.project } }));
      };
      return Message.match(msg, {
        Visible: ({ open }) =>
          open === m.open
            ? m
            : open
              ? $.evolve({ open: true, error: "" })
              : $.evolve({ open: false, graph: [] }),
        Hide: () => $.run(Shut.make({})),
        Settled: () => m,
        Room: ({ room }) => (room.w === m.room.w && room.h === m.room.h ? m : $.evolve({ room })),
        Projects: ({ projects }) => $.evolve({ projects }),
        Focused: ({ project }) => $.evolve({ focus: project, offset: origin }),
        Graph: ({ graph }) => $.evolve({ graph }),
        Selected: ({ id }) => (id === m.selected ? m : $.evolve({ selected: id })),
        Show: ({ mode }) => (mode === m.mode ? m : $.evolve({ mode })),
        Lanes: () => $.evolve({ priority: !m.priority, offset: origin }),
        Filter: ({ filter }) => $.evolve({ filter, offset: origin }),
        Pin: ({ index }) => {
          // Entry 0 is the select's title, entry 1 clears the pins.
          if (index === 1) return $.evolve({ pinned: [], offset: origin });
          const name = pickable(m)[index - 2];
          return name === undefined
            ? m
            : $.evolve({
                pinned: m.pinned.includes(name)
                  ? m.pinned.filter((other) => other !== name)
                  : [...m.pinned, name],
                offset: origin,
              });
        },
        Pan: ({ offset }) => $.evolve({ offset }),
        Pick: ({ id }) => pick(id),
        PickRow: ({ index }) => {
          const row = rowsOf(m.graph, scope, m.filter)[index];
          return row === undefined ? m : pick(row.id);
        },
        Noted: ({ note, created }) =>
          $.evolve({ note, busy: false, newTitle: created ? "" : m.newTitle }),
        Failed: ({ reason }) => $.evolve({ note: reason, busy: false }),
        NewTitle: ({ value }) => $.evolve({ newTitle: value }),
        Create: () => {
          const project = scope[0];
          return project === undefined || m.newTitle.trim() === "" || m.busy
            ? m
            : $.evolve({ busy: true }).run(Make.make({ project, title: m.newTitle.trim() }));
        },
      });
    },
    subscriptions: ({ model }) => [
      Subscription.make(
        "open",
        SubscriptionRef.changes(open).pipe(Stream.map((open) => Message.Visible({ open }))),
      ),
      Subscription.make(
        "room",
        room.pipe(
          Stream.flatMap((room) =>
            Option.match(room, {
              onNone: () => Stream.empty,
              onSome: (room) => Stream.make(Message.Room({ room })),
            }),
          ),
        ),
      ),
      Subscription.make(
        "selection",
        selection.pipe(
          Stream.map((selected) =>
            Message.Selected({
              id: Option.match(selected, {
                onNone: () => null,
                onSome: (value) => (value._tag === "Task" ? value.id : null),
              }),
            }),
          ),
        ),
      ),
      Subscription.make(
        "projects",
        Stream.fromEffect(board.projects).pipe(
          Stream.map((projects) => Message.Projects({ projects })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "focus",
        focus.pipe(
          Stream.map((project) => Message.Focused({ project: Option.getOrNull(project) })),
        ),
      ),
      model.open &&
        Subscription.make(
          "graph",
          graph.pipe(
            Stream.map((graph) => Message.Graph({ graph })),
            Stream.catch((reason) => Stream.make(Message.Failed({ reason }))),
          ),
        ),
    ],
    view: (h, m) => {
      if (!m.open) return h.stack();
      const scope = scopeOf(m.focus, m.pinned, m.projects);
      return h
        .panel()
        .title("tasks")
        .gap(8)
        .children(
          header(h, m),
          scopeRow(h, m, scope),
          filters(h, m, scope),
          m.mode === "list" ? listView(h, m, scope) : graphView(h, m, scope),
          m.error === "" ? null : h.text(short(m.error, 60)),
          m.note === "" ? null : h.text(m.note).role("muted"),
        );
    },
  });
}

type TaskTags = Tags<typeof Message.Type>;

const button = (h: TaskTags, title: string, message: typeof Message.Type, disabled = false) =>
  h.button().disabled(disabled).on("click", message).children(title);

/** The names the project picker offers after its two fixed entries: the camera's project first. */
const pickable = (m: Model): ReadonlyArray<string> =>
  [...new Set([...(m.focus === null ? [] : [m.focus]), ...m.projects])].filter((name) =>
    m.projects.includes(name),
  );

/** The view switch and the close button. */
function header(h: TaskTags, m: Model) {
  return h
    .row(
      button(h, "List", Message.Show({ mode: "list" }), m.mode === "list"),
      button(h, "Graph", Message.Show({ mode: "graph" }), m.mode === "graph"),
      button(h, "Close", Message.Hide()),
    )
    .gap(12);
}

/** Which projects the panel shows, and the picker that pins more. */
function scopeRow(h: TaskTags, m: Model, scope: ReadonlyArray<string>) {
  const names = pickable(m);
  const label = scope.length === 0 ? "All projects" : scope.join(", ");
  return h
    .row(
      h
        .select()
        .options([
          "Projects…",
          "All projects",
          ...names.map(
            (name) =>
              `${m.pinned.includes(name) ? "− " : "+ "}${short(name, 16)}${name === m.focus ? " (camera)" : ""}`,
          ),
        ])
        .selected(0)
        .on("select", (event) => Message.Pin({ index: event.index })),
      h.text(short(label, 28)),
    )
    .gap(12);
}

/** The filter both views share. */
function filters(h: TaskTags, m: Model, scope: ReadonlyArray<string>) {
  const f = m.filter;
  const choices = choicesOf(m.graph, scope);
  const change = (changes: Partial<FilterState>) =>
    Message.Filter({ filter: { ...f, ...changes } });
  /** `values` with the active one kept, so a filter that matches nothing now still shows. */
  const withActive = (values: ReadonlyArray<string>, active: string) =>
    active === "" || values.includes(active) ? values : [...values, active];
  const options = (
    field: "status" | "label" | "priority",
    title: string,
    values: ReadonlyArray<string>,
  ) => {
    const shown = withActive(values, f[field]);
    return h
      .select()
      .options([title, ...shown.map((value) => short(value, 14))])
      .selected(shown.indexOf(f[field]) + 1)
      .on("select", (event) => change({ [field]: shown[event.index - 1] ?? "" }));
  };
  const epics = withActive(
    choices.epic.map((epic) => epic.id),
    f.epic,
  );
  return h
    .stack(
      h
        .row(
          h
            .input()
            .placeholder("Find task")
            .value(f.query)
            .on("change", (event) => change({ query: event.value })),
          button(h, f.done ? "Hide done" : "Show done", change({ done: !f.done })),
        )
        .gap(14),
      h.flow(
        options("status", "Status", choices.status),
        options("label", "Label", choices.label),
        options("priority", "Priority", choices.priority),
        h
          .select()
          .options([
            "Epic",
            ...epics.map((id) => {
              const epic = choices.epic.find((candidate) => candidate.id === id);
              return short(epic === undefined ? id : `${id} ${epic.title}`, 24);
            }),
          ])
          .selected(epics.indexOf(f.epic) + 1)
          .on("select", (event) => change({ epic: epics[event.index - 1] ?? "" })),
        button(h, "Reset", change(NO_FILTER)),
      ),
    )
    .gap(8);
}

/** The rows, and the field to add a task to the first shown project. */
function listView(h: TaskTags, m: Model, scope: ReadonlyArray<string>) {
  const rows = rowsOf(m.graph, scope, m.filter);
  const selected = rows.findIndex((task) => task.id === m.selected);
  return h
    .stack(
      h.text(`${rows.length} tasks   /   ${rows.filter((task) => task.dispatch).length} ready`),
      rows.length === 0
        ? h.text("no task matches").role("muted")
        : h
            .list()
            .items(rows.map(rowText))
            .selected(selected < 0 ? null : selected)
            .on("select", (event) => Message.PickRow({ index: event.index })),
      h.text("new task"),
      h
        .input()
        .value(m.newTitle)
        .placeholder("title")
        .on("change", (event) => Message.NewTitle({ value: event.value }))
        .on("submit", () => Message.Create()),
      button(h, "create", Message.Create(), scope.length === 0 || m.newTitle.trim() === ""),
    )
    .gap(8);
}

/** The drawing, panned and laid out to the panel's room. */
function graphView(h: TaskTags, m: Model, scope: ReadonlyArray<string>) {
  const tree = layout(m.graph, scope, m.filter, m.priority);
  const size = width(m.room.w);
  const draw = drawing(tree, size, m.offset, m.priority);
  const pan = (x: number, y: number) =>
    Message.Pan({ offset: { x: m.offset.x + x, y: m.offset.y + y } });
  return h
    .stack(
      h
        .row(
          button(h, m.priority ? "Epic lanes" : "Priority", Message.Lanes()),
          h.text(m.priority ? "Priority" : "Epic lanes").role("token_landed"),
          h.text(
            `${tree.nodes.size} tasks   /   ${tree.ready.length} ready   /   ${tree.links.length} links`,
          ),
        )
        .gap(16),
      h
        .shapes()
        .size(size, height)
        .shapes(draw.shapes)
        .on("press", (event) => {
          const task = draw.at(event);
          return task ? Message.Pick({ id: task.id }) : Message.Pan({ offset: m.offset });
        }),
      h
        .row(
          button(h, "←", pan(-size / 2, 0)),
          button(h, "↑", pan(0, -height / 2)),
          button(h, "↓", pan(0, height / 2)),
          button(h, "→", pan(size / 2, 0)),
          button(h, "Center", Message.Pan({ offset: origin })),
          h
            .select()
            .options([
              "Ready queue",
              ...tree.ready.map((task) => short(`#${task.dispatch?.position} ${task.title}`, 18)),
            ])
            .selected(0)
            .disabled(tree.ready.length === 0)
            .on("select", (event) => {
              const task = tree.ready[event.index - 1];
              return task ? Message.Pick({ id: task.id }) : Message.Pan({ offset: origin });
            }),
        )
        .gap(15),
    )
    .gap(8);
}

export default definePlugin({
  id: "tasks",
  inject: { graph: TaskGraphs, board: Tracker, panels: Panels },
  activate: (context, { graph, board, panels }) =>
    Effect.gen(function* () {
      // Open from the start: the panel replaces the always-shown task list.
      const open = yield* SubscriptionRef.make(true);
      yield* context.view(
        viewFor("tasks", "hud.float", "Tasks", (canvas) =>
          Tasks(graph, board, canvas.focus, canvas.selection, canvas.room, open),
        ),
      );
      yield* panels.list({ key: "tasks", label: "tasks", open });
    }),
});
