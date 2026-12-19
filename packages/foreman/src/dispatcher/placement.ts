import { protectionVerdictOf, RETURNED_PROTECTION } from "../protected-hold.ts";
import { Option } from "effect";
import { authorClaim, directBase, lapOf } from "../lap.ts";
import { labelFor, type Pane, type Worker } from "../fleet.ts";
import {
  type AgentNode,
  type LandNode,
  type Pipeline,
  place,
  type Placement,
  routeTarget,
  routeWorkspace,
  type Workspace,
} from "../pipeline.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import type { PullRequestReading } from "../pull-request-landing.ts";
import type { Item } from "../records.ts";
import type { Project } from "../projects.ts";
import { worktreeIn } from "../paths.ts";
import { factsOf } from "../pipeline-facts.ts";
import type { Stale } from "../repository.ts";
import type { DispatchState, Held } from "./model.ts";
import type { Policy } from "../policy.ts";
export const placementIn = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): Placement => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? { _tag: "Outside" } : place(pipeline, factsOf(task, pipeline));
};

/**
 * The land block a queued task was handed back from, if its approval still stands.
 *
 * A landing that returns a task (a conflict, a pull request that no longer
 * merges or was closed) reopens it and leaves its runs as they were, so its
 * exits still lead to that land while they bind its tip. They are read as if
 * the task were still claimed, through `place`, so the one-commit rule has one
 * copy: a new commit or a deleted branch voids the approval, and the task is
 * plain queued work again. A project the reading has no pipeline for has no
 * land to name.
 */
export const returnedFrom = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): LandNode | undefined => {
  if (task.status !== "open" || protectionVerdictOf(lapOf(task)) === RETURNED_PROTECTION)
    return undefined;
  const pipeline = runningPipeline(pipelines, task.project);
  if (pipeline === undefined) return undefined;
  const placement = place(pipeline, { ...factsOf(task, pipeline), status: "in_progress" });
  return placement._tag === "At" && placement.node.kind === "land" ? placement.node : undefined;
};

/**
 * Why the landing at `land` handed the task back, as the world shows it now:
 * git's conflicting paths for a local landing, the pull request for one on
 * GitHub. Nothing when the world shows no such reason — a branch that broke
 * verification, or one the operator released, is ordinary queued work.
 */
export const returnedWhy = (
  land: LandNode,
  stale: Stale | undefined,
  reading: PullRequestReading | undefined,
): string | undefined => {
  if (land.how !== "pull-request") {
    return stale === undefined
      ? undefined
      : `the branch conflicts with its target in ${stale.paths.join(", ")}`;
  }
  if (reading?._tag === "Closed") {
    return `pull request #${reading.pr.number} was closed without a merge`;
  }
  return reading?._tag === "Open" && reading.pr.mergeState === "DIRTY"
    ? `pull request #${reading.pr.number} no longer merges into its base`
    : undefined;
};

/**
 * How many tasks run at each agent block, per project, from where the tasks
 * stand: a block's id names it only inside its own project's pipeline.
 *
 * A task runs at a block when an open run of foreman's stands there. A claim
 * made outside foreman also places as running at its author block (it must
 * not read as waiting, or the plan would send an agent into it), but it runs
 * none of the block's agents, so it takes none of the block's slots.
 */
export const runningAt = (placed: DispatchState["placed"]) => {
  const occupants = new Map<string, string[]>();
  const key = (project: string, node: AgentNode) => JSON.stringify([project, node.id]);
  const holders = (project: string, node: AgentNode) => occupants.get(key(project, node)) ?? [];
  const add = (task: Item, node: AgentNode) => {
    const ids = holders(task.project, node);
    ids.push(task.id);
    occupants.set(key(task.project, node), ids);
  };
  for (const { task, placement } of placed) {
    if (
      placement._tag === "At" &&
      placement.state === "running" &&
      placement.node.kind === "agent" &&
      task.runs.some((run) => run.open && Option.contains(run.node, placement.node.id))
    ) {
      add(task, placement.node);
    }
  }
  return {
    add,
    holders,
    /** Whether the block may start one more task: it has no cap, or room under it. */
    roomAt: (project: string, node: AgentNode) =>
      node.slots === undefined || holders(project, node).length < node.slots,
  };
};

