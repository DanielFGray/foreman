/**
 * A project's pipeline: the graph of blocks a task moves through, from the
 * queue to a landing.
 *
 * An agent or a command ends its run by naming an exit, and each exit is a wire
 * to the block that comes next, or to `queue`: a return, which sends the task
 * back to wait in priority order with the evidence it earned (the rungs that
 * failed it, its attempts). Routers at the entry send it on by that evidence.
 * An exit may wire back to an earlier block, so the graph may hold cycles;
 * validation refuses a cycle that cannot end.
 *
 * Nothing here stores where a task is. `place` reads the task's last exit and
 * walks its wire as the drawing stands now, so an edit to a wire moves the
 * task. A run stores the id of the block it ran at and the id of the exit it
 * named, never a name, so a rename moves nothing. An exit the drawing lacks,
 * or one at a block it lacks, places the task nowhere: where it
 * goes then is the operator's decision. The editor keeps a block's id and an
 * exit's id across edits for the same reason.
 */
import { Effect, Graph, Option, Schema as S } from "effect";
import { type CommandKinds } from "./command-kinds.ts";
import { EXIT_NAME, PROCESS_ENDINGS } from "tasks/endings";
import type { TaskStatus } from "./records.ts";
import { mayAuthor } from "./ladder.ts";
import type { Seats } from "./reviewers.ts";
import { taskOf } from "./fleet.ts";

/** The step names a gate block can be configured with: the pipeline's structure, not a mode. */
export const STEPS = ["author", "climb", "review", "publish", "land"] as const;
export type Step = (typeof STEPS)[number];

/** The `to` of an exit that returns the task to the queue. */
export const QUEUE = "queue";

/**
 * Splits a wire target or a filter's qualified reference (`<block>` or
 * `<block>/<port>`) at its first `/`, giving the block and the entry or exit
 * after it. Block ids hold no `/` (the drawing check refuses one), so the first
 * `/` is the only separator.
 */
export const splitTarget = (target: string): readonly [string, string | undefined] => {
  const at = target.indexOf("/");
  return at < 0 ? [target, undefined] : [target.slice(0, at), target.slice(at + 1)];
};

/**
 * Why an agent can name a wall: the work cannot go on, whatever model tries.
 * `decision`: only the operator can decide something the task needs.
 * `prerequisite`: another task must finish first. `stale-brief`: the brief
 * contradicts the code. `environment`: the machine or its tools block the run.
 */
export const BLOCKED_REASONS = ["decision", "prerequisite", "stale-brief", "environment"] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

/**
 * A way to end a run, wired to the block that comes next, or to `queue`.
 *
 * `id` is the exit's identity: a run that names the exit stores it, and
 * placement looks it up. It is never reused within the pipeline. `name` is the
 * word an agent types and the pane shows, so a rename changes the name alone.
 * A command's exits are the command's, id and name alike, because the command
 * names them.
 *
 * `fails` charges a rung when the exit is named: `author` the rung of the
 * task's last author run, `self` the rung of the author block that named it.
 * A reviewer is no rung, so a review block names only `author`.
 *
 * `blocked` marks a wall: the agent says the work cannot go on and why. It
 * charges no rung and wires to a park block, so the task waits for the
 * operator with the agent's notes instead of returning to the ladder.
 * `empty` says what an empty branch handed over with this exit means. `claim`
 * is the author's claim that trunk already does what the task asks: the empty
 * branch goes to a reviewer, who checks the claim (`authorClaim` in
 * `src/lap.ts`). Without it, an empty branch is unfinished work.
 */
export const Exit = S.Struct({
  id: S.String,
  name: S.String,
  to: S.optional(S.String),
  fails: S.optional(S.Literals(["author", "self"])),
  empty: S.optional(S.Literal("claim")),
  blocked: S.optional(S.Literals(BLOCKED_REASONS)),
});
export type Exit = typeof Exit.Type;

/** Takes ready tasks in queue order that match its filter. */
export const SourceNode = S.Struct({
  kind: S.Literal("source"),
  id: S.String,
  filter: S.String,
  next: S.optional(S.String),
});

/** Sends a task on by the first route whose filter it matches. */
export const RouterNode = S.Struct({
  kind: S.Literal("router"),
  id: S.String,
  routes: S.Array(S.Struct({ when: S.String, to: S.optional(S.String) })),
  else: S.optional(S.String),
});

/** Holds a task before the next work block until the policy permits `step`. */
export const GateNode = S.Struct({
  kind: S.Literal("gate"),
  id: S.String,
  step: S.Literals(STEPS),
  next: S.optional(S.String),
});

/**
 * Runs an agent on the task.
 *
 * `model` is, for an author, `ladder` (an author-enabled rung of the lowest
 * level above the task's failures, the peer that started least recently) or a
 * rung name that allows authoring; for a reviewer, `reviewers` (the reviewer
 * that read least recently, off a spent account, preferring a model other than
 * the author's) or the name of one reviewer. `slots` caps how many of this block's
 * tasks run at once, inside the fleet's own limit. `exits` are the names the
 * agent may end its run with. `stopped` is what follows a run that named none:
 * `retry` (the default) keeps the task at the block, and the model rule picks
 * the next rung or reviewer; `park` parks it. `instructions` names the operator's text for
 * the agent, a file `<name>.md`; it defaults to the role. `vars` maps names to
 * text: the instructions may use `{{ <name> }}` for each one
 * (`docs/composite-blocks.md`).
 */
export const AgentNode = S.Struct({
  kind: S.Literal("agent"),
  id: S.String,
  role: S.Literals(["author", "review"]),
  model: S.String,
  instructions: S.optional(S.String),
  slots: S.optional(S.Int.check(S.isGreaterThan(0))),
  exits: S.Array(Exit),
  stopped: S.optional(S.Literals(["retry", "park"])),
  vars: S.optional(S.Record(S.String, S.String)),
});

/**
 * A parameter value: every settable field is a string, a string literal or an
 * int (`docs/composite-blocks.md`).
 */
export const ParamValue = S.Union([S.String, S.Int]);
export type ParamValue = typeof ParamValue.Type;

/**
 * Runs a command's command as a step on the task's route
 * (`docs/command-blocks.md`, sections 1 and 3).
 *
 * `of` names the command in the commands file, `set` fills its parameters, and
 * `exits` wires each exit the command declares. The command says where the
 * command runs, what it needs, and what its exits mean; the block says only
 * whether it waits for a heavy slot, because two blocks of one command can
 * differ in cost.
 */
export const CommandNode = S.Struct({
  kind: S.Literal("command"),
  id: S.String,
  of: S.String,
  set: S.Record(S.String, ParamValue).pipe(S.withDecodingDefault(Effect.succeed({}))),
  /**
   * Whether the command runs through the machine-wide heavy queue
   * (`docs/heavy.md`): it waits for a slot, and its time and peak memory are
   * recorded. Absent means false, which is why only `true` is ever written.
   */
  heavy: S.optional(S.Boolean),
  exits: S.Array(Exit),
});
export type CommandNode = typeof CommandNode.Type;

/**
 * A check block from before command blocks. It decodes so a drawing that
 * still holds one loads and can name its replacement; the engine never runs
 * it, and expansion refuses it.
 */
export const LegacyCheckNode = S.Struct({
  kind: S.Literal("check"),
  id: S.String,
  command: S.String,
  exits: S.Array(Exit),
});

/**
 * Makes the task's branch `foreman/<id>` from the tip of the branch its lands
 * name (`onto`), else from the checkout's branch. It runs no agent, and
 * placement walks through it: the branch is made when the first agent after
 * it dispatches, and git's record of the branch is what says it passed.
 */
export const BranchNode = S.Struct({
  kind: S.Literal("branch"),
  id: S.String,
  next: S.optional(S.String),
});

/**
 * Checks the task's branch out in a directory of its own. Like a branch block
 * it runs no agent and is walked through. An agent after a branch with no
 * worktree works in the operator's checkout.
 */
export const WorktreeNode = S.Struct({
  kind: S.Literal("worktree"),
  id: S.String,
  next: S.optional(S.String),
});

/**
 * How a land block puts the approved commit onto the trunk. `pull-request`
 * pushes it, opens a pull request on GitHub and merges that
 * (docs/issue-trackers.md, section 3); the other two merge in the checkout.
 */
export const LANDINGS = ["merge", "fast-forward", "pull-request"] as const;
export type Landing = (typeof LANDINGS)[number];

/**
 * Proves and applies the task's branch to the branch `onto` names. `how` is
 * `merge` (a merge commit) when absent. `onto`, when absent, is the branch the
 * checkout has out when the task's branch is cut; a pull-request landing names
 * it as the pull request's base.
 *
 * A land with no `exits` ends the route: the landing completes the task. A land
 * that declares its one exit, `landed` (`LANDED_EXIT`), goes on: the landing
 * records a land run that names it, the task stays claimed, and placement walks
 * on from its wire to the blocks after the land, such as a deployment, until a
 * done or a park ends the route.
 */
export const LandNode = S.Struct({
  kind: S.Literal("land"),
  id: S.String,
  how: S.optional(S.Literals(LANDINGS)),
  onto: S.optional(S.String),
  exits: S.optional(S.Array(Exit)),
});

/** The one exit a land declares when its route goes on past it. */
export const LANDED = "landed";
export const LANDED_EXIT: Exit = { id: LANDED, name: LANDED };

/**
 * Completes the task with nothing to land: the end of a route with no branch,
 * whose author committed onto the operator's branch, or the end of a route
 * that went on past its land.
 */
export const DoneNode = S.Struct({ kind: S.Literal("done"), id: S.String });

/** Parks the task for the operator. */
export const ParkNode = S.Struct({ kind: S.Literal("park"), id: S.String });

