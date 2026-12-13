import { Effect, Option, Schema as S, Stream, SubscriptionRef } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import type { TaskBoard } from "foreman/task-board";
import { Graph, TaskGraphs } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { Panels } from "../top-bar/panels.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanToTask, viewFor, type CanvasSink } from "../../src/views.ts";
import { component, type Tags } from "../../src/vocabulary.ts";
import { PRIORITIES } from "../task-list/state.ts";
import { drawing, height, layout, short, status, summary, width, type Task } from "./layout.ts";

const Filter = S.Struct({
  projects: S.Array(S.String),
  done: S.Boolean,
  query: S.String,
  priority: S.String,
  status: S.String,
  label: S.String,
  epic: S.String,
});
const initial = {
  projects: [],
  done: true,
  query: "",
  priority: "",
  status: "",
  label: "",
  epic: "",
};
const Point = S.Struct({ x: S.Finite, y: S.Finite });
const Room = S.Struct({ w: S.Finite, h: S.Finite });
/** The room a panel assumes until its canvas says how much it has. */
const firstRoom = { w: 420, h: 640 };
const origin = { x: 0, y: 0 };
const Detail = S.Struct({
  description: S.String,
  log: S.String,
  priority: S.Boolean,
  hold: S.NullOr(S.String),
});
const Message = UiSchema.TaggedEnum({
  Visible: { open: S.Boolean },
  Hide: {},
  Settled: {},
  Room: { room: Room },
  Mode: {},
  Graph: { graph: Graph, focus: S.NullOr(S.String) },
  Filter: { filter: Filter },
  Pan: { offset: Point },
  Pick: { id: S.String },
  Back: {},
  Fly: {},
  Loaded: { id: S.String, detail: Detail },
  Priority: { value: S.Int },
  Dispatch: {},
  Result: { id: S.String, note: S.String },
  Error: { reason: S.String },
});
const Model = S.Struct({
  open: S.Boolean,
  room: Room,
  priority: S.Boolean,
  graph: Graph,
  filter: Filter,
  offset: Point,
  selected: S.NullOr(S.String),
  detail: S.NullOr(Detail),
  confirming: S.Boolean,
  busy: S.Boolean,
  note: S.String,
  error: S.String,
});
const cleared = { selected: null, detail: null, confirming: false, busy: false, note: "" };
type Board = Pick<
  TaskBoard["Service"],
  "tasks" | "logs" | "supports" | "hold" | "dispatch" | "setPriority"
>;

/**
 * The task graph: tasks and epics by what blocks them, with each task's place
 * in the dispatch queue. A panel that floats by default, only while `open`,
 * which the top bar's "task graph" button flips. The drawing and the text boxes
 * take the width of the room the canvas says the panel has, wherever it stands.
 */