/** The agent block a task waits at, when it waits at one. */
export const waitingAt = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): AgentNode | undefined => {
  const placement = placementIn(pipelines, task);
  return placement._tag === "At" && placement.state === "waiting" && placement.node.kind === "agent"
    ? placement.node
    : undefined;
};

/** Why a block parks a task when no seat of its role is left for it. */
export const noSeatLeft = (role: AgentNode["role"]): string =>
  `the block it waits at has no ${role === "author" ? "rung" : "reviewer"} left that has not failed it.`;

export const isBusy = (worker: Pick<Worker, "state">): boolean =>
  worker.state === "working" || worker.state === "blocked";

/** Whether a role's pane has not ended: a live pane holds a slot. */
export const isLive = (pane: Pane): boolean => pane.state !== "gone";

/** The agents a worker still has: every role's pane that has not ended. */
export const liveAgents = (worker: Worker): number =>
  [...worker.roles.values()].filter(isLive).length;

/**
 * Slots the policy leaves for one more agent: the tick fills them, and
 * `foreman dispatch` refuses when none is left. A slot is a live agent, busy
 * or idle at its prompt: it holds its model's memory either way.
 */
export const freeSlots = (reading: {
  readonly workers: ReadonlyArray<Worker>;
  readonly policy: Policy;
}): number =>
  reading.policy.slots - reading.workers.reduce((live, worker) => live + liveAgents(worker), 0);

export const noFreeSlot = (state: Parameters<typeof freeSlots>[0]): string => {
  const busy = state.policy.slots - freeSlots(state);
  return `no free slot: ${busy} live agent${busy === 1 ? " is" : "s are"} running and the policy allows ${state.policy.slots}. Wait for one to finish, or raise the limit with foreman policy slots <n>.`;
};

export const runningPipeline = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  project: string,
): Pipeline | undefined => {
  const found = pipelines.get(project);
  return found?._tag === "Runs" ? found.pipeline : undefined;
};

/** Whether the lap's author named its block's claim exit (`authorClaim`), as the task's project draws it now. */
export const claimsAlreadyDone = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): boolean => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline !== undefined && authorClaim(task, pipeline) !== undefined;
};

/**
 * Where the task's route has it work: a worktree of its own, the operator's
 * checkout on its branch, or the operator's checkout on the operator's branch.
 * Nothing when its project's pipeline is stopped or no source takes it.
 */
export const workspaceOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): Workspace | undefined => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? undefined : routeWorkspace(pipeline, factsOf(task, pipeline));
};

/**
 * Whether the task's route starts it in the operator's checkout, on its branch
 * or the operator's own. Only such a start is kept out by uncommitted changes.
 */
export const intoCheckout = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): boolean => {
  const workspace = workspaceOf(pipelines, task);
  return workspace !== undefined && workspace !== "worktree";
};

/** The paths a dirty hold names before it says how many more it leaves out. */
const DIRTY_PATHS_SHOWN = 3;

/**
 * The `dirty` holds: a project whose checkout has uncommitted changes while a
 * task waits at an agent step that starts in that checkout. A project another
 * task holds (`busy`) gets none, because that hold already says why the work
 * waits, and the uncommitted edits are then that task's own.
 */
export const dirtyHoldsOf = (
  changes: ReadonlyMap<string, ReadonlyArray<string>>,
  held: ReadonlyArray<Held>,
  placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>,
  pipelines: ReadonlyMap<string, ProjectPipeline>,
): ReadonlyArray<Held> =>
  [...changes].flatMap(([project, paths]): ReadonlyArray<Held> => {
    if (held.some((entry) => entry.project === project && entry.reason === "busy")) return [];
    const kept = placed.some(
      ({ task, placement }) =>
        task.project === project &&
        placement._tag === "At" &&
        placement.state === "waiting" &&
        placement.node.kind === "agent" &&
        intoCheckout(pipelines, task),
    );
    if (!kept) return [];
    const shown = paths.slice(0, DIRTY_PATHS_SHOWN).join(", ");
    const more = paths.length - DIRTY_PATHS_SHOWN;
    return [
      {
        project,
        reason: "dirty",
        detail: `uncommitted changes to ${shown}${more > 0 ? ` and ${more} more` : ""}; a start in the checkout waits for them`,
      },
    ];
  });