/**
 * An instance of a saved composite in a drawing. It names its definition
 * (`of`), wires each exit by id, and gives a value to each parameter (`set`).
 * `prefix` is stored on the instance so expanded block ids do not move when
 * the instance is renamed (`docs/composite-blocks.md`).
 *
 * Composites live only in drawings. Expansion replaces them before the engine
 * reads a pipeline, so `PipelineNode` never holds one.
 */
export const CompositeNode = S.Struct({
  kind: S.Literal("composite"),
  id: S.String,
  of: S.String,
  prefix: S.String,
  set: S.Record(S.String, ParamValue),
  exits: S.Array(S.Struct({ id: S.String, to: S.optional(S.String) })),
});
export type CompositeNode = typeof CompositeNode.Type;

/** Engine blocks only: what runs, validates, places and traces after expansion. */
export const PipelineNode = S.Union([
  SourceNode,
  RouterNode,
  GateNode,
  AgentNode,
  CommandNode,
  BranchNode,
  WorktreeNode,
  LandNode,
  DoneNode,
  ParkNode,
]);
export type PipelineNode = typeof PipelineNode.Type;
export type AgentNode = typeof AgentNode.Type;
export type GateNode = typeof GateNode.Type;
export type LandNode = typeof LandNode.Type;
export type DoneNode = typeof DoneNode.Type;

/**
 * A block in a drawing: an engine block, a composite instance, or a check
 * block this version refuses. The last decodes only so the drawing can say
 * what replaces it; expansion never returns it.
 */
export const DrawnNode = S.Union([PipelineNode, CompositeNode, LegacyCheckNode]);
export type DrawnNode = typeof DrawnNode.Type;
export type LegacyCheckNode = typeof LegacyCheckNode.Type;

/**
 * A composite definition: name, blocks, entries, exits and parameters. One
 * definition serves every instance, in every project. It lives in the
 * pipelines file under `composites` (`docs/composite-blocks.md`).
 */
export const CompositeParam = S.Struct({
  name: S.String,
  default: S.optional(ParamValue),
  sets: S.Array(S.Struct({ block: S.String, field: S.String })),
});
export type CompositeParam = typeof CompositeParam.Type;

/**
 * A way into an instance: a name, and the wire target inside the definition
 * that a wire to the entry reaches (a block id, or `<instance>/<entry id>` of
 * an instance inside).
 */
export const CompositeEntry = S.Struct({ id: S.String, name: S.String, block: S.String });
export type CompositeEntry = typeof CompositeEntry.Type;

export const CompositeDefinition = S.Struct({
  entries: S.Array(CompositeEntry),
  exits: S.Array(S.Struct({ id: S.String, name: S.String })),
  params: S.Array(CompositeParam),
  blocks: S.Array(DrawnNode),
});
export type CompositeDefinition = typeof CompositeDefinition.Type;

export const Composites = S.Record(S.String, CompositeDefinition);
export type Composites = typeof Composites.Type;

/** A block a task stops at: it runs something, or ends the task. The others decide at once. */
export type WorkNode = AgentNode | CommandNode | LandNode | DoneNode;

/**
 * Where the blocks before a work block put the task: `none` is the operator's
 * checkout on its own branch, `branch` the operator's checkout with the task's
 * branch out, `worktree` the task's branch in a directory of its own.
 */
export type Workspace = "none" | "branch" | "worktree";

/** The expanded engine graph: no composite instances. */
export const Pipeline = S.Struct({ nodes: S.Array(PipelineNode) });
export type Pipeline = typeof Pipeline.Type;

/** Where a block stands on the operator's drawing, in drawing coordinates. */
export const Position = S.Struct({ x: S.Finite, y: S.Finite });
export type Position = typeof Position.Type;

/** The side of a block its exits leave from; its inputs take whichever side faces the wire. */
export const Facing = S.Literals(["right", "down", "left", "up"]);
export type Facing = typeof Facing.Type;

/**
 * The pipeline as the operator drew it, with composite instances still in
 * place. The pipelines file, drafts and definition `blocks` hold drawings;
 * every reader expands to a `Pipeline` before the engine reads it.
 *
 * `positions` is where the operator put each block, by id. A block with no
 * entry is placed by the belt layout, so a file written before positions
 * existed, and a block an edit just added, still draw. Positions are drawing
 * state only: nothing that reads the graph looks at them.
 *
 * `facings` is the side the operator turned a block to face, by id. A block
 * with no entry faces the blocks its wires lead to (`pipeline-layout.ts`),
 * so most drawings store none; it is drawing state only, like a position.
 */
export const Drawing = S.Struct({
  nodes: S.Array(DrawnNode),
  positions: S.optional(S.Record(S.String, Position)),
  facings: S.optional(S.Record(S.String, Facing)),
});
export type Drawing = typeof Drawing.Type;

/** The positions a drawing stores, or none when it stores none. */
export const positionsOf = (drawing: Drawing): Readonly<Record<string, Position>> =>
  drawing.positions ?? {};

/** The facings a drawing stores, or none when it stores none. */
export const facingsOf = (drawing: Drawing): Readonly<Record<string, Facing>> =>
  drawing.facings ?? {};

/**
 * An exit a task's run named: the block that named it, the exit's id, its
 * name as the drawing stands now (absent when the drawing lacks it),
 * and the commit it was named on.
 */
export interface NamedExit {
  readonly node: string;
  readonly id: string;
  readonly name: string | undefined;
  readonly commit: string | undefined;
}

/**
 * What placement and filters know about a task.
 *
 * Filters read these, never label strings or runs, so a change in how a fact
 * is recorded changes `factsOf` alone.
 */
export interface Facts {
  readonly status: TaskStatus;
  /**
   * Set when the lap's author is outside the fleet (`foreman submit`): whether
   * the patch goes straight to landing or through review first.
   */
  readonly submission?: "land" | "review";
  readonly priority: number;
  readonly epic: string | undefined;
  /** 1 one file or rule, 2 one package, 3 crosses packages. */
  readonly size: number;
  /** The labels a person set on the task, such as `research`. */
  readonly labels: ReadonlySet<string>;
  /** The rungs that failed the task. */
  readonly failedBy: ReadonlySet<string>;
  /** Stopped attempts recorded against any rung. */
  readonly attempts: number;
  /** The task's tip: its branch tip, or the checkout's HEAD on a route with no branch. */
  readonly tip: string | undefined;
  /** The block of the task's open agent run, and whether its agent has named an exit. */
  readonly running: { readonly node: string; readonly named: boolean } | undefined;
  /** The exits the task named since it last left a source, oldest first. */
  readonly named: ReadonlyArray<NamedExit>;
  /** The name, as drawn now, of the last exit the task named, a return included. */
  readonly exit: string | undefined;
  /** The block that named that last exit. */
  readonly exitNode: string | undefined;
}

/** How far a task's run at the block it stands at has gone. */
export const RunState = S.Literals([
  /** Nothing runs yet. The gates on the way decide when it may start. */
  "waiting",
  /** The block's run is under way. */
  "running",
  /** The run's agent named its exit, and settle has not yet recorded it. */
  "ended",
]);
export type RunState = typeof RunState.Type;

/** One way out of a block, as `pipeline-belt` names it: `next`, a router's `else`, route `n`, or an agent's or command's `exit:<name>`. */
export const WirePort = S.Union([
  S.Literals(["next", "else"]),
  S.Int,
  S.TemplateLiteral(["exit:", S.String]),
]);

export const WireRef = S.Struct({ from: S.String, port: WirePort });
export type WireRef = typeof WireRef.Type;

/** Where a task stands in a pipeline. */
export const Placement = S.Union([
  /** No source takes the task, or its status puts it outside any flow. */
  S.Struct({ _tag: S.Literal("Outside") }),
  S.Struct({ _tag: S.Literal("Parked"), node: S.String }),
  /**
   * The task's route reaches a block with outputs wired to nothing (`loose`).
   * The block takes no task in, so the task takes no step until the operator
   * wires them (docs/pipeline-engine.md, "Loose ends").
   */
  S.Struct({ _tag: S.Literal("Idle"), node: S.String, loose: S.Array(S.String) }),
  /**
   * The task's last exit is one the drawing lacks, or was named at a block
   * the drawing lacks. Absence is an unknown, not evidence, so the task
   * waits for the operator rather than starting at its source again.
   */
  S.Struct({
    _tag: S.Literal("ExitGone"),
    node: S.String,
    exit: S.String,
    reason: S.String,
  }),
  S.Struct({
    _tag: S.Literal("At"),
    node: S.Union([AgentNode, CommandNode, LandNode, DoneNode]),
    state: RunState,
    /** The gates between the last block it passed and this one. */
    gates: S.Array(S.Struct({ id: S.String, step: S.Literals(STEPS) })),
    /** Work blocks after this one, on the route its facts take now. */
    ahead: S.Int,
    /**
     * The block a board draws the task on. A waiting task that has not
     * started (no exit placed it, no attempt, no failure) stands at the
     * source that took it; any other waiting task stands at the gate in
     * front of its block, else at the block. A running task stands at its
     * block.
     */
    stands: S.String,
    /**
     * The wire the task arrived at `stands` by: the last hop of its route,
     * as the drawing names a wire (`from` block and `port`). Null when no
     * wire leads there: a task that has not started stands at its source,
     * and a running task is not queued on a wire.
     */
    via: S.NullOr(WireRef),
  }),
]);
export type Placement = typeof Placement.Type;

/** The block a placement names: nothing for a task outside the pipeline. */
export const blockOf = (placement: Placement): string | undefined =>
  placement._tag === "Outside"
    ? undefined
    : placement._tag === "At"
      ? placement.node.id
      : placement.node;

