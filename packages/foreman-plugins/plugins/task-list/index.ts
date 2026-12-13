/**
 * task-list: the focused project's tasks in a panel in slot `hud.left`.
 *
 * The panel follows the canvas: when the camera settles on a project, that
 * project's tasks show (`canvas.focus`); the project select switches it by
 * hand until the camera settles on another. The tasks can be filtered by
 * status, label and epic, created, edited (title, description, definition of
 * done, priority, labels), moved between statuses and dispatched.
 *
 * Every read and write goes through the `Tracker` service (`foreman-tracker`),
 * which routes by project to the project's own tracker. A field or a move the
 * project's tracker cannot make is greyed out, and the panel says which. A
 * dispatch is the verb `foreman dispatch` runs, the operator's override. The
 * panel shows the step's mode for the selected task first; for an `ask` or
 * `off` step the first click asks to confirm and the second dispatches.
 */
import { Effect, Option, Schema, Stream } from "effect";
import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { BoardTask, type TaskBoard } from "foreman/task-board";
import { Support } from "foreman/tracker";
import { definePlugin } from "../../src/plugin-host.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { viewFor } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import {
  EMPTY_DRAFT,
  MOVES,
  PRIORITIES,
  changesOf,
  draftOf,
  epicOptions,
  fieldEnabled,
  isEmpty,
  labelOptions,
  missingFields,
  moveEnabled,
  rowText,
  statusOptions,
  visibleTasks,
  type Draft,
  type Move,
} from "./state.ts";

const Filter = Schema.Struct({
  status: Schema.NullOr(BoardTask.fields.status),
  label: Schema.NullOr(Schema.String),
  epic: Schema.NullOr(Schema.String),
});

const DraftSchema = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
  definitionOfDone: Schema.String,
  priority: Schema.Number,
  labels: Schema.String,
});

const Message = UiSchema.TaggedEnum({
  Projects: { projects: Schema.Array(Schema.String) },
  Focused: { project: Schema.NullOr(Schema.String) },
  PickedProject: { index: Schema.Int },
  Loaded: {
    project: Schema.String,
    tasks: Schema.Array(BoardTask),
    support: Support,
    note: Schema.String,
  },
  Failed: { reason: Schema.String },
  FilteredStatus: { index: Schema.Int },
  FilteredLabel: { index: Schema.Int },
  FilteredEpic: { index: Schema.Int },
  PickedTask: { index: Schema.Int },
  Typed: {
    field: Schema.Literals(["title", "description", "definitionOfDone", "labels"]),
    value: Schema.String,
  },
  PickedPriority: { index: Schema.Int },
  Saved: {},
  NewTitle: { value: Schema.String },
  Created: {},
  Moved: { move: Schema.Literals(MOVES) },
  /** What the policy holds the selected task's next step with, as a sentence, or null. */
  Held: { task: Schema.String, notice: Schema.NullOr(Schema.String) },
  Dispatched: {},
});

type Board = TaskBoard["Service"];

/**
 * The panel over `board`, following `focus`. Both are injected so a test needs
 * neither a canvas nor the real tracker.
 */
