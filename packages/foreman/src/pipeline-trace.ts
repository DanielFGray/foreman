// A pretend task's walk through a pipeline, decided by the rules the
// dispatcher runs: each pretend event is folded with `stepOf` and `applyRow`
// over a task held in memory, and `place` reads where it stands after each.
// Nothing is read from or written to the store. The simulator
// (`pipeline-simulate.ts`) moves its tasks with the same events.
import { Option } from "effect";
import type { TraceRequest } from "./trace-request.ts";
import type { Run } from "tasks";
import { type BlockSeat, NO_SEATS, seatAt } from "./agent-rung.ts";
import { wallTargetOf } from "./harness.ts";
import type { Seat } from "./ladder.ts";
import {
  type AgentNode,
  type CommandNode,
  type Exit,
  exitsOf,
  LANDED,
  type LandNode,
  type Pipeline,
  type Placement,
  place,
  QUEUE,
  routeWorkspace,
} from "./pipeline.ts";
import { factsOf } from "./pipeline-facts.ts";
import type { TraceReportView, TraceStepView } from "./pipeline-trace-view.ts";
import type { Item } from "./records.ts";
import { seatOf } from "./reviewers.ts";
import { newRunFor } from "./run-record.ts";
import { applyRow, openAgentOf, type RunEvent, stepOf, type StepRules } from "./run-step.ts";

/** The task a trace pretends to run: what a filter or a router reads of it. */
export type PretendTask = TraceRequest["task"];

/**
 * What the operator pretends happened at the block the task stands at, in the
 * words `offers` lists: `exit:<name>`, `stop`, and `wall` where one shows, at
 * an agent; `passed` or `failed` at a command; `landed`, `conflicted` or
 * `broke` at a land; and `landed` at a done.
 */
export type TraceEvent = string;

/** Where the task stands after the start or after one event, and what it may do next. */
export interface TraceStep {
  readonly event: TraceEvent | undefined;
  readonly placement: Placement;
  readonly rung: BlockSeat | undefined;
  readonly parked: string | undefined;
  readonly tip: string;
  readonly route: ReadonlyArray<string>;
  readonly offers: ReadonlyArray<TraceEvent>;
}

export interface Trace {
  readonly steps: ReadonlyArray<TraceStep>;
  /** The first event the block it reached does not offer; the trace stops before it. */
  readonly refused:
    | { readonly event: TraceEvent; readonly offers: ReadonlyArray<TraceEvent> }
    | undefined;
}

/** The facts a trace assumes, which the dispatcher reads from the world instead. */
export const TRACE_ASSUMES = {
  accounts:
    "Every account is funded. A rung on an account this task's own runs stopped on a usage wall stays off for it, as it does in the dispatcher.",
  gates: "Every gate permits its step.",
} as const;

/**
 * Walks `task` through `rules.pipeline` with `events`, from scratch.
 *
 * After the start and after each event, an agent block the task waits at
 * opens a run on the rung `rungAt` picks, as a dispatch does. An event the
 * block does not offer stops the trace.
 */
export const traceOf = (
  input: PretendTask,
  events: ReadonlyArray<TraceEvent>,
  rules: TraceRules,
): Trace => {
  let task = pretend(input);
  let route: ReadonlyArray<string> = [];
  const steps: Array<TraceStep> = [];
  const settle = (event: TraceEvent | undefined) => {
    const settled = dispatched(task, rules);
    task = settled.task;
    route = routeAfter(route, settled.placement);
    const offers = task.parked === undefined ? offersAt(settled.placement, settled.rung) : [];
    steps.push({
      event,
      placement: settled.placement,
      rung: settled.rung,
      parked: task.parked,
      tip: task.tip,
      route,
      offers,
    });
    return offers;
  };

  let offers = settle(undefined);
  for (const event of events) {
    if (!offers.includes(event)) return { steps, refused: { event, offers } };
    task = afterEvent(task, place(rules.pipeline, factsOf(task, rules.pipeline)), event, rules);
    offers = settle(event);
  }
  return { steps, refused: undefined };
};