/**
 * Where a task with these facts stands in `pipeline`.
 *
 * A task with an open agent run is at that run's block. Otherwise it is where
 * its last exit leads: the walk takes that exit's wire on the block as the
 * drawing stands now, and goes on through routers, gates and workspace blocks
 * to the next work block. A task with no exit, or an open one (back in the
 * queue), walks from the first source whose filter matches. A task whose last
 * exit names a block or an exit the drawing lacks is `ExitGone`.
 *
 * An exit holds for the commit it was named on. A check passes one commit, and
 * a land or a done takes the commit the exit before it was named on, so an
 * exit at a command block, or one whose walk reaches a land or a done, is void once
 * the tip has moved: the task is placed by the exit before it, which stands
 * it at the block that named the void one.
 *
 * A task with no run and no named exit (work launched by hand) is placed at
 * an author as running while `in_progress`. Its step otherwise comes from its
 * named exits, and an author reached that way is waiting.
 */
export const place = (pipeline: Pipeline, facts: Facts): Placement => {
  if (facts.status !== "open" && facts.status !== "in_progress") {
    return { _tag: "Outside" };
  }
  const nodes = indexOf(pipeline);
  const source = sourceOf(pipeline, facts);
  if (source === undefined) return { _tag: "Outside" };
  const bound = pipeline.nodes.length;

  const named = facts.status === "open" ? [] : facts.named;
  let reached = walk(nodes, source.id, facts, bound);
  // A named exit that still wires places the task. One wired to the queue
  // leaves the walk at the source; one the drawing lacks places it nowhere;
  // a loose one leaves it idle at the block that named it.
  let viaExit = false;
  let gone: NamedExit | undefined;
  for (let last = named.length - 1; last >= 0; last--) {
    const exit = named[last]!;
    const wire = wireOf(nodes, exit);
    if (wire._tag === "Gone") {
      gone = exit;
      break;
    }
    if (wire._tag === "Queue") break;
    if (wire._tag === "Loose") {
      reached = { node: undefined, gates: [], hops: [], idle: wire.node };
      viaExit = true;
      break;
    }
    const target = walk(nodes, wire.to, facts, bound, {
      from: exit.node,
      port: exitPort(nodes.get(exit.node), exit.id),
      to: wire.to,
    });
    // A land or a done takes the commit the exit was named on, so an exit
    // that names none, or names one the tip has moved past, binds nothing.
    const moved = exit.commit === undefined || exit.commit !== facts.tip;
    const binds =
      nodes.get(exit.node)?.kind === "command" ||
      target.node?.kind === "land" ||
      target.node?.kind === "done";
    if (moved && binds) continue;
    reached = target;
    viaExit = true;
    break;
  }

  const open = facts.status === "open" ? undefined : facts.running;
  const runningAt = open === undefined ? undefined : nodes.get(open.node);
  if (open !== undefined && runningAt?.kind === "agent") {
    return {
      _tag: "At",
      node: runningAt,
      // A named exit is the evidence the agent handed off; settle closes the
      // run once the pane is idle, and the next tick places where the exit leads.
      state: open.named ? "ended" : "running",
      gates: reached.node?.id === runningAt.id ? reached.gates : [],
      ahead: aheadOf(nodes, runningAt, facts, bound),
      stands: runningAt.id,
      via: null,
    };
  }
  if (gone !== undefined) {
    return {
      _tag: "ExitGone",
      node: gone.node,
      exit: gone.id,
      reason: nodes.has(gone.node)
        ? `${gone.node} no longer has the exit ${gone.id} the task's run named there`
        : `the pipeline no longer has the block ${gone.node}, where the task's run named ${gone.id}`,
    };
  }
  const { node, gates, idle } = reached;
  if (idle !== undefined) return { _tag: "Idle", node: idle.id, loose: looseEnds(idle) };
  if (node === undefined) return { _tag: "Outside" };
  if (
    node.kind === "park" ||
    (facts.status === "in_progress" &&
      facts.submission !== undefined &&
      node.kind === "agent" &&
      node.role === "author")
  ) {
    return { _tag: "Parked", node: node.id };
  }
  const state = stateByStatus(node, facts, viaExit);
  const stands =
    state !== "waiting"
      ? node.id
      : !viaExit && facts.attempts === 0 && facts.failedBy.size === 0
        ? source.id
        : (gates.at(-1)?.id ?? node.id);
  const arrived = reached.hops.find((hop) => hop.to === stands);
  return {
    _tag: "At",
    node,
    state,
    gates,
    ahead: aheadOf(nodes, node, facts, bound),
    stands,
    via: state === "waiting" && arrived ? { from: arrived.from, port: arrived.port } : null,
  };
};

/**
 * Where the task's route puts its agents, or nothing when no source takes it.
 *
 * Validation keeps every workspace block before the route's first agent, so
 * the answer holds for the whole route. The walk reads routers by the facts
 * and ignores the task's exits, so it needs no tip: the tip is read from the
 * workspace this answers.
 */
export const routeWorkspace = (pipeline: Pipeline, facts: Facts): Workspace | undefined =>
  workspaceWalk(pipeline, facts)?.workspace;

/**
 * The branch the task's route lands on, when its lands name one (`onto`).
 * Nothing for a route with no branch, for lands that name no branch (the
 * checkout's branch), and when no source takes the task. Validation gives
 * every land a branch block reaches the same `onto`, so the branch block on
 * the route decides it.
 */
export const routeTarget = (pipeline: Pipeline, facts: Facts): string | undefined => {
  const branch = workspaceWalk(pipeline, facts)?.branch;
  return branch === undefined ? undefined : targetOf(pipeline, branch);
};

/**
 * The branches a project's lands name, which must exist for it to take work,
 * and those a route in the operator's checkout lands on (a branch block an
 * agent follows with no worktree between), which the checkout must have out:
 * leaving the task's branch returns the checkout to the branch it lands on.
 */
export const targetsOf = (
  pipeline: Pipeline,
): { readonly named: ReadonlyArray<string>; readonly inCheckout: ReadonlyArray<string> } => {
  const inCheckout = skipping(
    pipeline,
    (node) => node.kind === "worktree",
    pipeline.nodes.filter((node) => node.kind === "branch"),
    pipeline.nodes.filter((node) => node.kind === "agent"),
  ).flatMap(([branch]) => {
    const onto = targetOf(pipeline, branch.id);
    return onto === undefined ? [] : [onto];
  });
  const named = pipeline.nodes.flatMap((node) =>
    node.kind === "land" && node.onto !== undefined ? [node.onto] : [],
  );
  return { named: [...new Set(named)], inCheckout: [...new Set(inCheckout)] };
};

/** The `onto` the lands after branch block `branch` name, or nothing when they name none. */
const targetOf = (pipeline: Pipeline, branch: string): string | undefined => {
  const wired = graphOf(pipeline);
  return pipeline.nodes.find(
    (node): node is LandNode =>
      node.kind === "land" && node.onto !== undefined && wired.reaches(branch, node.id),
  )?.onto;
};

/** The workspace the task's route gives it, and the branch block on that route, if any. */
const workspaceWalk = (
  pipeline: Pipeline,
  facts: Facts,
): { readonly workspace: Workspace; readonly branch: string | undefined } | undefined => {
  const nodes = indexOf(pipeline);
  let node: PipelineNode | undefined = sourceOf(pipeline, facts);
  if (node === undefined) return undefined;
  let workspace: Workspace = "none";
  let branch: string | undefined;
  for (let steps = 0; node !== undefined && steps <= pipeline.nodes.length; steps++) {
    switch (node.kind) {
      case "router":
        node = blockAt(nodes, routeOf(node, facts).to);
        continue;
      case "branch":
        branch = node.id;
        workspace = node.kind;
        node = blockAt(nodes, node.next);
        continue;
      case "worktree":
        workspace = node.kind;
        node = blockAt(nodes, node.next);
        continue;
      case "source":
      case "gate":
        node = blockAt(nodes, node.next);
        continue;
      default:
        return { workspace, branch };
    }
  }
  return { workspace, branch };
};

/**
 * The first agent block of `role` on the task's route from where it stands,
 * or nothing when its route has none.
 *
 * This is where an agent the operator starts by hand runs. The operator can
 * start it before the task reaches that block, so each work block before it
 * on the route counts as passed by its advance: its first exit that does not
 * return the task to the queue.
 */
export const nextAgent = (
  pipeline: Pipeline,
  facts: Facts,
  role: AgentNode["role"],
): AgentNode | undefined => {
  const placement = place(pipeline, { ...facts, running: undefined });
  if (placement._tag !== "At") return undefined;
  const nodes = indexOf(pipeline);
  let node: PipelineNode | undefined = placement.node;
  for (let steps = 0; steps <= pipeline.nodes.length; steps++) {
    if (node?.kind === "agent" && node.role === role) return node;
    const advance: WiredExit | undefined =
      node?.kind === "agent" || node?.kind === "command" ? advanceOf(node) : undefined;
    if (advance === undefined) return undefined;
    node = walk(nodes, advance.to, facts, pipeline.nodes.length).node;
  }
  return undefined;
};

/**
 * What an agent block may name: the rungs, each with whether it may author,
 * and the reviewers.
 */
export interface SeatOffers {
  readonly rungs: ReadonlyArray<{ readonly name: string; readonly author: boolean }>;
  readonly reviewers: ReadonlyArray<string>;
}

/** What the ladder and the reviewers offer an agent block to name. */
export const offersOf = (seats: Seats): SeatOffers => ({
  rungs: seats.ladder.map((rung) => ({ name: rung.name, author: mayAuthor(rung) })),
  reviewers: seats.reviewers.map((reviewer) => reviewer.name),
});

/**
 * The outside blocks whose report a later land can still undo
 * (`docs/command-blocks.md`, section 4, Withholding). A warning, not a
 * refusal: withholding is the operator's choice at draw time.
 */
const withholdingWarnings = (
  pipeline: Pipeline,
  kinds: CommandKinds,
  reaches: (from: string, to: string) => boolean,
): ReadonlyArray<string> =>
  pipeline.nodes.flatMap((node) =>
    node.kind === "command" && kinds[node.of]?.boundary === "outside"
      ? pipeline.nodes
          .filter((later): later is LandNode => later.kind === "land" && reaches(node.id, later.id))
          .map(
            (later) =>
              `${node.id}: the outside command ${node.of} runs before ${later.id}, which can still undo what it reports`,
          )
      : [],
  );

