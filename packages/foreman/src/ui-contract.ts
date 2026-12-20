/**
 * The RpcGroup the web UI page and the UI server share (`docs/web-ui.md`).
 *
 * Each procedure's Schemas are foreman's: streams push readings, pipeline and
 * queue views; verbs call the same Effect functions the CLI uses.
 */
import { Effect, Schema as S } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  CatalogError,
  FleetError,
  PathsError,
  PipelineError,
  PolicyError,
  PromptError,
  RecordsError,
  NoTracker,
  Refused,
  WorkUnderWay,
  RegistryError,
  RepositoryError,
  RewriteError,
  TrackerError,
} from "./errors.ts";
import { PipelineChange, CompositeChange } from "./pipeline-edit.ts";
import { GraphView } from "./pipeline-graph-view.ts";
import { Policy, TRACKERS } from "./policy.ts";
import { ProjectRegistration, ProjectRemoval, REMOVE_MODES } from "./project-view.ts";
import { TaskState } from "tasks/item";
import { TraceReportView } from "./pipeline-trace-view.ts";
import { SimulateReportView } from "./pipeline-simulate-view.ts";
import {
  CompositeEditView,
  CompositeView,
  Flow,
  InstructionsView,
  PipelineEditView,
  PipelineShowView,
  ShownPipeline,
} from "./pipeline-view.ts";
import { TraceRequest } from "./trace-request.ts";
import { ProductionQuery, ProductionView } from "./production-view.ts";
import { Candidate, ModelBoard, ModelWrite } from "./models-board.ts";
import { Published, PublishedRow } from "./published-schema.ts";
import { AgentHistoryView, DEFAULT_HISTORY_TURNS } from "./agent-history-view.ts";
import { Check } from "./doctor.ts";
import { FactoryView } from "./factory-view.ts";
import { TaskGraphNode } from "./task-graph-view.ts";
import { HudView } from "./hud-view.ts";
import { FleetEvent } from "./fleet-events.ts";
import { TaskEvidenceView } from "./task-evidence-view.ts";
import { TaskChangesView, TaskDiffView } from "./task-changes-view.ts";
import { CanvasEdit, FloorLayout } from "./floor-layout.ts";
import { INTERVENTIONS, KEY_ONLY_ACTIONS } from "./view-names.ts";

const flowField = Flow.pipe(S.withDecodingDefault(Effect.succeed("across" as const)));

/** Streams that push a value at once and again at each change. */
export const DashboardReading = S.Struct({
  ...Published.fields,
  alerts: S.Struct({ notifications: S.Boolean, sounds: S.Boolean }),
});
export type DashboardReading = typeof DashboardReading.Type;

export const Readings = Rpc.make("Readings", {
  success: DashboardReading,
  stream: true,
});

/** Empty projects selects all. A scope includes direct neighbors across project boundaries. */
export const TaskGraph = Rpc.make("TaskGraph", {
  payload: { projects: S.Array(S.String) },
  success: S.Array(TaskGraphNode),
  error: S.Union([RecordsError, TrackerError]),
  stream: true,
});

/** The factory (`factory.ts`): pushed at once and again after each reading. */
export const Factory = Rpc.make("Factory", {
  success: FactoryView,
  stream: true,
});

/**
 * What the window bar shows of the fleet (`hud-view.ts`): pushed at once and
 * again whenever a reading changes it.
 */
export const Hud = Rpc.make("Hud", {
  success: HudView,
  stream: true,
});

/**
 * What happened in the fleet (`docs/design/events.md`): the newest
 * `EVENT_REPLAY` events at once, oldest first, then every later one, in the
 * order it was written.
 */
export const Events = Rpc.make("Events", {
  success: FleetEvent,
  error: S.Union([RecordsError, TrackerError]),
  stream: true,
});

/** `foreman doctor`'s checks (`doctor-command.ts`): pushed at once and again whenever they change. */
export const Doctor = Rpc.make("Doctor", {
  success: S.Array(Check),
  stream: true,
});