/** The pipelines a project could be traced through: its draft, if any, and the one it runs. */
export interface TraceSources {
  readonly draft: Pipeline | undefined;
  /** The pipeline the project runs, and whether the operator drew it or it is the empty one. */
  readonly live: { readonly pipeline: Pipeline; readonly drawn: boolean };
}

/**
 * The trace `foreman pipeline trace --json` prints: through the project's
 * draft when it has one, else the pipeline it runs. An absent value is `null`
 * and a chosen rung is named, so the Foreman pane reads plain JSON.
 */
export const traceReport = (
  project: string,
  request: TraceRequest,
  sources: TraceSources,
  rules: Omit<StepRules, "pipeline">,
): TraceReportView => {
  const pipeline = sources.draft ?? sources.live.pipeline;
  const traced = traceOf(request.task, request.events, { ...rules, pipeline });
  return {
    project,
    source: sources.draft !== undefined ? "draft" : sources.live.drawn ? "saved" : "undrawn",
    assumes: TRACE_ASSUMES,
    ladder: rules.ladder.map((rung) => rung.name),
    attemptsPerLevel: rules.attemptsPerLevel,
    steps: traced.steps.map(stepJson),
    refused: traced.refused ?? null,
  };
};

/** A trace step as JSON: an absent value is `null`, and a rung is named. */
const stepJson = (step: TraceStep): TraceStepView => ({
  event: step.event ?? null,
  placement: step.placement,
  rung:
    step.rung === undefined
      ? null
      : step.rung._tag === "Dispatch"
        ? { _tag: "Dispatch", name: step.rung.seat.name }
        : { _tag: step.rung._tag },
  parked: step.parked ?? null,
  tip: step.tip,
  route: step.route,
  offers: step.offers,
});

/** The rules a trace reads: a step's, with the drawing it walks. */
export type TraceRules = StepRules & { readonly pipeline: Pipeline };

/** A task held in memory, which always has a tip: it is made up (`tipOf`). */
export type Pretend = Pick<
  Item,
  | "id"
  | "title"
  | "project"
  | "status"
  | "priority"
  | "parent"
  | "labels"
  | "runs"
  | "charges"
  | "parked"
> & { readonly tip: string };

export const pretend = (task: PretendTask): Pretend => ({
  id: "trace",
  title: "a pretend task",
  project: "trace",
  status: "open",
  priority: task.priority,
  parent: Option.fromNullishOr(task.parent),
  labels: task.size === undefined ? task.labels : [...task.labels, `size:${task.size}`],
  runs: [],
  charges: [],
  parked: undefined,
  tip: tipOf([]),
});

/**
 * The tip a task held in memory starts from: the commit its newest run
 * records, else `c0`. An author's exit names a new made-up commit (`atAgent`).
 */
export const tipOf = (runs: ReadonlyArray<Pick<Run, "commit">>): string =>
  runs.flatMap((run) => Option.toArray(run.commit)).at(-1) ?? "c0";

/**
 * The task placed, after an agent block it waits at opens its run. A parked
 * task opens none: the dispatcher's plan skips it.
 */
const dispatched = (
  task: Pretend,
  rules: TraceRules,
): {
  readonly task: Pretend;
  readonly placement: Placement;
  readonly rung: BlockSeat | undefined;
} => {
  const placement = place(rules.pipeline, factsOf(task, rules.pipeline));
  if (
    task.parked !== undefined ||
    placement._tag !== "At" ||
    placement.node.kind !== "agent" ||
    placement.state !== "waiting"
  ) {
    const open = placement._tag === "At" && placement.node.kind === "agent";
    return { task, placement, rung: open ? openRung(task, rules) : undefined };
  }
  const rung = seatAt(rules, placement.node, task, NO_SEATS, NO_SEATS);
  if (rung._tag !== "Dispatch") return { task, placement, rung };
  const opened = started(task, placement.node, rung.seat, rules);
  return {
    task: opened,
    placement: place(rules.pipeline, factsOf(opened, rules.pipeline)),
    rung,
  };
};