/**
 * The warnings a pipeline carries, apart from its problems. A pipeline that
 * only warns still runs, so a caller that refuses on `problemsOf` must read
 * these itself to surface them (`docs/command-blocks.md`, section 4).
 */
export const warningsOf = (pipeline: Pipeline, kinds: CommandKinds): ReadonlyArray<string> => {
  const wired = graphOf(pipeline);
  return withholdingWarnings(pipeline, kinds, (from, to) => wired.reaches(from, to));
};

/**
 * Why a pipeline cannot run, or nothing when it can. Warnings are not
 * problems: a pipeline that only warns runs, and `warningsOf` lists them.
 *
 * A pipeline that fails is not run at all: its project takes no step. It never
 * falls back to another pipeline, because running a flow the operator did
 * not draw is worse than stopping.
 */
export const problemsOf = (
  pipeline: Pipeline,
  offers: SeatOffers,
  kinds: CommandKinds,
): ReadonlyArray<string> => {
  const shape = shapeProblems(pipeline, offers, kinds);
  if (shape.length > 0) return shape;

  const wired = graphOf(pipeline);
  const sources = pipeline.nodes.filter((node) => node.kind === "source");
  const work = pipeline.nodes.filter(isWork);
  const problems: Array<string> = [...cycleProblems(pipeline)];

  // A land ends its route unless it declares `landed`, which goes on.
  const ends = pipeline.nodes.filter(
    (node) =>
      (node.kind === "land" && exitsOf(node).length === 0) ||
      node.kind === "done" ||
      node.kind === "park",
  );
  // A loose end is a way out the operator has yet to wire, so it counts as an
  // end here. A block no source reaches takes no task, which harms nothing.
  const outs = [...ends, ...pipeline.nodes.filter(isIdle)];
  for (const node of pipeline.nodes) {
    if (!outs.some((out) => out.id === node.id || wired.reaches(node.id, out.id))) {
      problems.push(`no route from ${node.id} reaches a land, a done, a park or a loose end`);
    }
  }

  const authors = work.filter(isRole("author"));
  const nodes = indexOf(pipeline);
  // A reviewer checks a claim against trunk, so the claim leads to a review. A
  // new author run starts a new lap, which leaves the claim behind, and a park
  // hands it to the operator unchecked, so neither may come between the claim
  // and its review. A land or a done before a review is the rule below.
  for (const author of authors) {
    const claim = author.kind === "agent" ? claimOf(author) : undefined;
    if (claim?.to === undefined || claim.to === QUEUE) continue;
    for (const reached of stopsBeforeReview(nodes, claim.to)) {
      problems.push(`${author.id}: the claim ${claim.name} reaches ${reached.id} before a review`);
    }
  }
  const landings = work.filter((node) => node.kind === "land" || node.kind === "done");
  // Nothing skips review: no land or done after a source or an author but a reviewer.
  for (const [from, end] of skipping(
    pipeline,
    isRole("review"),
    [...sources, ...authors],
    landings,
  )) {
    problems.push(`a route from ${from.id} reaches ${end.id} with no review after it`);
  }

  // A worktree checks out the task's branch, and a land merges it, so each
  // needs a branch made before it on every route.
  const isBranch = (node: PipelineNode) => node.kind === "branch";
  for (const [source, target] of skipping(
    pipeline,
    isBranch,
    sources,
    pipeline.nodes.filter((node) => node.kind === "worktree" || node.kind === "land"),
  )) {
    problems.push(`a route from ${source.id} reaches ${target.id} with no branch before it`);
  }
  // Every agent on a route works in one workspace, so a branch or a worktree
  // after an agent or a command would move the work away from the agent that
  // wrote it. A cycle therefore stays inside one workspace.
  for (const from of work.filter((node) => node.kind === "agent" || node.kind === "command")) {
    for (const block of pipeline.nodes.filter(
      (node) => node.kind === "branch" || node.kind === "worktree",
    )) {
      if (wired.reaches(from.id, block.id)) {
        problems.push(
          `a route from ${from.id} reaches ${block.id}: a route's workspace is set before its first agent`,
        );
      }
    }
  }
  // A branch is cut from the tip of the branch it lands on, so every land it
  // reaches names one target. An absent `onto` is one target: the branch the
  // checkout has out.
  for (const branch of pipeline.nodes.filter(isBranch)) {
    const reached = work.filter(
      (node): node is LandNode => node.kind === "land" && wired.reaches(branch.id, node.id),
    );
    if (new Set(reached.map((land) => land.onto)).size > 1) {
      problems.push(
        `a route from ${branch.id} reaches lands on different branches: ${reached
          .map((land) => `${land.id} onto ${land.onto ?? "the checkout's branch"}`)
          .join(", ")}`,
      );
    }
  }
  for (const land of work) {
    if (land.kind !== "land" || land.onto === undefined) continue;
    if (land.onto.trim() === "" || taskOf(land.onto) !== undefined) {
      problems.push(`${land.id} lands onto "${land.onto}", which is no branch a task lands on`);
    }
  }
  // Work on a branch reaches the trunk only through a land, so a branch whose
  // route reaches a done with no land before it leaves the work on a branch
  // nothing merges.
  for (const [branch, done] of skipping(
    pipeline,
    (node) => node.kind === "land",
    pipeline.nodes.filter(isBranch),
    work.filter((node) => node.kind === "done"),
  )) {
    problems.push(`a route from ${branch.id} ends at ${done.id}: work on this branch never lands`);
  }
  // After a land the work is on its target and the task's branch is gone, so
  // nothing after it writes the work again: no agent, no second land, no
  // workspace block, and no wire back to the queue, which would reopen a task
  // whose work has landed.
  const lands = work.filter((node) => node.kind === "land");
  for (const land of lands) {
    const later = pipeline.nodes.filter(
      (node) => node.id !== land.id && wired.reaches(land.id, node.id),
    );
    for (const after of later) {
      if (
        after.kind === "agent" ||
        after.kind === "land" ||
        after.kind === "branch" ||
        after.kind === "worktree"
      ) {
        problems.push(`a route from ${land.id} reaches ${after.id}: the work has already landed`);
      }
      if (outputsOf(after).some((output) => output.to === QUEUE)) {
        problems.push(
          `${after.id} returns to the queue after ${land.id}: a landed task cannot go back`,
        );
      }
    }
  }
  // A check runs on the task's branch, and an open task has passed nothing, so
  // a check no author stands before has no branch to run on.
  for (const [source, check] of skipping(
    pipeline,
    isRole("author"),
    sources,
    work.filter((node) => node.kind === "command" && node.of === "check"),
  )) {
    problems.push(`a route from ${source.id} reaches ${check.id} with no author before it`);
  }

  // Every step that spends is one the policy can stop: with the gates taken
  // out, and the walk halted at each work block, the first work block after a
  // source or another work block must be out of reach. Exits are wires, so
  // this holds on every lap of a cycle too.
  const ungated = graphOf(
    pipeline,
    (node) => node.kind !== "gate",
    (node) => !isWork(node),
  );
  // A done after a land completes a task whose work has landed, which spends
  // nothing, so like a command it needs no gate. It is after a land when no
  // source or agent reaches it but through one.
  const agents = work.filter((node) => node.kind === "agent");
  const afterLand = (node: PipelineNode) =>
    skipping(pipeline, (passed) => passed.kind === "land", [...sources, ...agents], [node])
      .length === 0;
  const gated = work.filter(
    (node) => node.kind !== "command" && !(node.kind === "done" && afterLand(node)),
  );
  for (const from of [...sources, ...work]) {
    for (const { to } of wiresOf(from)) {
      if (nodes.get(to)?.kind === "gate") continue;
      for (const target of gated) {
        if (ungated.reaches(to, target.id)) {
          problems.push(`a route from ${from.id} reaches ${target.id} through no gate`);
        }
      }
    }
  }

  for (const step of PULL_REQUEST_STEPS) {
    for (const [from, target] of routesWithoutGate(pipeline, step, pullRequestLands(pipeline))) {
      problems.push(`a route from ${from.id} reaches ${target.id} with no ${step} gate after it`);
    }
  }
  for (const gate of strandedPublishGates(pipeline)) {
    problems.push(`${gate.id} gates publish, but no route from it reaches a pull-request land`);
  }

  return [...new Set(problems)];
};

/**
 * A pull-request landing takes two steps the operator can stop: `publish`
 * pushes and opens the PR, `land` merges it. Each needs its own gate after the
 * last work block, because either step can be on while the other is not.
 */
export const PULL_REQUEST_STEPS = ["publish", "land"] as const;

/** The land blocks that land by pull request. */
export const pullRequestLands = (pipeline: Pipeline): ReadonlyArray<LandNode> =>
  pipeline.nodes.filter(
    (node): node is LandNode => node.kind === "land" && node.how === "pull-request",
  );

/**
 * Each route from a source, an agent or a command that reaches one of `targets`
 * with no gate of `step` after its last work block, as its first and last block.
 */
export const routesWithoutGate = (
  pipeline: Pipeline,
  step: Step,
  targets: ReadonlyArray<PipelineNode>,
): ReadonlyArray<readonly [PipelineNode, PipelineNode]> =>
  skipping(
    pipeline,
    (node) => node.kind === "gate" && node.step === step,
    pipeline.nodes.filter(
      (node) => node.kind === "source" || node.kind === "agent" || node.kind === "command",
    ),
    targets,
  );

/**
 * The publish gates from which no route reaches a pull-request land. Only a
 * pull-request land publishes, so such a gate holds a step that never comes.
 */
export const strandedPublishGates = (pipeline: Pipeline): ReadonlyArray<GateNode> => {
  const wired = graphOf(pipeline);
  const lands = pullRequestLands(pipeline);
  return pipeline.nodes.filter(
    (node): node is GateNode =>
      node.kind === "gate" &&
      node.step === "publish" &&
      !lands.some((land) => wired.reaches(node.id, land.id)),
  );
};