/**
 * The last turns of the agent in an hc terminal, from its session history, or
 * null when the terminal's session cannot be found (`agent-history.ts`).
 */
export const AgentHistory = Rpc.make("AgentHistory", {
  payload: {
    terminal: S.String,
    turns: S.Int.pipe(S.withDecodingDefault(Effect.succeed(DEFAULT_HISTORY_TURNS))),
  },
  success: S.NullOr(AgentHistoryView),
});

/** The floor's card order and the canvas's places: pushed at once and after each change. */
export const FloorLayoutStream = Rpc.make("FloorLayout", {
  success: FloorLayout,
  stream: true,
});

/** Saves the floor's whole card order, as a drop leaves it. */
export const FloorOrder = Rpc.make("FloorOrder", {
  payload: { order: S.Array(S.String) },
  success: FloorLayout,
  error: S.Union([RewriteError]),
});

/** Sets or forgets the places of the canvas's projects and terminals in one write. */
export const CanvasPlace = Rpc.make("CanvasPlace", {
  payload: CanvasEdit,
  success: FloorLayout,
  error: S.Union([RewriteError]),
});

export const Pipeline = Rpc.make("Pipeline", {
  payload: { project: S.String, flow: flowField },
  success: ShownPipeline,
  error: S.Union([PathsError, PipelineError, RegistryError]),
  stream: true,
});

export const Queue = Rpc.make("Queue", {
  payload: { project: S.String },
  success: S.Array(PublishedRow),
  error: S.Union([FleetError, RecordsError, TrackerError]),
  stream: true,
});

/** Pipeline verbs: one Rpc per exported Effect in `pipeline-command.ts`. */
export const PipelineShow = Rpc.make("PipelineShow", {
  payload: { project: S.String, flow: flowField },
  success: PipelineShowView,
  error: S.Union([PathsError, PipelineError, RegistryError]),
});

export const PipelineEdit = Rpc.make("PipelineEdit", {
  payload: { project: S.String, change: PipelineChange, flow: flowField },
  success: PipelineEditView,
  error: S.Union([PathsError, PipelineError, RegistryError, RewriteError]),
});

export const PipelineSave = Rpc.make("PipelineSave", {
  payload: { project: S.String },
  success: S.String,
  error: S.Union([PathsError, PipelineError, RegistryError, RewriteError]),
});

export const PipelineDiscard = Rpc.make("PipelineDiscard", {
  payload: { project: S.String },
  success: S.String,
  error: S.Union([RewriteError]),
});

export const PipelineInstructions = Rpc.make("PipelineInstructions", {
  payload: {
    name: S.String,
    text: S.optional(S.String),
  },
  success: InstructionsView,
  error: S.Union([PathsError, PipelineError, PromptError]),
});

export const PipelinePrompt = Rpc.make("PipelinePrompt", {
  payload: { project: S.String, block: S.String },
  success: S.String,
  error: S.Union([PathsError, PipelineError, PromptError]),
});

export const PipelineTrace = Rpc.make("PipelineTrace", {
  payload: { project: S.String, request: TraceRequest },
  success: TraceReportView,
  error: S.Union([PipelineError]),
});

export const PipelineSimulate = Rpc.make("PipelineSimulate", {
  payload: {
    project: S.String,
    seed: S.Int.pipe(S.withDecodingDefault(Effect.succeed(1))),
    hours: S.Finite.pipe(S.withDecodingDefault(Effect.succeed(72))),
  },
  success: SimulateReportView,
  error: S.Union([PathsError, PipelineError, RecordsError, RegistryError, TrackerError]),
});

export const PipelineGraph = Rpc.make("PipelineGraph", {
  payload: {
    project: S.String,
    statuses: S.Array(TaskState),
  },
  success: GraphView,
  error: S.Union([PipelineError, RecordsError, TrackerError]),
});