/** The seat of the task's open agent run, as a dispatch chose it. */
export const openRung = (task: Pretend, rules: StepRules): BlockSeat | undefined => {
  const run = openAgentOf(rules.pipeline, task)?.run;
  const seat = run === undefined ? undefined : seatOf(rules, run);
  return seat === undefined ? undefined : { _tag: "Dispatch", seat };
};

/** The task once a dispatch at `block` opens its run on `rung`. */
export const started = <T extends Pretend>(
  task: T,
  block: AgentNode,
  rung: Seat,
  rules: StepRules,
): T => folded(task, [startOf(task, block, rung, rules.pipeline)], rules);

/**
 * The event a dispatch at `block` makes: a reviewer reads the task's tip, and
 * a direct author records the tip it starts from as its base, as the
 * dispatcher records the checkout's HEAD.
 */
const startOf = (
  task: Pretend,
  block: AgentNode,
  rung: Seat,
  pipeline: Pipeline | undefined,
): RunEvent => {
  const direct =
    pipeline !== undefined && routeWorkspace(pipeline, factsOf(task, pipeline)) === "none";
  const run = newRunFor({
    task,
    branch: `foreman/${task.id}`,
    harness: rung.harness,
    model: rung.model,
    rung: rung.name,
    spends: rung.spends,
    role: block.role,
    node: block.id,
    commit: block.role === "review" ? task.tip : undefined,
    base: block.role === "author" && direct ? task.tip : undefined,
  });
  return block.role === "review" ? { _tag: "ReviewStarted", run } : { _tag: "AuthorStarted", run };
};

/** The task after `event` at the block it stands at, with the events settle would observe after it. */
export const afterEvent = <T extends Pretend>(
  task: T,
  placement: Placement,
  event: TraceEvent,
  rules: TraceRules,
): T => {
  if (placement._tag !== "At") return task;
  const { node } = placement;
  if (node.kind === "agent") return atAgent(task, node, event, rules);
  if (node.kind === "command") {
    // A command names one of its block's exits; the dispatcher refuses an exit
    // the block does not declare, and records nothing.
    const exit = node.exits.find((candidate) => candidate.name === event);
    if (exit === undefined) return task;
    // Only the built-in check command runs in this build; a drawn command of any
    // other command leaves the task at the block and records nothing, exactly as
    // the dispatcher's runCheck does. Recording a check run here would give the
    // block an ending it does not hold.
    if (node.of !== "check") return task;
    return folded(task, [checkedAt(task, node, exit)], rules);
  }
  if (node.kind === "land" && event === "landed" && exitsOf(node).length > 0) {
    return folded(task, [onwardOf(task, node)], rules);
  }
  return folded(task, [LANDINGS[event]!], rules);
};

/**
 * The landing of a pretend task at a land whose route goes on past it. The
 * trace pretends a fast-forward: the work lands as its tip, onto the commit
 * before it, so every block after the land reads the same tip.
 */
const onwardOf = (task: Pretend, node: LandNode): RunEvent => ({
  _tag: "Landed",
  onward: {
    project: task.project,
    task: task.id,
    node: node.id,
    ending: LANDED,
    commit: task.tip,
    base: `${task.tip}^`,
  },
});

/** What a land or a done block's outcome is, as a step names it. */
const LANDINGS: Readonly<Record<TraceEvent, RunEvent>> = {
  landed: { _tag: "Landed" },
  conflicted: { _tag: "Conflicted" },
  broke: { _tag: "Broke" },
};

/**
 * An agent's event: a stop or a wall as settle observes it, or an exit named
 * on the task's tip, an author's on a new made-up commit. Once its pane is
 * idle, an exit wired onward hands off; one wired to the queue returns the
 * review, or requeues the author.
 */
