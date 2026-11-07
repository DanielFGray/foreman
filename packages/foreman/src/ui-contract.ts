/**
 * The RpcGroup the web UI page and the UI server share (`docs/web-ui.md`).
 *
 * Each procedure's Schemas are foreman's: streams push readings, pipeline and
 * queue views; verbs call the same Effect functions the CLI uses.
 */
import { Effect, Schema as S } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  FleetError,
  PathsError,
  PipelineError,
  PolicyError,
  PromptError,
  RecordsError,
  Refused,
  RegistryError,
  RepositoryError,
  RewriteError,
  TrackerError,
} from "./errors.ts";
import {
  LadderDocument,
  LadderLeveled,
  LadderPlaced,
  LadderThinkingResult,
  ReviewerThinkingResult,
  RungPlace,
  RungStatus,
} from "./ladder-view.ts";
import { PipelineChange, CompositeChange } from "./pipeline-edit.ts";
import { GraphView } from "./pipeline-graph-view.ts";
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
import { Policy, STEPS, STEP_MODES } from "./policy.ts";
import { Intervention, TaskDispatchResult, TaskShowView } from "./task-view.ts";
import { TraceRequest } from "./trace-request.ts";
import { Published, PublishedRow } from "./published-schema.ts";

const Step = S.Literals(STEPS);
const StepMode = S.Literals(STEP_MODES);
const optionalString = S.OptionFromOptionalNullOr(S.String);
const taskErrors = S.Union([
  Refused,
  FleetError,
  RecordsError,
  TrackerError,
  PolicyError,
  PathsError,
  PromptError,
  RepositoryError,
]);

const flowField = Flow.pipe(S.withDecodingDefault(Effect.succeed("across" as const)));

/** Streams that push a value at once and again at each change. */
export const Readings = Rpc.make("Readings", {
  success: Published,
  stream: true,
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
  payload: { project: S.String },
  success: GraphView,
  error: S.Union([PipelineError, RecordsError, TrackerError]),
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

/** Policy verbs: one Rpc per exported Effect in `policy-command.ts`. */
export const PolicySet = Rpc.make("PolicySet", {
  payload: { step: Step, setting: StepMode, project: optionalString },
  success: Policy,
  error: PolicyError,
});

export const PolicyPause = Rpc.make("PolicyPause", {
  payload: { project: optionalString },
  success: Policy,
  error: PolicyError,
});

export const PolicyResume = Rpc.make("PolicyResume", {
  payload: { project: optionalString },
  success: Policy,
  error: PolicyError,
});

export const PolicySlots = Rpc.make("PolicySlots", {
  payload: { count: S.Int },
  success: Policy,
  error: PolicyError,
});

export const PolicyGrant = Rpc.make("PolicyGrant", {
  payload: {
    scope: S.String,
    steps: S.Array(Step),
    remaining: S.OptionFromOptionalNullOr(S.Int),
  },
  success: Policy,
  error: PolicyError,
});

export const PolicyRevoke = Rpc.make("PolicyRevoke", {
  payload: { scope: S.String },
  success: Policy,
  error: PolicyError,
});

/** Ladder verbs: one Rpc per exported Effect in `ladder-command.ts`. */
export const LadderList = Rpc.make("LadderList", {
  success: S.Array(RungStatus),
  error: RegistryError,
});

export const LadderDocumentShow = Rpc.make("LadderDocument", {
  success: LadderDocument,
  error: RegistryError,
});

export const LadderAdd = Rpc.make("LadderAdd", {
  payload: {
    rung: S.String,
    model: S.String,
    thinking: optionalString,
    enabled: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(true))),
    note: optionalString,
    place: RungPlace,
  },
  success: LadderPlaced,
  error: RegistryError,
});

export const LadderMove = Rpc.make("LadderMove", {
  payload: { rung: S.String, place: RungPlace },
  success: LadderPlaced,
  error: RegistryError,
});