/**
 * The cycles that can loop forever. A lap of a cycle ends in time when it
 * passes an exit that charges a rung (`fails`), since a task that every rung
 * has failed parks, or a router with a route out of the cycle whose filter is a
 * count that grows on each lap. So with those exits and routers taken out, any
 * cycle left with a work block on it can loop forever, and one with none would
 * spin without a run.
 */
const cycleProblems = (pipeline: Pipeline): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const pathOf = (blocks: ReadonlyArray<PipelineNode>) => blocks.map((node) => node.id).join(", ");
  for (const blocks of loopsOf(graphOf(pipeline).graph)) {
    // The walk stops before an idle block, so a loop through one cannot spin.
    if (blocks.some(isIdle)) continue;
    if (!blocks.some(isWork)) {
      problems.push(`the wires loop through ${pathOf(blocks)} with no work block on the loop`);
      continue;
    }
    const ids = new Set(blocks.map((node) => node.id));
    const named = new Set(
      blocks.flatMap((node) =>
        node.kind === "agent" || node.kind === "command"
          ? node.exits.flatMap((exit) => [exit.name, `${node.id}/${exit.name}`])
          : [],
      ),
    );
    const counts = (node: PipelineNode) =>
      node.kind === "router" &&
      node.routes.some(
        (route) => route.to !== undefined && !ids.has(route.to) && growsEachLap(route.when, named),
      );
    const unbounded = graphOf(
      { nodes: blocks },
      (node) => !counts(node),
      () => true,
      (wire) => !wire.fails,
    );
    for (const loop of loopsOf(unbounded.graph)) {
      problems.push(
        loop.some(isWork)
          ? `the wires loop through ${pathOf(loop)}, and nothing ends the loop: no exit on it fails a rung, and no router leaves it on a count that grows`
          : `the wires loop through ${pathOf(loop)} with no work block on the loop`,
      );
    }
  }
  return problems;
};

/** The strongly connected components of a graph that hold a cycle, as their blocks. */
const loopsOf = (
  graph: Graph.DirectedGraph<PipelineNode, string>,
): ReadonlyArray<ReadonlyArray<PipelineNode>> =>
  Graph.stronglyConnectedComponents(graph).flatMap((component) => {
    const blocks = component.flatMap((at) => Option.toArray(Graph.getNode(graph, at)));
    const looped =
      blocks.length > 1 || blocks.some((node) => wiresOf(node).some((wire) => wire.to === node.id));
    return looped ? [blocks] : [];
  });

/**
 * Whether a filter holds a count that grows on each lap of a cycle, such as
 * `exits:returned>=3`. An `exits:` count grows only when a block on the cycle
 * declares that exit. `named` holds each exit name that a block on the cycle
 * declares, and `<block>/<name>` for each of them, so a count that names a
 * block grows only when that block is on the cycle.
 */
const growsEachLap = (filter: string, named: ReadonlySet<string>): boolean =>
  filter
    .trim()
    .split(/\s+/)
    .some((term) => {
      const count = new RegExp(`^(?:exits:(${EXIT_REF})|attempts)>=\\d+$`).exec(term);
      return count !== null && (count[1] === undefined || named.has(count[1]));
    });

/**
 * The routes from an origin to a target that pass no block `passes` names:
 * with those blocks taken out of the graph, each target still in reach of an
 * origin is one such route.
 */
const skipping = (
  pipeline: Pipeline,
  passes: (node: PipelineNode) => boolean,
  origins: ReadonlyArray<PipelineNode>,
  targets: ReadonlyArray<PipelineNode>,
): ReadonlyArray<readonly [PipelineNode, PipelineNode]> => {
  const without = graphOf(pipeline, (node) => !passes(node));
  return origins.flatMap((origin) =>
    targets
      .filter((target) => without.reaches(origin.id, target.id))
      .map((target) => [origin, target] as const),
  );
};

/**
 * The names an agent block's instructions may use as `{{ name }}`. Foreman
 * writes everything else an agent needs into the sections it generates, so
 * the operator's text stays the same whatever the drawing or the workspace.
 */
export const PLACEHOLDERS = ["task", "branch", "base", "worktree"] as const;

/** Whether `name` can be a var: it must stay readable as a `{{ name }}` placeholder. */
export const isVarName = (name: string): boolean => /^[A-Za-z][A-Za-z0-9_-]*$/.test(name);

/** The placeholders an agent block's instructions may use: the built-in ones, then its vars. */
export const placeholdersOf = (node: AgentNode): ReadonlyArray<string> => [
  ...PLACEHOLDERS,
  ...Object.keys(node.vars ?? {}),
];

/** The instructions file an agent block reads: its own, or its role's. */
export const instructionsOf = (node: AgentNode): string => node.instructions ?? node.role;

/** Whether `name` can name an instructions file `<name>.md`: a-z, 0-9 and -, so it stays in its directory. */
export const isInstructionsName = (name: string): boolean => /^[a-z0-9-]+$/.test(name);

/** Every `{{ name }}` in a text, in order. */
export const placeholdersIn = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/\{\{\s*(.*?)\s*\}\}/g)].map((match) => match[1] ?? "");

/** The instructions names a pipeline's agent blocks read. */
export const instructionNames = (pipeline: Pipeline): ReadonlyArray<string> =>
  pipeline.nodes.flatMap((node) => (node.kind === "agent" ? [instructionsOf(node)] : []));

/**
 * The problems in a pipeline's instructions, given the text each name reads
 * (absent when no file has that name). A missing file or a placeholder
 * outside `PLACEHOLDERS` would fail every dispatch of the block, so the
 * pipeline does not run.
 */
export const instructionProblems = (
  pipeline: Pipeline,
  texts: ReadonlyMap<string, string>,
): ReadonlyArray<string> =>
  pipeline.nodes.flatMap((node) => {
    if (node.kind !== "agent") return [];
    const name = instructionsOf(node);
    if (!isInstructionsName(name)) {
      return [`${node.id}: instructions ${name} is no file name: use a-z, 0-9 and -`];
    }
    const text = texts.get(name);
    if (text === undefined)
      return [`${node.id}: no readable instructions file is named ${name}.md`];
    const allowed = placeholdersOf(node);
    return placeholdersIn(text)
      .filter((placeholder) => !allowed.includes(placeholder))
      .map(
        (placeholder) =>
          `${node.id}: ${name}.md uses {{ ${placeholder} }}, which is no placeholder: use ${allowed.join(", ")}`,
      );
  });

const isRole =
  (role: AgentNode["role"]) =>
  (node: PipelineNode): boolean =>
    node.kind === "agent" && node.role === role;

/**
 * The exits each kind of block has when the drawing names none, each with its
 * name as its id: an author's `done` and `already-done` advance, and
 * `already-done` is the claim; a reviewer's `approved` advances and `returned`
 * sends the task back to the queue charged to its author.
 */
export const defaultExits = (
  node: { readonly kind: "agent"; readonly role: AgentNode["role"] },
  next: string | undefined,
): ReadonlyArray<Exit> =>
  node.role === "author"
    ? [
        { id: "done", name: "done", to: next },
        { id: "already-done", name: "already-done", to: next, empty: "claim" },
      ]
    : [
        { id: "approved", name: "approved", to: next },
        { id: "returned", name: "returned", to: QUEUE, fails: "author" },
      ];

/**
 * The pipeline of a project that has drawn none: no block, so it takes no task.
 * The operator builds each project's pipeline from blocks.
 */
export const EMPTY_PIPELINE: Pipeline = { nodes: [] };

/**
 * The pipeline as a Mermaid flowchart, one arrow per wire. A return to the
 * queue draws none. Mermaid node ids are graph indices, not block ids, so a
 * composite prefix's `.` never reaches a Mermaid id.
 */
export const toMermaid = (pipeline: Pipeline): string =>
  Graph.toMermaid(graphOf(pipeline).graph, {
    direction: "LR",
    nodeLabel: describe,
    edgeLabel: (label) => label,
    nodeShape: (node) => SHAPES[node.kind],
  });

/**
 * Whether `facts` match every term of `filter`. An empty filter matches all.
 *
 * Terms: `label:<name>`, `epic:<id>`, `failed` (any rung failed it),
 * `failed:<rung>`, `exit:<name>` (the task's last exit), and `size`,
 * `priority`, `attempts` or `exits:<name>` (the times the task named that exit
 * since it last left a source) compared with `<=`, `>=` or `=` to a whole
 * number. A leading `-` negates a term. A filter that does not parse matches
 * nothing; validation is where it is reported.
 */
export const matches = (facts: Facts, filter: string): boolean => {
  const parsed = parseFilter(filter);
  return (
    parsed._tag === "Parsed" && parsed.terms.every((term) => term.test(facts) !== term.negated)
  );
};

export const parseFilter = (
  filter: string,
):
  | { readonly _tag: "Parsed"; readonly terms: ReadonlyArray<Term> }
  | { readonly _tag: "Invalid"; readonly reason: string } => {
  const terms: Array<Term> = [];
  for (const word of filter.trim().split(/\s+/).filter(Boolean)) {
    const negated = word.startsWith("-");
    const test = termTest(negated ? word.slice(1) : word);
    if (test === undefined) {
      return { _tag: "Invalid", reason: `the filter term ${word} means nothing` };
    }
    terms.push({ negated, test });
  }
  return { _tag: "Parsed", terms };
};

/** One term of a filter, already parsed. */
type Term = { readonly negated: boolean; readonly test: (facts: Facts) => boolean };