/**
 * The branch the task's route lands on, when its lands name one. Nothing when
 * they land on the checkout's branch, when its route has no branch, or when
 * its project's pipeline is stopped.
 */
export const targetOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): string | undefined => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? undefined : routeTarget(pipeline, factsOf(task, pipeline));
};

/**
 * The `busy` holds of the direct tasks that hold their project's checkout
 * (rule 2 of docs/workspace-blocks.md), each as a hold that names it. A task on
 * a branch holds the checkout only while git has that branch out there, which
 * `Repository.isFree` reads as a hold of its own.
 */
export const occupancyOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  tasks: ReadonlyArray<Item>,
): ReadonlyArray<Held> =>
  tasks
    .filter((task) => occupies(pipelines, task))
    .map((task) => ({
      project: task.project,
      reason: "busy",
      detail: `${task.id} works in the checkout until it leaves the pipeline`,
      branch: labelFor(task.id),
    }));

/**
 * Whether a direct task holds its project's checkout. Its commits sit on the
 * operator's branch from its first author run there, which records the
 * checkout's HEAD as its `base`, and its reviewer reads from that base. A
 * direct task has no undo, so no other task starts or lands there until it
 * leaves the pipeline. An author run with no base did not work there.
 */
export const occupies = (pipelines: ReadonlyMap<string, ProjectPipeline>, task: Item): boolean =>
  workspaceOf(pipelines, task) === "none" &&
  task.status !== "done" &&
  task.status !== "canceled" &&
  directBase(task) !== undefined;

/**
 * A finished branch whose fate is landing rather than the ordinary settle path,
 * whatever its pane is doing: the task is placed at a land or a done block.
 *
 * Placement at land or done means the author stopped writing and a review
 * passed — a pipeline reaches a land block only past a review, and a review
 * is passed only by an approval of the branch tip. So no task size or priority
 * routes around it.
 */
export const awaitingLanding = (pipeline: Pipeline, task: Item): boolean => {
  const placement = place(pipeline, factsOf(task, pipeline));
  return (
    task.status === "in_progress" &&
    placement._tag === "At" &&
    (placement.node.kind === "land" || placement.node.kind === "done")
  );
};

/** The agent of the task's open run finished its block, and settle has not yet closed its run. */
export const endedAt = (pipeline: Pipeline, task: Item): boolean => {
  const placement = place(pipeline, factsOf(task, pipeline));
  return placement._tag === "At" && placement.node.kind === "agent" && placement.state === "ended";
};

/**
 * A finished branch foreman may merge on this tick.
 *
 * Liveness belongs in the predicate rather than in a check beside it, because
 * the plan and settle must agree about the same task. An agent that has
 * handed its work back still has a turn to finish — a closing message, a last
 * task-store call — and landing ends by closing the workspace, which for a worktree
 * worker runs `worktree remove --force` and deletes the directory out from
 * under a running process. Status and verdict are both durable, so waiting one
 * tick costs nothing and loses nothing.
 */
export const readyToLand = (pipeline: Pipeline, task: Item, worker: Worker | undefined): boolean =>
  awaitingLanding(pipeline, task) && (worker === undefined || worker.state !== "working");

/**
 * Where a task's new workspace goes on its route: a worktree of its own, the
 * operator's checkout put on the task's branch, or nothing for a task that
 * works on the operator's own branch, which attaches to the checkout as it is.
 */
export const newWorkspace = (
  checkouts: string,
  workspace: Workspace | undefined,
  project: Pick<Project, "name" | "directory">,
  task: string,
): string | undefined =>
  workspace === "none"
    ? undefined
    : workspace === "branch"
      ? project.directory
      : worktreeIn(checkouts, project.name, task);