export const LadderLevel = Rpc.make("LadderLevel", {
  payload: { rung: S.String, level: S.Int },
  success: LadderLeveled,
  error: RegistryError,
});

export const LadderEnable = Rpc.make("LadderEnable", {
  payload: { rung: S.String },
  success: S.String,
  error: RegistryError,
});

export const LadderDisable = Rpc.make("LadderDisable", {
  payload: { rung: S.String },
  success: S.String,
  error: RegistryError,
});

export const LadderThinking = Rpc.make("LadderThinking", {
  payload: { rung: S.String, thinking: optionalString },
  success: LadderThinkingResult,
  error: RegistryError,
});

/** Reviewer verbs: one Rpc per exported Effect in `reviewers-command.ts`. */
export const ReviewersAdd = Rpc.make("ReviewersAdd", {
  payload: {
    name: S.String,
    model: S.String,
    thinking: optionalString,
    provider: optionalString,
  },
  success: S.String,
  error: RegistryError,
});

export const ReviewersRemove = Rpc.make("ReviewersRemove", {
  payload: { name: S.String },
  success: S.String,
  error: RegistryError,
});

export const ReviewersThinking = Rpc.make("ReviewersThinking", {
  payload: { name: S.String, thinking: optionalString },
  success: ReviewerThinkingResult,
  error: RegistryError,
});

/** Task verbs: show, dispatch, and each row action in ACTIONS_LIST. */
export const TaskShow = Rpc.make("TaskShow", {
  payload: { id: S.String },
  success: TaskShowView,
  error: S.Union([Refused, PathsError, PipelineError, RecordsError, TrackerError, RegistryError]),
});

export const TaskDispatch = Rpc.make("TaskDispatch", {
  payload: { id: S.String, rung: optionalString },
  success: TaskDispatchResult,
  error: taskErrors,
});

export const TaskComplete = Rpc.make("TaskComplete", {
  payload: { id: S.String, reason: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskRetry = Rpc.make("TaskRetry", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskRelease = Rpc.make("TaskRelease", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskClose = Rpc.make("TaskClose", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskTakeOver = Rpc.make("TaskTakeOver", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskFocus = Rpc.make("TaskFocus", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskKill = Rpc.make("TaskKill", {
  payload: { id: S.String, reason: optionalString },
  success: S.Void,
  error: taskErrors,
});

export const TaskIntervene = Rpc.make("TaskIntervene", {
  payload: { id: S.String, how: Intervention, rung: optionalString },
  success: S.Void,
  error: taskErrors,
});

export const TaskDescend = Rpc.make("TaskDescend", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskUnassign = Rpc.make("TaskUnassign", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskOnboard = Rpc.make("TaskOnboard", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskAdopt = Rpc.make("TaskAdopt", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskApprove = Rpc.make("TaskApprove", {
  payload: { id: S.String },
  success: S.Void,
  error: taskErrors,
});

export const TaskPreview = Rpc.make("TaskPreview", {
  payload: { id: S.String },
  success: S.String,
  error: taskErrors,
});

/** The contract the page and the UI server share. */
export const UiContract = RpcGroup.make(
  Readings,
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
  CompositeShow,
  CompositeEdit,
  CompositeSave,
  CompositeDiscard,
  CompositePrompt,
  PolicySet,
  PolicyPause,
  PolicyResume,
  PolicySlots,
  PolicyGrant,
  PolicyRevoke,
  LadderList,
  LadderDocumentShow,
  LadderAdd,
  LadderMove,
  LadderLevel,
  LadderEnable,
  LadderDisable,
  LadderThinking,
  ReviewersAdd,
  ReviewersRemove,
  ReviewersThinking,
  TaskShow,
  TaskDispatch,
  TaskComplete,
  TaskRetry,
  TaskRelease,
  TaskClose,
  TaskTakeOver,
  TaskFocus,
  TaskKill,
  TaskIntervene,
  TaskDescend,
  TaskUnassign,
  TaskOnboard,
  TaskAdopt,
  TaskApprove,
  TaskPreview,
);