const termTest = (term: string): Term["test"] | undefined => {
  if (term === "failed") return (facts) => facts.failedBy.size > 0;
  const compared = new RegExp(`^(size|priority|attempts|exits:${EXIT_REF})(<=|>=|=)(\\d+)$`).exec(
    term,
  );
  if (compared !== null) {
    const [, field, op, raw] = compared;
    const bound = Number(raw);
    const read = (facts: Facts): number =>
      field === "size"
        ? facts.size
        : field === "priority"
          ? facts.priority
          : field === "attempts"
            ? facts.attempts
            : facts.named.filter(isExitRef((field ?? "").slice("exits:".length))).length;
    return (facts) => {
      const n = read(facts);
      return op === "<=" ? n <= bound : op === ">=" ? n >= bound : n === bound;
    };
  }
  const [kind, ...rest] = term.split(":");
  const value = rest.join(":");
  if (value === "") return undefined;
  switch (kind) {
    case "label":
      return (facts) => facts.labels.has(value);
    case "epic":
      return (facts) => facts.epic === value;
    case "failed":
      return (facts) => facts.failedBy.has(value);
    case "exit": {
      const ref = parseExitRef(value);
      if (ref === undefined) return undefined;
      return (facts) =>
        facts.exit === ref.name && (ref.block === undefined || facts.exitNode === ref.block);
    }
  }
  return undefined;
};

/**
 * An exit named in a filter: `<name>` for any block, or `<block>/<name>` for
 * the exits named at one block. A block id holds no `/`, so the split is
 * unambiguous.
 */
const EXIT_REF = "(?:[^\\s/]+/)?[a-z-]+";

interface ExitRef {
  readonly block: string | undefined;
  readonly name: string;
}

const parseExitRef = (text: string): ExitRef | undefined => {
  const [head, port] = splitTarget(text);
  if (port === undefined)
    return /^[a-z-]+$/.test(head) ? { block: undefined, name: head } : undefined;
  return /^\S+$/.test(head) && /^[a-z-]+$/.test(port) ? { block: head, name: port } : undefined;
};

/** Whether a named exit is the one `text` (an exit reference) refers to. */
const isExitRef = (text: string) => {
  const ref = parseExitRef(text);
  return (exit: NamedExit): boolean =>
    ref !== undefined &&
    exit.name === ref.name &&
    (ref.block === undefined || exit.node === ref.block);
};

/** The checks that need no walk: names, wires, exits, filters, models and kinds. */
const shapeProblems = (
  pipeline: Pipeline,
  offers: SeatOffers,
  kinds: CommandKinds,
): Array<string> => {
  const problems: Array<string> = [];
  const ids = new Set<string>();
  for (const node of pipeline.nodes) {
    if (ids.has(node.id)) problems.push(`two blocks are named ${node.id}`);
    ids.add(node.id);
    if (node.id.includes("/")) problems.push(`${node.id}: a block id holds no "/"`);
  }
  const declared = new Set(
    pipeline.nodes.flatMap((node) => exitsOf(node).map((exit) => exit.name)),
  );
  const byId = indexOf(pipeline);
  for (const node of pipeline.nodes) {
    for (const { to } of wiresOf(node)) {
      if (!ids.has(to)) problems.push(`${node.id} is wired to ${to}, which is no block`);
    }
    for (const filter of filtersOf(node)) {
      const parsed = parseFilter(filter);
      if (parsed._tag === "Invalid") problems.push(`${node.id}: ${parsed.reason}`);
      for (const { block, name } of exitsNamedBy(filter)) {
        if (block === undefined) {
          if (!declared.has(name)) {
            problems.push(
              `${node.id}: the filter counts the exit ${name}, and no block declares it`,
            );
          }
          continue;
        }
        const target = byId.get(block);
        if (target === undefined) {
          problems.push(
            `${node.id}: the filter counts the exit ${name} at ${block}, which is no block`,
          );
        } else if (!exitsOf(target).some((exit) => exit.name === name)) {
          problems.push(
            `${node.id}: the filter counts the exit ${name} at ${block}, which declares no such exit`,
          );
        }
      }
    }
    if (node.kind === "agent" || node.kind === "command") problems.push(...exitProblems(node));
    if (node.kind === "agent") {
      for (const exit of node.exits) {
        if (
          exit.blocked !== undefined &&
          exit.to !== undefined &&
          byId.get(exit.to)?.kind !== "park"
        ) {
          problems.push(`${node.id}: the wall ${exit.name} leads to ${exit.to}, which is no park`);
        }
      }
    }
    if (node.kind === "agent") problems.push(...modelProblems(node, offers), ...varProblems(node));
    if (node.kind === "command") problems.push(...commandProblems(node, kinds));
    if (node.kind === "land") problems.push(...landExitProblems(node));
  }
  return problems;
};

/**
 * Why a land's exits are not the one a land may declare: `landed`, with no
 * charge and no claim. The landing names it, so no other name could be named.
 */
const landExitProblems = (node: LandNode): ReadonlyArray<string> => {
  const exits = node.exits ?? [];
  const [only] = exits;
  return exits.length === 0 ||
    (exits.length === 1 &&
      only?.id === LANDED &&
      only.name === LANDED &&
      only.fails === undefined &&
      only.empty === undefined)
    ? []
    : [`${node.id}: a land declares no exit, or only ${LANDED}, with no charge or claim`];
};

/**
 * Why a command block cannot run its command: the command is not in the file,
 * it does not declare everything the block wires, the block leaves a required
 * parameter unset, or an outside command does not say whether a retry is safe
 * (`docs/command-blocks.md`, section 3).
 */
const commandProblems = (node: CommandNode, kinds: CommandKinds): ReadonlyArray<string> => {
  const commandKind = kinds[node.of];
  if (commandKind === undefined)
    return [`${node.id}: the command ${node.of} is not in the commands file`];
  const problems: Array<string> = [];
  const declared = new Map(commandKind.exits.map((exit) => [exit.id, exit.name]));
  for (const exit of node.exits) {
    const name = declared.get(exit.id);
    if (name === undefined) {
      problems.push(`${node.id}: the exit ${exit.id} is not declared by the command ${node.of}`);
    } else if (name !== exit.name) {
      problems.push(
        `${node.id}: the exit ${exit.id} is named ${exit.name}, and the command names it ${name}`,
      );
    }
  }
  // The runner names an exit the block holds; a declared exit the block left
  // out gives it nowhere to go. An unwired exit stays on the block as a loose
  // end, so presence is what matters, not the wire.
  for (const declaredExit of commandKind.exits) {
    if (!node.exits.some((exit) => exit.id === declaredExit.id)) {
      problems.push(
        `${node.id}: the command ${node.of} declares the exit ${declaredExit.name}, and the block does not hold it`,
      );
    }
  }
  for (const param of commandKind.params) {
    if (node.set[param.name] === undefined) {
      if (node.of === "check" && param.name === "command") {
        problems.push(`${node.id}: a check runs a command, and it names none`);
      } else {
        problems.push(`${node.id}: the command ${node.of} needs the parameter ${param.name}`);
      }
    }
  }
  const command = node.set["command"];
  if (commandKind.command === undefined) {
    if (!commandKind.params.some((param) => param.name === "command") && command === undefined) {
      problems.push(`${node.id}: the command ${node.of} runs a command, and it names none`);
    }
  }
  if (typeof command === "string" && command.trim() === "" && node.of === "check") {
    problems.push(`${node.id}: a check runs a command, and it names none`);
  }
  if (commandKind.boundary === "outside" && commandKind.idempotent === undefined) {
    problems.push(
      `${node.id}: the outside command ${node.of} does not say whether a retry is safe (idempotent)`,
    );
  }
  return problems;
};

const varProblems = (node: AgentNode): ReadonlyArray<string> =>
  Object.keys(node.vars ?? {}).flatMap((name) => {
    if (!isVarName(name)) {
      return [
        `${node.id}: var ${name} is no name: use letters, digits, - and _, starting with a letter`,
      ];
    }
    return (PLACEHOLDERS as ReadonlyArray<string>).includes(name)
      ? [`${node.id}: var ${name} is a built-in placeholder: name it otherwise`]
      : [];
  });

const exitProblems = (node: AgentNode | CommandNode): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const names = node.exits.map((exit) => exit.name);
  const ids = node.exits.map((exit) => exit.id);
  const unseated = unseatedBy(node);
  const endings: ReadonlyArray<string> = PROCESS_ENDINGS;
  if (node.kind === "agent" && names.length === 0) {
    problems.push(`${node.id}: an agent names an exit to end its run, and it declares none`);
  }
  for (const [at, exit] of node.exits.entries()) {
    if (names.indexOf(exit.name) !== at) {
      problems.push(`${node.id}: two exits are named ${exit.name}`);
    }
    if (ids.indexOf(exit.id) !== at) {
      problems.push(`${node.id}: two exits have the id ${exit.id}`);
    }
    if (!EXIT_NAME.test(exit.name)) {
      problems.push(`${node.id}: the exit ${exit.name} is not lower-case words and hyphens`);
    }
    // A run stores the id as its ending, which the store reads as an exit only
    // in this form.
    if (!EXIT_NAME.test(exit.id)) {
      problems.push(
        `${node.id}: the exit ${exit.name} has the id "${exit.id}", not lower-case letters and hyphens`,
      );
    }
    // A run stores the exit's id where it would store how it stopped, so an
    // id that reads as a stop would be read as one.
    for (const word of new Set([exit.name, exit.id])) {
      if (endings.includes(word)) {
        problems.push(`${node.id}: ${word} is how a run stops with no exit, not an exit`);
      }
    }
    if (unseated !== undefined && exit.fails === "self") {
      problems.push(`${node.id}: ${unseated}, so ${exit.name} has none to fail`);
    }
    if (exit.empty === "claim" && (node.kind !== "agent" || node.role !== "author")) {
      problems.push(`${node.id}: only an author claims trunk already does the task`);
    }
    if (exit.empty === "claim" && exit.to === QUEUE) {
      problems.push(
        `${node.id}: the claim ${exit.name} returns the task to the queue, and a claim leads to a review`,
      );
    }
    if (exit.blocked !== undefined && (node.kind !== "agent" || exit.fails || exit.empty)) {
      problems.push(
        `${node.id}: the wall ${exit.name} is an agent's exit and charges no rung, and it is no claim`,
      );
    }
  }
  const claims = node.exits.filter((exit) => exit.empty === "claim");
  if (claims.length > 1) {
    problems.push(
      `${node.id}: an author has at most one claim, and ${claims.map((exit) => exit.name).join(", ")} are claims`,
    );
  }
  return problems;
};