/** The production tab: what the closed runs and the landed tasks of a range turned out. */
export const Production = Rpc.make("Production", {
  payload: ProductionQuery.fields,
  success: ProductionView,
  error: S.Union([RecordsError, TrackerError]),
});

/** The ladder, the registered models and the reviewers, in one registry read. */
export const Models = Rpc.make("Models", { success: ModelBoard });

/**
 * The catalog models the operator's logins could run. Apart from `Models`
 * because it reads the network and may fail while the registry answers.
 */
export const ModelsCandidates = Rpc.make("ModelsCandidates", {
  success: S.Array(Candidate),
  error: S.Union([CatalogError]),
});

/** Sends one write of a Models board drop; a rule the write breaks is `Refused`. */
export const ModelsWrite = Rpc.make("ModelsWrite", {
  payload: { write: ModelWrite },
  error: S.Union([Refused]),
});

/*** Policy verbs: one Rpc per exported Effect in `policy-command.ts`. */
export const PolicyPause = Rpc.make("PolicyPause", {
  payload: { project: S.OptionFromOptional(S.String) },
  success: Policy,
  error: S.Union([PolicyError]),
});

export const PolicyResume = Rpc.make("PolicyResume", {
  payload: { project: S.OptionFromOptional(S.String) },
  success: Policy,
  error: S.Union([PolicyError]),
});

export const PolicyDrain = Rpc.make("PolicyDrain", {
  payload: {},
  success: Policy,
  error: S.Union([PolicyError]),
});

export const PolicySlots = Rpc.make("PolicySlots", {
  payload: { count: S.Int.check(S.isGreaterThan(0)) },
  success: Policy,
  error: S.Union([PolicyError]),
});

/**
 * Work-queue verbs: one Rpc per exported Effect in `store-commands.ts`, each
 * replying with the queue in the operator's order.
 */
export const QueueAdd = Rpc.make("QueueAdd", {
  payload: { id: S.String },
  success: S.Array(S.String),
  error: S.Union([PolicyError, RecordsError, Refused, TrackerError]),
});

export const QueueRemove = Rpc.make("QueueRemove", {
  payload: { id: S.String },
  success: S.Array(S.String),
  error: S.Union([PolicyError]),
});

export const QueueMove = Rpc.make("QueueMove", {
  payload: { id: S.String, position: S.Int.check(S.isGreaterThan(0)) },
  success: S.Array(S.String),
  error: S.Union([PolicyError, Refused]),
});

/** Project registry verbs: one Rpc per exported Effect in `project-command.ts`. */
export const ProjectList = Rpc.make("ProjectList", {
  success: S.Array(ProjectRegistration),
  error: S.Union([PolicyError]),
});

export const ProjectAdd = Rpc.make("ProjectAdd", {
  payload: {
    path: S.String,
    name: S.OptionFromOptional(S.String),
    tracker: S.OptionFromOptional(S.Literals(TRACKERS)),
  },
  success: ProjectRegistration,
  error: S.Union([Refused, NoTracker, PolicyError]),
});

export const ProjectRemove = Rpc.make("ProjectRemove", {
  payload: { name: S.String, mode: S.Literals(REMOVE_MODES) },
  success: ProjectRemoval,
  error: S.Union([
    Refused,
    WorkUnderWay,
    FleetError,
    PolicyError,
    PromptError,
    RecordsError,
    RepositoryError,
    TrackerError,
  ]),
});

/**
 * A row action and what it takes beyond the row's key: `complete` a reason for
 * the task log, `kill` an optional reason, and `intervene` how to resume and,
 * except for a review, the rung.
 */