export function TechTree(
  graph: Stream.Stream<typeof Graph.Type, string>,
  board: Board,
  focus: CanvasSink["focus"],
  room: CanvasSink["room"],
  open: SubscriptionRef.SubscriptionRef<boolean>,
) {
  const Shut = Command.make("TreeShut", { args: {} }, () =>
    SubscriptionRef.set(open, false).pipe(Effect.as(Message.Settled())),
  );
  const Load = Command.make(
    "TreeDetail",
    { args: { id: S.String, project: S.String, queued: S.Boolean } },
    ({ id, project, queued }) =>
      Effect.all({
        tasks: board.tasks(project),
        logs: board.logs(id),
        support: board.supports(project),
        hold: queued ? board.hold(id) : Effect.succeed(Option.none<string>()),
      }).pipe(
        Effect.match({
          onFailure: (e) => Message.Result({ id, note: e.message }),
          onSuccess: ({ tasks, logs, support, hold }) =>
            Message.Loaded({
              id,
              detail: {
                description: tasks.find((t) => t.id === id)?.description ?? "",
                log: logs.map((e) => e.message).join("\n"),
                priority: support.fields.includes("priority"),
                hold: Option.getOrNull(hold),
              },
            }),
        }),
      ),
  );
  const Write = Command.make(
    "TreeWrite",
    { args: { id: S.String, priority: S.NullOr(S.Int) } },
    ({ id, priority }) =>
      (priority === null
        ? board.dispatch(id).pipe(Effect.as("Dispatched " + id))
        : board.setPriority(id, priority).pipe(Effect.as("Saved P" + priority))
      ).pipe(
        Effect.match({
          onFailure: (e) => Message.Result({ id, note: e.message }),
          onSuccess: (note) => Message.Result({ id, note }),
        }),
      ),
  );
  return component({
    name: "TechTree",
    props: S.Struct({}),
    model: Model,
    message: Message,
    events: S.Never,
  }).make({
    init: () => ({
      ...cleared,
      open: false,
      room: firstRoom,
      priority: false,
      graph: [],
      filter: initial,
      offset: origin,
      error: "",
    }),
    update: ($, msg) => {
      const m = $.model;
      const task = m.graph.find((t) => t.id === m.selected);
      return Message.match(msg, {
        Visible: ({ open }) =>
          open === m.open
            ? m
            : open
              ? $.evolve({ open: true, filter: initial, offset: origin, error: "" })
              : $.evolve({ ...cleared, open: false, graph: [] }),
        Hide: () => $.run(Shut.make({})),
        Settled: () => m,
        Room: ({ room }) => (room.w === m.room.w && room.h === m.room.h ? m : $.evolve({ room })),
        Mode: () => $.evolve({ priority: !m.priority, offset: origin }),

        Graph: ({ graph, focus }) => {
          const project =
            (graph.some((t) => t.project === focus) ? focus : null) ??
            graph.find((t) => t.dispatch?.position === 1)?.project ??
            graph[0]?.project;
          const filter =
            !m.graph.length && !m.filter.projects.length && project
              ? { ...m.filter, projects: [project] }
              : m.filter;
          const current = graph.find((t) => t.id === m.selected);
          if (current?.dispatch && !task?.dispatch) {
            return $.evolve({ graph, filter, detail: null, confirming: false }).run(
              Load.make({ id: current.id, project: current.project, queued: true }),
            );
          }
          return $.evolve({ graph, filter, ...(!current ? cleared : {}) });
        },
        Filter: ({ filter }) => $.evolve({ filter, offset: origin }),
        Pan: ({ offset }) => $.evolve({ offset }),
        Pick: ({ id }) => {
          const t = m.graph.find((t) => t.id === id);
          return t
            ? $.evolve({ ...cleared, selected: id }).run(
                Load.make({ id, project: t.project, queued: t.dispatch !== null }),
              )
            : m;
        },
        Back: () => $.evolve(cleared),
        Fly: () =>
          task
            ? $.evolve({ ...cleared, open: false, graph: [] }).run(
                PanToTask.make({ project: task.project, id: task.id }),
                Shut.make({}),
              )
            : m,
        Loaded: ({ id, detail }) => (id === m.selected ? $.evolve({ detail }) : m),
        Priority: ({ value }) =>
          task && m.detail?.priority && !m.busy && PRIORITIES[value - 1]
            ? $.evolve({ busy: true, confirming: false, note: "Saving…" }).run(
                Write.make({ id: task.id, priority: value }),
              )
            : m,
        Dispatch: () =>
          !task?.dispatch || !m.detail || m.busy
            ? m
            : m.detail.hold && !m.confirming
              ? $.evolve({ confirming: true, note: "Override this hold?" })
              : $.evolve({ confirming: false, busy: true, note: "Dispatching…" }).run(
                  Write.make({ id: task.id, priority: null }),
                ),
        Result: ({ id, note }) => (id === m.selected ? $.evolve({ busy: false, note }) : m),
        Error: ({ reason }) => $.evolve({ error: reason }),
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
      model.open &&
        Subscription.make(
          "tasks",
          focus.pipe(
            Stream.take(1),
            Stream.flatMap((p) =>
              graph.pipe(
                Stream.map((graph) => Message.Graph({ graph, focus: Option.getOrNull(p) })),
              ),
            ),
            Stream.catch((reason) => Stream.make(Message.Error({ reason }))),
          ),
        ),
    ],
    view: (h, m) => {
      const button = buttons(h);
      if (!m.open) return h.stack();
      const task = m.graph.find((t) => t.id === m.selected);
      const header = h.row(button("Close", Message.Hide())).gap(20);
      const panel = h.panel().title("task graph").gap(10);
      if (m.error) return panel.children(header, h.text(short(m.error, 44)));
      return panel.children(header, task ? taskCard(h, m, task) : treeView(h, m));
    },
  });
}
type TreeTags = Tags<typeof Message.Type>;
const buttons =
  (h: TreeTags) =>
  (title: string, message: typeof Message.Type, disabled = false) =>
    h.button().disabled(disabled).on("click", message).children(title);
function taskCard(h: TreeTags, m: typeof Model.Type, task: Task) {
  const button = buttons(h);
  const detail = m.detail;
  const children = m.graph.filter((t) => t.epic === task.id);
  const explain = task.dispatch
    ? `Queue #${task.dispatch.position} · score ${task.dispatch.score}`
    : task.blockedBy.length
      ? "Waits for " + task.blockedBy.join(", ")
      : status(task) + " · outside dispatch queue";
  const info = [
    task.title,
    explain,
    summary(task),
    detail?.hold,
    m.note,
    ...children.map((c) => status(c) + "   " + c.title),
  ]
    .filter(Boolean)
    .join("\n");
  const area = (value: string) =>
    h.textarea().size(width(m.room.w), 142).disabled(true).value(value);
  return h
    .stack(
      h
        .row(
          button("Back", Message.Back()),
          h.text(short(task.project + " / " + task.id, 24)),
          button("Fly to task", Message.Fly()),
        )
        .gap(12),
      area(info),
      h
        .row(
          h.text("Priority"),
          h
            .select()
            .options(PRIORITIES)
            .selected(task.priority - 1)
            .disabled(!detail?.priority || m.busy)
            .on("select", (e) => Message.Priority({ value: e.index + 1 })),
          task.dispatch &&
            button(
              m.confirming ? "Confirm dispatch" : "Dispatch",
              Message.Dispatch(),
              !detail || m.busy,
            ),
        )
        .gap(12),
      h.text("Description"),
      area(detail?.description ?? ""),
      h.text("Log"),
      area(detail?.log ?? ""),
    )
    .gap(10);
}

function treeView(h: TreeTags, m: typeof Model.Type) {
  const button = buttons(h);
  const f = m.filter;
  const filter = (changes: Partial<typeof f>) => Message.Filter({ filter: { ...f, ...changes } });
  const projects = unique(m.graph.map((t) => t.project));
  const options = (
    field: "status" | "label" | "epic" | "priority",
    title: string,
    values: readonly string[],
  ) =>
    h
      .select()
      .options([title, ...values.map((v) => short(v, 14))])
      .selected(values.indexOf(f[field]) + 1)
      .on("select", (e) => filter({ [field]: values[e.index - 1] ?? "" }));
  const tree = layout(m.graph, f, m.priority);
  const size = width(m.room.w);
  const draw = drawing(tree, size, m.offset, m.priority);
  const pan = (x: number, y: number) =>
    Message.Pan({ offset: { x: m.offset.x + x, y: m.offset.y + y } });
  const scope = f.projects.length === 0 ? "All projects" : f.projects.join(", ");
  const scopeFilter = h
    .row(
      h
        .select()
        .options([
          "Projects…",
          "All projects",
          ...projects.map((p) => (f.projects.includes(p) ? "− " : "+ ") + short(p, 16)),
        ])
        .selected(0)
        .on("select", (e) => {
          if (e.index === 0) return filter({});
          const p = projects[e.index - 2];
          const projectsSelected =
            p === undefined
              ? []
              : f.projects.includes(p)
                ? f.projects.filter((q) => q !== p)
                : [...f.projects, p];
          return filter({ projects: projectsSelected });
        }),
      h.text(short(scope, 20)),
    )
    .gap(12);
  const search = h
    .row(
      h
        .input()
        .placeholder("Find task")
        .value(f.query)
        .on("change", (e) => filter({ query: e.value })),
      button(f.done ? "Hide done" : "Show done", filter({ done: !f.done })),
      button(m.priority ? "Epic lanes" : "Priority", Message.Mode()),
    )
    .gap(14);
  const labels = h
    .row(
      options("label", "Label", unique(m.graph.flatMap((t) => t.labels))),
      options("status", "Status", unique(m.graph.map(status))),
    )
    .gap(10);
  const group = h
    .row(
      options("priority", "Priority", unique(m.graph.map((t) => String(t.priority)))),
      options("epic", "Epic", unique(m.graph.flatMap((t) => (t.epic ? [t.epic] : [])))),
      button("Reset", filter({ ...initial, projects: f.projects })),
    )
    .gap(10);
  return h
    .stack(
      h.flow(search, scopeFilter).gap(20),
      h.flow(labels, group).gap(10),
      h
        .row(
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
        .on("press", (e) => {
          const t = draw.at(e);
          return t ? Message.Pick({ id: t.id }) : Message.Pan({ offset: m.offset });
        }),
      h
        .row(
          button("←", pan(-size / 2, 0)),
          button("↑", pan(0, -height / 2)),
          button("↓", pan(0, height / 2)),
          button("→", pan(size / 2, 0)),
          button("Center", Message.Pan({ offset: origin })),
          h
            .select()
            .options([
              "Ready queue",
              ...tree.ready.map((t) => short("#" + t.dispatch?.position + " " + t.title, 18)),
            ])
            .selected(0)
            .disabled(!tree.ready.length)
            .on("select", (e) => {
              const t = tree.ready[e.index - 1];
              return t ? Message.Pick({ id: t.id }) : Message.Pan({ offset: origin });
            }),
        )
        .gap(15),
    )
    .gap(10);
}
const unique = (items: string[]) => [...new Set(items)].sort();

export default definePlugin({
  id: "tech-tree",
  inject: { graph: TaskGraphs, board: Tracker, panels: Panels },
  activate: (context, { graph, board, panels }) =>
    Effect.gen(function* () {
      const open = yield* SubscriptionRef.make(false);
      yield* context.view(
        viewFor("tech-tree", "hud.float", "Task graph", (canvas) =>
          TechTree(graph, board, canvas.focus, canvas.room, open),
        ),
      );
      yield* panels.list({ key: "tech-tree", label: "task graph", open });
    }),
});