/**
 * The author blocks and parks a task reaches from block `from` before any
 * review, on every route the routers can take while nothing fails: through a
 * command by each exit that does not return to the queue and does not charge a
 * rung. A route ends at a review, a land or a done, and at the first author or
 * park it meets.
 */
const stopsBeforeReview = (
  nodes: ReadonlyMap<string, PipelineNode>,
  from: string,
): ReadonlyArray<PipelineNode> => {
  const seen = new Set<string>();
  const found: Array<PipelineNode> = [];
  const visit = (id: string) => {
    const node = nodes.get(id);
    if (node === undefined || seen.has(id) || isRole("review")(node)) return;
    seen.add(id);
    if (isRole("author")(node) || node.kind === "park") {
      found.push(node);
      return;
    }
    // A command's failing exits send the task back, not on to the review, so
    // they are not part of the claim's route.
    for (const wire of wiresOf(node)) {
      if (node.kind !== "command" || !wire.fails) visit(wire.to);
    }
  };
  visit(from);
  return found;
};

/** Why a block has no rung for `fails: self` to charge; nothing for an author block. */
const unseatedBy = (node: AgentNode | CommandNode): string | undefined =>
  node.kind === "command"
    ? "a command runs on no rung"
    : node.role === "review"
      ? "a reviewer is no rung"
      : undefined;

const modelProblems = (node: AgentNode, offers: SeatOffers): ReadonlyArray<string> => {
  if (node.role === "review") {
    if (node.model === "ladder") {
      return [`${node.id}: a reviewer reads from the reviewers, not from the ladder`];
    }
    return node.model === "reviewers" || offers.reviewers.includes(node.model)
      ? []
      : [`${node.id}: ${node.model} is no reviewer`];
  }
  if (node.model === "ladder") return [];
  if (node.model === "reviewers") {
    return [`${node.id}: an author writes from the ladder, not from the reviewers`];
  }
  const offer = offers.rungs.find((rung) => rung.name === node.model);
  if (offer === undefined) return [`${node.id}: ${node.model} is no rung on the ladder`];
  return offer.author ? [] : [`${node.id}: ${node.model} may not author`];
};

/**
 * The pipeline as a directed graph of the blocks `keep` accepts, with the
 * wires out of each block `follow` accepts that `take` accepts. A return to the
 * queue is no wire.
 */
const graphOf = (
  pipeline: Pipeline,
  keep: (node: PipelineNode) => boolean = () => true,
  follow: (node: PipelineNode) => boolean = () => true,
  take: (wire: { readonly fails?: boolean }) => boolean = () => true,
) => {
  const index = new Map<string, Graph.NodeIndex>();
  const graph = Graph.directed<PipelineNode, string>((mutable) => {
    for (const node of pipeline.nodes) {
      if (keep(node)) index.set(node.id, Graph.addNode(mutable, node));
    }
    for (const node of pipeline.nodes) {
      const from = index.get(node.id);
      if (from === undefined || !follow(node)) continue;
      for (const wire of wiresOf(node)) {
        const to = index.get(wire.to);
        if (to !== undefined && take(wire)) Graph.addEdge(mutable, from, to, wire.label);
      }
    }
  });
  return {
    graph,
    reaches: (from: string, to: string): boolean => {
      const a = index.get(from);
      const b = index.get(to);
      return a !== undefined && b !== undefined && Graph.hasPath(graph, a, b);
    },
  };
};

/**
 * A block's outputs, each with its target, or none when it is a loose end.
 * `port` names the output as the reading names a loose end: `next`, `else`,
 * `route <filter>` or `exit <name>`.
 */
const outputsOf = (
  node: PipelineNode,
): ReadonlyArray<{
  readonly port: string;
  readonly label: string;
  readonly to: string | undefined;
  readonly fails?: boolean;
}> => {
  switch (node.kind) {
    case "source":
    case "gate":
    case "branch":
    case "worktree":
      return [{ port: "next", label: "", to: node.next }];
    case "agent":
    case "command":
    case "land":
      return exitsOf(node).map((exit) => ({
        port: `exit ${exit.name}`,
        label: exit.name,
        to: exit.to,
        fails: exit.fails !== undefined,
      }));
    case "router":
      return [
        ...node.routes.map((route) => ({
          port: `route ${route.when}`,
          label: route.when,
          to: route.to,
        })),
        { port: "else", label: "else", to: node.else },
      ];
    case "done":
    case "park":
      return [];
  }
};

/** The wires out of a block: loose ends and returns to the queue left out. */
const wiresOf = (
  node: PipelineNode,
): ReadonlyArray<{ readonly to: string; readonly label: string; readonly fails?: boolean }> =>
  outputsOf(node).flatMap(({ to, label, fails }) =>
    to === undefined || to === QUEUE
      ? []
      : [{ to, label, ...(fails === undefined ? {} : { fails }) }],
  );

/**
 * The outputs of `node` wired to nothing. A block with any is idle: it takes
 * no task in (docs/pipeline-engine.md, "Loose ends").
 */
export const looseEnds = (node: PipelineNode): ReadonlyArray<string> =>
  outputsOf(node).flatMap(({ port, to }) => (to === undefined ? [port] : []));

const isIdle = (node: PipelineNode): boolean => looseEnds(node).length > 0;

/** The block an output leads to: nothing for a loose end, or a target no block has. */
const blockAt = (
  nodes: ReadonlyMap<string, PipelineNode>,
  to: string | undefined,
): PipelineNode | undefined => (to === undefined ? undefined : nodes.get(to));

/**
 * The exits a filter's `exit:` and `exits:` terms name, but for the endings of a
 * run that named none. A renamed or removed exit leaves such a term matching
 * nothing.
 */
const exitsNamedBy = (filter: string): ReadonlyArray<ExitRef> =>
  filter
    .trim()
    .split(/\s+/)
    .flatMap((word) => {
      const ref = parseExitRef(new RegExp(`^-?exits?:(${EXIT_REF})`).exec(word)?.[1] ?? "");
      return ref === undefined ||
        (ref.block === undefined && (PROCESS_ENDINGS as ReadonlyArray<string>).includes(ref.name))
        ? []
        : [ref];
    });

/**
 * `filter` with `f` applied to the block of each term that names one
 * (`exit:<block>/<name>`, `exits:<block>/<name>`).
 */
export const mapFilterBlocks = (filter: string, f: (block: string) => string): string =>
  filter.replace(/(^|\s)(-?exits?:)(\S+)/g, (word, lead: string, head: string, term: string) => {
    const [block, port] = splitTarget(term);
    return block !== "" && port !== undefined && /^[a-z-]+(?:$|[<>=])/.test(port)
      ? `${lead}${head}${f(block)}/${port}`
      : word;
  });

const filtersOf = (node: PipelineNode): ReadonlyArray<string> =>
  node.kind === "source"
    ? [node.filter]
    : node.kind === "router"
      ? node.routes.map((route) => route.when)
      : [];

const isWork = (node: PipelineNode): node is WorkNode =>
  node.kind === "agent" || node.kind === "command" || node.kind === "land" || node.kind === "done";

const indexOf = (pipeline: Pipeline): ReadonlyMap<string, PipelineNode> =>
  new Map(pipeline.nodes.map((node) => [node.id, node]));

const sourceOf = (pipeline: Pipeline, facts: Facts) =>
  pipeline.nodes.find(
    (node): node is typeof SourceNode.Type => node.kind === "source" && matches(facts, node.filter),
  );

/** The way out a router takes for `facts`: the first route whose rule matches, else `else`. */
const routeOf = (
  router: typeof RouterNode.Type,
  facts: Facts,
): { readonly port: number | "else"; readonly to: string | undefined } => {
  for (const [at, route] of router.routes.entries())
    if (matches(facts, route.when)) return { port: at, to: route.to };
  return { port: "else", to: router.else };
};

/**
 * The exit with id `exit` at block `node`, as the drawing stands now: nothing
 * when the block or the exit is absent.
 */
export const exitAt = (
  pipeline: Pipeline,
  node: string | undefined,
  exit: string | undefined,
): Exit | undefined => {
  const block = pipeline.nodes.find((candidate) => candidate.id === node);
  return block === undefined
    ? undefined
    : exitsOf(block).find((candidate) => candidate.id === exit);
};

/**
 * The exits a block declares by name: an agent's, a command's, a deleted
 * check's in a drawing, and a land's when its route goes on past it. A
 * composite instance's exits are wires by id, and other blocks have none.
 */
export const exitsOf = (node: DrawnNode): ReadonlyArray<Exit> =>
  node.kind === "agent" || node.kind === "command" || node.kind === "check"
    ? node.exits
    : node.kind === "land"
      ? (node.exits ?? [])
      : [];

/**
 * Whether `exit` hands the branch on to be read or landed: some route from
 * it reaches a review or a land before any author or park. A return to the
 * queue, or an exit wired to nothing, hands nothing on. An author may not name such an exit while its
 * branch conflicts with its target (`docs/design/review-gate.md`).
 */
export const handsOn = (pipeline: Pipeline, exit: Exit): boolean =>
  routeReaches(
    pipeline,
    exit,
    (node) => isRole("review")(node) || node.kind === "land",
    (node) => isRole("author")(node) || node.kind === "park",
  );

/**
 * Whether `exit` gives the work back to an author: it charges the author, it
 * returns the task to the queue, or some route from it reaches an author
 * block before any other work block. A patch submitted from outside the fleet
 * has no fleet author to go back to, so such an exit parks it for the
 * operator (`docs/design/landing.md`, "Submit").
 */