const atAgent = <T extends Pretend>(
  task: T,
  node: AgentNode,
  event: TraceEvent,
  rules: TraceRules,
): T => {
  const ran = Option.fromNullishOr(openAgentOf(rules.pipeline, task)).pipe(
    Option.flatMap((open) => open.run.rung),
    Option.getOrUndefined,
  );
  if (event === "stop") {
    const who = node.role === "review" ? `reviewer ${ran}` : (ran ?? "agent");
    return folded(task, [{ _tag: "Stalled", role: node.role, who }], rules);
  }
  if (event === "wall") return folded(task, [{ _tag: "Walled", role: node.role }], rules);
  const name = event.slice(EXIT.length);
  const exit = node.exits.find((candidate) => candidate.name === name);
  // The dispatcher refuses an exit the block does not declare, and records nothing.
  if (exit === undefined) return task;
  // One made-up commit per author run, so no two handoffs of a task share a tip.
  const tip =
    node.role === "author"
      ? `c${task.runs.filter((run) => run.role === "author").length}`
      : task.tip;
  const named = folded(
    { ...task, tip },
    [{ _tag: "ExitNamed", exit: exit.id, commit: tip, notes: Option.none() }],
    rules,
  );
  return handedOff(named, node, exit, rules);
};

/**
 * The task once the pane of the agent that named `exit` at `node` is idle: an
 * exit wired onward hands off at the task's tip, and one wired to the queue
 * returns the review, or requeues the author.
 */
export const handedOff = <T extends Pretend>(
  task: T,
  node: AgentNode,
  exit: Exit | undefined,
  rules: StepRules,
): T => {
  const settled: RunEvent =
    exit?.to !== QUEUE
      ? { _tag: "HandedOff", role: node.role, tip: task.tip }
      : node.role === "review"
        ? { _tag: "ReviewReturned" }
        : { _tag: "Requeued" };
  return folded(task, [settled], rules);
};

/** `task` after `events`, each written as the dispatcher writes it. */
const folded = <T extends Pretend>(task: T, events: ReadonlyArray<RunEvent>, rules: StepRules): T =>
  events.reduce((before, next) => applyRow(before, stepOf(before, next, rules).row), task);

const EXIT = "exit:";

const checkedAt = (task: Pretend, block: CommandNode, exit: Exit): RunEvent => ({
  _tag: "Checked",
  block,
  check: {
    project: task.project,
    task: task.id,
    node: block.id,
    command: typeof block.set["command"] === "string" ? block.set["command"] : "",
    commit: task.tip,
    // Only the built-in check reaches here; its exits are `passed` and `failed`,
    // the two endings a check run stores.
    ending: exit.id === "failed" ? "failed" : "passed",
  },
});

/**
 * The events the block a task stands at offers, in the words a trace takes.
 * A wall is offered only where the dispatcher can see one (`wallTargetOf`).
 */
export const offersAt = (
  placement: Placement,
  rung: BlockSeat | undefined,
): ReadonlyArray<TraceEvent> => {
  if (placement._tag !== "At") return [];
  const { node, state } = placement;
  switch (node.kind) {
    case "agent": {
      if (state !== "running") return [];
      const named = rung?._tag === "Dispatch" && wallTargetOf(rung.seat) !== undefined;
      return [
        ...node.exits.map((exit) => `${EXIT}${exit.name}`),
        "stop",
        ...(named ? ["wall"] : []),
      ];
    }
    case "command":
      return node.exits.map((exit) => exit.name);
    case "land":
      return ["landed", "conflicted", "broke"];
    case "done":
      return ["landed"];
  }
};

/** `route` with the gates and the block of `placement`, where it moved on. */
const routeAfter = (route: ReadonlyArray<string>, placement: Placement): ReadonlyArray<string> => {
  const at =
    placement._tag === "At"
      ? [...placement.gates.map((gate) => gate.id), placement.node.id]
      : placement._tag === "Outside"
        ? []
        : [placement.node];
  return at.length === 0 || route.at(-1) === at.at(-1) ? route : [...route, ...at];
};