export const TaskListPanel = (options: {
  readonly board: Board;
  readonly focus: Stream.Stream<Option.Option<string>>;
}) => {
  const { board } = options;

  /** The project's tasks and what its tracker supports, as a `Loaded` message. */
  const reload = (project: string, note: string) =>
    Effect.all({ tasks: board.tasks(project), support: board.supports(project) }).pipe(
      Effect.map(({ tasks, support }) => Message.Loaded({ project, tasks, support, note })),
    );

  const failed = Effect.match({
    onSuccess: (message: typeof Message.Type) => message,
    onFailure: (error: { readonly detail: string }) => Message.Failed({ reason: error.detail }),
  });

  const Load = Command.make("Load", { args: { project: Schema.String } }, ({ project }) =>
    reload(project, "").pipe(failed),
  );

  const Save = Command.make(
    "Save",
    {
      args: {
        task: BoardTask,
        draft: DraftSchema,
        support: Support,
      },
    },
    ({ task, draft, support }) =>
      Effect.gen(function* () {
        const changes = changesOf(task, draft, support);
        if (Object.values(changes.edit).some((value) => value !== undefined)) {
          yield* board.edit(task.id, changes.edit);
        }
        if (Option.isSome(changes.priority)) {
          yield* board.setPriority(task.id, changes.priority.value);
        }
        if (Option.isSome(changes.labels)) {
          yield* board.setLabels(task.id, changes.labels.value);
        }
        return yield* reload(task.project, `saved ${task.id}`);
      }).pipe(failed),
  );

  const Create = Command.make(
    "Create",
    { args: { project: Schema.String, title: Schema.String } },
    ({ project, title }) =>
      board.create({ project, title, description: "", labels: [] }).pipe(
        Effect.andThen((id) => reload(project, `created ${id}`)),
        failed,
      ),
  );

  const Move_ = Command.make(
    "Move",
    { args: { project: Schema.String, task: Schema.String, move: Schema.Literals(MOVES) } },
    ({ project, task, move }) =>
      board.move(task, move).pipe(Effect.andThen(reload(project, `${task}: ${move}`)), failed),
  );

  const ReadHold = Command.make("ReadHold", { args: { task: Schema.String } }, ({ task }) =>
    board.hold(task).pipe(
      Effect.map((notice) => Message.Held({ task, notice: Option.getOrNull(notice) })),
      failed,
    ),
  );

  const Dispatch = Command.make(
    "Dispatch",
    { args: { project: Schema.String, task: Schema.String } },
    ({ project, task }) =>
      board.dispatch(task).pipe(
        Effect.andThen(({ rung }) => reload(project, `dispatched ${task} on ${rung}`)),
        failed,
      ),
  );

  return component({
    name: "TaskList",
    props: Schema.Struct({}),
    model: Schema.Struct({
      projects: Schema.Array(Schema.String),
      /** What the camera last settled on, whether or not it is a registered project. */
      focus: Schema.NullOr(Schema.String),
      project: Schema.NullOr(Schema.String),
      tasks: Schema.Array(BoardTask),
      support: Schema.NullOr(Support),
      filter: Filter,
      selected: Schema.NullOr(Schema.String),
      /** What the policy holds the selected task's next step with, null when nothing. */
      held: Schema.NullOr(Schema.String),
      /** Whether the operator has been asked to confirm dispatching past `held`. */
      confirming: Schema.Boolean,
      draft: DraftSchema,
      newTitle: Schema.String,
      note: Schema.String,
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({
      projects: [],
      focus: null,
      project: null,
      tasks: [],
      support: null,
      filter: { status: null, label: null, epic: null },
      selected: null,
      held: null,
      confirming: false,
      draft: EMPTY_DRAFT,
      newTitle: "",
      note: "",
    }),
    update: ($, message) => {
      const model = $.model;
      const selectedTask = model.tasks.find((task) => task.id === model.selected);
      /** Show `project`, with its tasks read anew. */
      const show = (project: string, focus: string | null = model.focus) =>
        $.evolve({
          project,
          focus,
          selected: null,
          held: null,
          confirming: false,
          draft: EMPTY_DRAFT,
          support: null,
          tasks: [],
          note: "",
        }).run(Load.make({ project }));
      return Message.match(message, {
        Projects: ({ projects }) => {
          const start =
            model.project ??
            (model.focus !== null && projects.includes(model.focus) ? model.focus : projects[0]);
          return start === undefined
            ? $.evolve({ projects })
            : $.evolve({ projects, project: start }).run(Load.make({ project: start }));
        },
        Focused: ({ project }) =>
          project !== null && model.projects.includes(project) && project !== model.project
            ? show(project, project)
            : $.evolve({ focus: project }),
        PickedProject: ({ index }) => {
          const picked = model.projects[index];
          return picked === undefined ? $.model : show(picked);
        },
        Loaded: ({ project, tasks, support, note }) =>
          project !== model.project
            ? $.model
            : $.evolve({
                tasks,
                support,
                note,
                // A task that left the list (moved, deleted) ends the selection.
                ...(tasks.some((task) => task.id === model.selected)
                  ? {}
                  : { selected: null, draft: EMPTY_DRAFT }),
                newTitle: note.startsWith("created") ? "" : model.newTitle,
              }),
        Failed: ({ reason }) => $.evolve({ note: reason }),
        FilteredStatus: ({ index }) =>
          $.evolve({
            filter: { ...model.filter, status: statusOptions(model.tasks)[index - 1] ?? null },
          }),
        FilteredLabel: ({ index }) =>
          $.evolve({
            filter: { ...model.filter, label: labelOptions(model.tasks)[index - 1] ?? null },
          }),
        FilteredEpic: ({ index }) =>
          $.evolve({
            filter: { ...model.filter, epic: epicOptions(model.tasks)[index - 1]?.id ?? null },
          }),
        PickedTask: ({ index }) => {
          const picked = visibleTasks(model.tasks, model.filter)[index];
          return picked === undefined
            ? $.model
            : $.evolve({
                selected: picked.id,
                held: null,
                confirming: false,
                draft: draftOf(picked),
                note: "",
              }).run(ReadHold.make({ task: picked.id }));
        },
        Typed: ({ field, value }) => $.evolve({ draft: { ...model.draft, [field]: value } }),
        PickedPriority: ({ index }) => $.evolve({ draft: { ...model.draft, priority: index + 1 } }),
        Saved: () =>
          selectedTask === undefined || model.support === null
            ? $.model
            : $.run(Save.make({ task: selectedTask, draft: model.draft, support: model.support })),
        NewTitle: ({ value }) => $.evolve({ newTitle: value }),
        Created: () =>
          model.project === null || model.newTitle.trim() === ""
            ? $.model
            : $.run(Create.make({ project: model.project, title: model.newTitle.trim() })),
        Moved: ({ move }) =>
          model.project === null ||
          selectedTask === undefined ||
          !moveEnabled(selectedTask, model.support ?? undefined, move)
            ? $.model
            : $.run(Move_.make({ project: model.project, task: selectedTask.id, move })),
        Held: ({ task, notice }) =>
          task === model.selected ? $.evolve({ held: notice }) : $.model,
        Dispatched: () =>
          model.project === null || selectedTask === undefined
            ? $.model
            : model.held !== null && !model.confirming
              ? $.evolve({ confirming: true, note: `${model.held}; dispatch anyway?` })
              : $.evolve({ confirming: false, note: `dispatching ${selectedTask.id}` }).run(
                  Dispatch.make({ project: model.project, task: selectedTask.id }),
                ),
      });
    },
    subscriptions: () => [
      Subscription.make(
        "projects",
        Stream.fromEffect(board.projects).pipe(
          Stream.map((projects) => Message.Projects({ projects })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "focus",
        options.focus.pipe(
          Stream.map((focus) => Message.Focused({ project: Option.getOrNull(focus) })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) => {
      const support = model.support ?? undefined;
      const task = model.tasks.find((candidate) => candidate.id === model.selected);
      const shown = visibleTasks(model.tasks, model.filter);
      const statuses = statusOptions(model.tasks);
      const labels = labelOptions(model.tasks);
      const epics = epicOptions(model.tasks);
      const draft: Draft = model.draft;
      const editable = (field: Parameters<typeof fieldEnabled>[1]) =>
        task !== undefined && fieldEnabled(support, field);
      const missing = missingFields(support);
      const indexOf = <T>(list: ReadonlyArray<T>, value: T | null) =>
        value === null ? 0 : list.indexOf(value) + 1;
      return h
        .panel(
          h.text("project"),
          h
            .select()
            .options([...model.projects])
            .selected(model.project === null ? null : model.projects.indexOf(model.project))
            .on("select", (event) => Message.PickedProject({ index: event.index })),
          h.text("status"),
          h
            .select()
            .options(["all", ...statuses])
            .selected(indexOf(statuses, model.filter.status))
            .on("select", (event) => Message.FilteredStatus({ index: event.index })),
          h.text("label"),
          h
            .select()
            .options(["all", ...labels])
            .selected(indexOf(labels, model.filter.label))
            .on("select", (event) => Message.FilteredLabel({ index: event.index })),
          h.text("epic"),
          h
            .select()
            .options(["all", ...epics.map((epic) => `${epic.id} ${epic.title}`)])
            .selected(
              model.filter.epic === null
                ? 0
                : epics.findIndex((epic) => epic.id === model.filter.epic) + 1,
            )
            .on("select", (event) => Message.FilteredEpic({ index: event.index })),
          shown.length === 0
            ? h.text("no task matches").role("muted")
            : h
                .list()
                .items(shown.map(rowText))
                .selected(task === undefined || !shown.includes(task) ? null : shown.indexOf(task))
                .on("select", (event) => Message.PickedTask({ index: event.index })),
          h.text("new task"),
          h
            .input()
            .value(model.newTitle)
            .placeholder("title")
            .on("change", (event) => Message.NewTitle({ value: event.value }))
            .on("submit", () => Message.Created()),
          h
            .button()
            .on("click", Message.Created())
            .disabled(model.newTitle.trim() === "")
            .children("create"),
          h.text(task === undefined ? "select a task to edit it" : `edit ${task.id}`),
          h
            .input()
            .value(draft.title)
            .placeholder("title")
            .disabled(!editable("title"))
            .on("change", (event) => Message.Typed({ field: "title", value: event.value })),
          h
            .textarea()
            .value(draft.description)
            .placeholder("description")
            .disabled(!editable("description"))
            .on("change", (event) => Message.Typed({ field: "description", value: event.value })),
          h
            .textarea()
            .value(draft.definitionOfDone)
            .placeholder("definition of done")
            .disabled(!editable("definitionOfDone"))
            .on("change", (event) =>
              Message.Typed({ field: "definitionOfDone", value: event.value }),
            ),
          h
            .select()
            .options([...PRIORITIES])
            .selected(draft.priority - 1)
            .disabled(!editable("priority"))
            .on("select", (event) => Message.PickedPriority({ index: event.index })),
          h
            .input()
            .value(draft.labels)
            .placeholder("labels, comma separated")
            .disabled(!editable("labels"))
            .on("change", (event) => Message.Typed({ field: "labels", value: event.value })),
          h
            .button()
            .on("click", Message.Saved())
            .disabled(
              task === undefined ||
                support === undefined ||
                isEmpty(changesOf(task, draft, support)),
            )
            .children("save"),
          ...MOVES.map((move: Move) =>
            h
              .button()
              .on("click", Message.Moved({ move }))
              .disabled(!moveEnabled(task, support, move))
              .children(move),
          ),
          h
            .button()
            .on("click", Message.Dispatched())
            .disabled(task === undefined || task.status !== "open")
            .children(model.confirming ? "confirm dispatch" : "dispatch"),
          h.text(
            [
              model.note,
              model.held !== null && !model.confirming ? model.held : "",
              missing.length === 0 ? "" : `this tracker cannot change: ${missing.join(", ")}`,
            ]
              .filter((line) => line !== "")
              .join("\n"),
          ),
        )
        .title("tasks")
        .gap(4);
    },
  });
};

export default definePlugin({
  id: "task-list",
  inject: { board: Tracker },
  activate: (context, { board }) =>
    context.view(
      viewFor("task-list", "hud.left", "Tasks", (canvas) =>
        TaskListPanel({ board, focus: canvas.focus }),
      ),
    ),
});