export const returnsToAuthor = (pipeline: Pipeline | undefined, exit: Exit): boolean =>
  exit.fails === "author" ||
  exit.to === QUEUE ||
  (pipeline !== undefined &&
    routeReaches(
      pipeline,
      exit,
      isRole("author"),
      (node) => node.kind === "land" || exitsOf(node).length > 0,
    ));

/** Whether some route from `exit` reaches a `found` block without passing a `blocked` one. */
const routeReaches = (
  pipeline: Pipeline,
  exit: Exit,
  found: (node: PipelineNode) => boolean,
  blocked: (node: PipelineNode) => boolean,
): boolean => {
  const nodes = new Map(pipeline.nodes.map((node) => [node.id, node] as const));
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    const node = nodes.get(id);
    if (node === undefined || seen.has(id)) return false;
    seen.add(id);
    if (found(node)) return true;
    if (blocked(node)) return false;
    return wiresOf(node).some((wire) => visit(wire.to));
  };
  return exit.to !== undefined && exit.to !== QUEUE && visit(exit.to);
};

/** An author block's claim exit (`empty: claim`), if it declares one. */
export const claimOf = (node: AgentNode): Exit | undefined =>
  node.role === "author" ? node.exits.find((exit) => exit.empty === "claim") : undefined;

/**
 * What a named exit leads to as the drawing stands now: its wire, a return to
 * the queue, or nothing at all, when its block or the exit itself is absent.
 */
const wireOf = (
  nodes: ReadonlyMap<string, PipelineNode>,
  named: NamedExit,
):
  | { readonly _tag: "Wire"; readonly to: string }
  | { readonly _tag: "Queue" }
  | { readonly _tag: "Loose"; readonly node: PipelineNode }
  | { readonly _tag: "Gone" } => {
  const node = nodes.get(named.node);
  const exit =
    node === undefined ? undefined : exitsOf(node).find((candidate) => candidate.id === named.id);
  if (node === undefined || exit === undefined) return { _tag: "Gone" };
  if (exit.to === undefined) return { _tag: "Loose", node };
  return exit.to === QUEUE ? { _tag: "Queue" } : { _tag: "Wire", to: exit.to };
};

/**
 * The exit that moves a task on from a work block: its first that is wired
 * and does not return it.
 */
type WiredExit = Exit & { readonly to: string };

const advanceOf = (node: WorkNode): WiredExit | undefined =>
  exitsOf(node).find((exit): exit is WiredExit => exit.to !== undefined && exit.to !== QUEUE);

/** The ordinary forward exit for a submitted patch. */
const submissionAdvance = (node: WorkNode): WiredExit | undefined =>
  exitsOf(node).find(
    (exit): exit is WiredExit =>
      exit.to !== undefined &&
      exit.to !== QUEUE &&
      exit.fails === undefined &&
      exit.empty === undefined,
  );

/** Find an author handoff that takes a submitted patch to the requested steps. */
export const submissionRoute = (pipeline: Pipeline, facts: Facts, mode: "land" | "review") => {
  const initial = place(pipeline, { ...facts, status: "open", running: undefined });
  if (initial._tag !== "At" || initial.node.kind !== "agent" || initial.node.role !== "author") {
    return undefined;
  }
  const author = initial.node;
  const exit = submissionAdvance(author);
  if (exit === undefined) return undefined;
  const named: NamedExit = { node: author.id, id: exit.id, name: exit.name, commit: facts.tip };
  const submitted = {
    ...facts,
    status: "in_progress" as const,
    submission: mode,
    named: [named],
    exit: exit.name,
    exitNode: author.id,
  };
  const nodes = indexOf(pipeline);
  let node = walk(nodes, exit.to, submitted, nodes.size).node;
  let reviewed = false;
  for (let steps = 0; node !== undefined && steps <= nodes.size; steps++) {
    if (node.kind === "land") {
      return (mode === "review") === reviewed ? { author, exit, land: node } : undefined;
    }
    if (node.kind === "agent" && node.role === "review") reviewed = true;
    else if (node.kind !== "command") return undefined;
    const advance = submissionAdvance(node);
    if (advance === undefined) return undefined;
    node = walk(nodes, advance.to, submitted, nodes.size).node;
  }
  return undefined;
};

/**
 * From block `from`, through routers, gates and workspace blocks, to the next
 * work block or park, with the gates on the way. The walk stops before an
 * idle block, and answers it as `idle`. The walk is bounded by the graph's
 * size, because placement may be asked about a pipeline that was never
 * validated.
 */
const walk = (
  nodes: ReadonlyMap<string, PipelineNode>,
  from: string,
  facts: Facts,
  bound: number,
  entered?: Hop,
): Walked => {
  const bypassReview = facts.status === "in_progress" && facts.submission === "land";
  const gates: Array<{ id: string; step: Step }> = [];
  const hops: Array<Hop> = entered === undefined ? [] : [entered];
  let node = nodes.get(from);
  const go = (leaving: PipelineNode, port: WireRef["port"], to: string | undefined) => {
    if (to !== undefined) hops.push({ from: leaving.id, port, to });
    node = blockAt(nodes, to);
  };
  for (let steps = 0; node !== undefined && steps <= bound; steps++) {
    if (isIdle(node) && !(bypassReview && node.kind === "agent" && node.role === "review")) {
      return { node: undefined, gates, hops, idle: node };
    }
    switch (node.kind) {
      case "gate":
        if (!bypassReview || node.step !== "review") gates.push({ id: node.id, step: node.step });
        go(node, "next", node.next);
        continue;
      case "router": {
        const route = routeOf(node, facts);
        go(node, route.port, route.to);
        continue;
      }
      case "source":
      case "branch":
      case "worktree":
        go(node, "next", node.next);
        continue;
      case "agent":
        if (node.role === "review" && bypassReview) {
          const exit = submissionAdvance(node);
          go(node, exitPort(node, exit?.id ?? ""), exit?.to);
          continue;
        }
        return { node, gates, hops, idle: undefined };
      default:
        return { node, gates, hops, idle: undefined };
    }
  }
  return { node: undefined, gates, hops, idle: undefined };
};

/** One wire of a route: the way out `port` of block `from`, into block `to`. */
interface Hop {
  readonly from: string;
  readonly port: WireRef["port"];
  readonly to: string;
}

/** The port a drawing names an agent's or command's exit by (`exit:<name>`). */
const exitPort = (node: PipelineNode | undefined, id: string): `exit:${string}` => {
  const exit = node === undefined ? undefined : exitsOf(node).find((one) => one.id === id);
  return `exit:${exit?.name ?? id}`;
};

interface Walked {
  readonly node: WorkNode | typeof ParkNode.Type | undefined;
  readonly gates: ReadonlyArray<{ readonly id: string; readonly step: Step }>;
  /** The wires the walk took, in order, led in by the exit that began it. */
  readonly hops: ReadonlyArray<Hop>;
  /** The idle block the walk stopped before, if it stopped at one. */
  readonly idle: PipelineNode | undefined;
}

/**
 * The state at a block the walk reached, with no open agent run there. A
 * check, a land and a done run inside one tick and leave no open run, so a
 * task at one is always waiting there. An author with no run is work launched
 * by hand when no exit placed it (`in_progress` means running); an author a
 * named exit walked to (a returned review through climb) is waiting for its
 * next dispatch, still `in_progress`.
 */
const stateByStatus = (node: WorkNode, facts: Facts, viaExit: boolean): RunState =>
  node.kind === "agent" && node.role === "author" && facts.running === undefined
    ? facts.status === "in_progress" && !viaExit
      ? "running"
      : "waiting"
    : "waiting";

/**
 * Whether placement puts the task past the author's running turn: an author
 * that named its exit, or any later block (review, check, land, done). The
 * dispatcher splits `in_progress` work into working vs review by this — the
 * review column and fill's check/land candidates both read that half. A
 * returned author waiting at climb stays claimed; fill picks it up from the
 * claimed waiting set, not from this half.
 */
export const isUnderReview = (placement: Placement): boolean => {
  if (placement._tag !== "At") return false;
  const { node, state } = placement;
  if (node.kind === "agent" && node.role === "author") return state === "ended";
  return true;
};

/** Work blocks after `from` on the route the facts take now, each passed by its advance. */
const aheadOf = (
  nodes: ReadonlyMap<string, PipelineNode>,
  from: WorkNode,
  facts: Facts,
  bound: number,
): number => {
  let count = 0;
  let at: WorkNode = from;
  for (let steps = 0; steps <= bound; steps++) {
    const advance = advanceOf(at);
    if (advance === undefined) return count;
    const { node } = walk(nodes, advance.to, facts, bound);
    if (node === undefined || node.kind === "park") return count;
    count++;
    at = node;
  }
  return count;
};

const describe = (node: PipelineNode): string => {
  switch (node.kind) {
    case "source":
      return `${node.id}: ${node.filter === "" ? "all ready tasks" : node.filter}`;
    case "router":
      return node.id;
    case "gate":
      return `${node.id}: ${node.step}`;
    case "agent":
      return `${node.id}: ${node.role} on ${node.model}`;
    case "command": {
      const command = node.set["command"];
      return `${node.id}: ${typeof command === "string" ? `runs ${command}` : `the ${node.of} command`}`;
    }
    case "land":
      return `${node.id}: ${node.how ?? "merge"}${node.onto === undefined ? "" : ` onto ${node.onto}`}`;
    case "branch":
    case "worktree":
    case "done":
    case "park":
      return node.id;
  }
};

const SHAPES: Record<PipelineNode["kind"], Graph.MermaidNodeShape> = {
  source: "stadium",
  router: "diamond",
  gate: "hexagon",
  agent: "rectangle",
  command: "rounded",
  branch: "cylindrical",
  worktree: "cylindrical",
  land: "subroutine",
  done: "subroutine",
  park: "circle",
};