export const RowAction = S.Union([
  S.TaggedStruct("approve", { hold: S.String }),
  S.TaggedStruct("return", { hold: S.String }),
  S.TaggedStruct("complete", { reason: S.String }),
  S.TaggedStruct("kill", { reason: S.OptionFromOptional(S.String) }),
  S.TaggedStruct("intervene", {
    how: S.Literals(INTERVENTIONS),
    rung: S.OptionFromOptional(S.String),
  }),
  S.Struct({ _tag: S.Literals(KEY_ONLY_ACTIONS) }),
]);
export type RowAction = typeof RowAction.Type;

/** Runs one row action, as `foreman <action> <id>` does: one Rpc for every verb in `ACTIONS_LIST`. */
export const TaskAction = Rpc.make("TaskAction", {
  payload: { id: S.String, action: RowAction },
  error: S.Union([
    Refused,
    FleetError,
    PolicyError,
    PromptError,
    RecordsError,
    RepositoryError,
    TrackerError,
  ]),
});

/** The proof a task shows before it lands (`task-evidence.ts`); the card's accept and send back are `TaskAction`s. */
export const TaskEvidence = Rpc.make("TaskEvidence", {
  payload: { id: S.String },
  success: TaskEvidenceView,
  error: S.Union([Refused, RecordsError, RepositoryError, TrackerError]),
});

/**
 * A task's changes wherever it works (`task-changes.ts`): its worktree, the
 * operator's checkout on its branch, or the checkout directly. The committed
 * changes since its base plus the uncommitted ones, one row per file.
 */
export const TaskChanges = Rpc.make("TaskChanges", {
  payload: { id: S.String },
  success: TaskChangesView,
  error: S.Union([Refused, RecordsError, RepositoryError, TrackerError]),
});

/** One changed file of a task, as a diff from the task's base. */
export const TaskDiff = Rpc.make("TaskDiff", {
  payload: { id: S.String, path: S.String },
  success: TaskDiffView,
  error: S.Union([Refused, RecordsError, RepositoryError, TrackerError]),
});

/** Composite verbs: one Rpc per exported Effect in `composite-command.ts`. */
export const CompositeShow = Rpc.make("CompositeShow", {
  payload: { name: S.String, flow: flowField },
  success: CompositeView,
  error: S.Union([PipelineError]),
});

export const CompositeEdit = Rpc.make("CompositeEdit", {
  payload: { name: S.String, change: CompositeChange, flow: flowField },
  success: CompositeEditView,
  error: S.Union([PipelineError, RewriteError]),
});

export const CompositeSave = Rpc.make("CompositeSave", {
  payload: { name: S.String },
  success: S.String,
  error: S.Union([PathsError, PipelineError, RegistryError, RewriteError]),
});

export const CompositeDiscard = Rpc.make("CompositeDiscard", {
  payload: { name: S.String },
  success: S.String,
  error: S.Union([RewriteError]),
});

export const CompositePrompt = Rpc.make("CompositePrompt", {
  payload: { name: S.String, block: S.String },
  success: S.String,
  error: S.Union([PathsError, PipelineError, PromptError]),
});

/** The contract the page and the UI server share. */
export const UiContract = RpcGroup.make(
  Readings,
  TaskGraph,
  Factory,
  Hud,
  Events,
  Doctor,
  AgentHistory,
  FloorLayoutStream,
  FloorOrder,
  CanvasPlace,
  Pipeline,
  Queue,
  PipelineShow,
  PipelineEdit,
  PipelineSave,
  PipelineDiscard,
  PipelineInstructions,
  PipelinePrompt,
  PipelineTrace,
  PipelineSimulate,
  PipelineGraph,
  Production,
  Models,
  ModelsCandidates,
  ModelsWrite,
  PolicyPause,
  PolicyResume,
  PolicyDrain,
  PolicySlots,
  QueueAdd,
  QueueMove,
  QueueRemove,
  ProjectList,
  ProjectAdd,
  ProjectRemove,
  TaskAction,
  TaskEvidence,
  TaskChanges,
  TaskDiff,
  CompositeShow,
  CompositeEdit,
  CompositeSave,
  CompositeDiscard,
  CompositePrompt,
);
