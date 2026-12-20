import { type PerRole, seatAt } from "../agent-rung.ts";
import { authoredBy, routedRung, sendBackOf } from "../lap.ts";
import { labelFor } from "../fleet.ts";
import { place } from "../pipeline.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import type { Item } from "../records.ts";
import type { Seats } from "../reviewers.ts";
import { factsOf } from "../pipeline-facts.ts";
import { modeOf } from "../policy.ts";
import { reviewable } from "./fleet-state.ts";
import {
  freeSlots,
  intoCheckout,
  isBusy,
  noSeatLeft,
  placementIn,
  readyToLand,
  runningAt,
  runningPipeline,
  waitingAt,
} from "./placement.ts";
import type {
  Active,
  DispatchState,
  Held,
  Park,
  Plan,
  PlannedCheck,
  Wait,
  PlannedDispatch,
  PlannedLanding,
} from "./model.ts";
export const planFrom = (
  current: DispatchState,
  failed: ReadonlySet<string> = new Set(),
  branchHolds: ReadonlyMap<string, string> = new Map(),
): Plan => {
  let free = freeSlots(current);
  let fallbackLeft = current.fallbackLimit ?? 0;
  const reviewHolds = new Map<string, string>();
  const running = runningAt(current.placed);

  const quotaHolds: Array<Plan["quotaHolds"][number]> = [];
  const waits = new Map<string, Wait>();
  const wait = (task: Item, why: string) => waits.set(task.id, { _tag: "Held", why });
  const dispatches: Array<PlannedDispatch> = [];
  const lands: Array<PlannedLanding> = [];
  const checks: Array<PlannedCheck> = [];
  // A busy hold is one task's own workspace, so it holds every task but that one.
  // A dispatch planned into a free checkout takes it at once, so one pass
  // cannot send two tasks there (rule 2 of docs/workspace-blocks.md).
  const taken = new Map<string, string>();
  const holder = (task: Item) => (entry: Held) =>
    entry.project === task.project && entry.branch === labelFor(task.id);
  // The `dirty` hold is the view of the changes that gate the start, so the
  // gate reads `changes` and not that row. Holds with reason `dirty` are not
  // read here: landings answer a dirty tree per path in `mergeBatch`, and a worktree
  // task never touches the checkout.
  const held = (task: Item) =>
    current.held.some(
      (entry) => entry.project === task.project && entry.reason !== "dirty" && !holder(task)(entry),
    ) || (taken.get(task.project) ?? task.id) !== task.id;
  // A task that works in the checkout starts there from a clean tree, unless
  // it already holds the checkout and the changes are its own.
  const enters = (task: Item) =>
    !intoCheckout(current.pipelines, task) ||
    current.held.some(holder(task)) ||
    !current.changes.has(task.project);

  const at = (task: Item, worker: Active["worker"], fallback: boolean) => {
    const pipeline = runningPipeline(current.pipelines, task.project);
    if (pipeline === undefined) return [];
    const placement = place(pipeline, factsOf(task, pipeline));
    return placement._tag === "At" && placement.state === "waiting"
      ? [{ task, worker, pipeline, placement, fallback }]
      : [];
  };
  // Continuing work is taken nearest the end of its pipeline first: a landing,
  // then a review, then a task returned for another block. New starts then
  // follow the operator's queue order, and fallback follows the task list's
  // score order. The two new-start lists keep their own order: sorting them by
  // pipeline length would make the operator's order and the score only tie
  // breakers.
  const continuing = current.review
    .flatMap(({ task, worker }) => at(task, worker, false))
    .sort((first, second) => first.placement.ahead - second.placement.ahead);
  const queued = current.queue.flatMap((task) => at(task, undefined, false));
  const fallbackTasks = (current.fallback ?? []).flatMap((task) => at(task, undefined, true));
  const starts = new Set([...queued, ...fallbackTasks]);
  const candidates = [...continuing, ...queued, ...fallbackTasks];
  const mode = modeOf(current.policy);

  for (const candidate of candidates) {
    const { task, worker, pipeline, placement, fallback } = candidate;
    if (mode === "paused") {
      wait(task, "the fleet is paused");
      continue;
    }
    // A draining fleet finishes what is under way and starts nothing new.
    if (mode === "draining" && starts.has(candidate)) {
      wait(task, "the fleet is draining");
      continue;
    }
    if (current.policy.projects[task.project]?.paused) {
      wait(task, `${task.project} is paused`);
      continue;
    }
    const { node } = placement;
    if ((node.kind === "land" || node.kind === "done") && !readyToLand(pipeline, task, worker)) {
      wait(task, "its agent is still at work");
      continue;
    }
    // A landing moves the operator's branch, which a task working there holds.
    if ((node.kind === "land" || node.kind === "done") && held(task)) {
      wait(task, "the checkout is held");
      continue;
    }
    if (node.kind === "agent") {
      if (held(task) || !enters(task)) {
        wait(task, "the checkout is held");
        continue;
      }
      if (failed.has(task.id)) {
        wait(task, "its last dispatch failed");
        continue;
      }
      const branchHold = branchHolds.get(task.id);
      if (node.role === "review" && branchHold !== undefined) {
        reviewHolds.set(task.id, branchHold);
        wait(task, branchHold);
        continue;
      }
      if (worker && isBusy(worker)) {
        wait(task, "its agent is still at work");
        continue;
      }
    }
    // A check runs on the branch tip, so a live pane that can still commit
    // waits for its turn to end, as it does at a landing.
    if (node.kind === "command" && (held(task) || (worker && isBusy(worker)))) {
      wait(task, held(task) ? "the checkout is held" : "its agent is still at work");
      continue;
    }

    // A pull-request landing acts on what its PR reads: publish opens or pushes
    // it, open reviews and merges it when checks pass, merged completes it, and
    // a closed PR follows the project's setting. The project's pause was checked
    // above; the landing itself holds no ask.
    let pullRequest: PlannedLanding["pullRequest"];
    if (node.kind === "land" && node.how === "pull-request") {
      const reading = current.pullRequests.get(task.id);
      if (reading === undefined || reading._tag === "Unreadable") {
        wait(task, "its pull request cannot be read");
        continue;
      }
      pullRequest = { reading };
    }
    const hasRoom =
      node.kind !== "agent" ||
      (free > 0 && running.roomAt(task.project, node) && (!fallback || fallbackLeft > 0));
    const quotaHeld =
      (fallback && current.fallbackOnHold) ||
      (node.kind === "agent" && current.outOfQuota.has(task.id));
    if (quotaHeld) {
      const block = node.kind === "agent" ? node : undefined;
      if (hasRoom) quotaHolds.push({ task, block, fallback });
      waits.set(task.id, {
        _tag: "Quota",
        task,
        block,
        fallback,
        seats: block !== undefined && current.outOfQuota.has(task.id),
      });
      continue;
    }
    if (node.kind === "land" || node.kind === "done") {
      lands.push({ task, worker, block: node, pullRequest });
    } else if (node.kind === "command") {
      checks.push({ task, block: node });
    } else if (hasRoom) {
      free -= 1;
      if (fallback) fallbackLeft -= 1;
      running.add(task, node);
      if (intoCheckout(current.pipelines, task)) taken.set(task.project, task.id);
      dispatches.push({ role: node.role, task, block: node });
    } else if (free > 0 && running.roomAt(task.project, node)) {
      wait(task, "the fallback limit is reached");
    } else {
      const holders =
        free > 0
          ? running.holders(task.project, node)
          : [
              ...current.workers.filter(isBusy).map((worker) => worker.task),
              ...dispatches.map(({ task }) => task.id),
            ];
      const limit = free > 0 ? ` at ${node.id}` : "";
      const takenBy = holders.length ? ` (taken by ${holders.join(", ")})` : "";
      const why = `no free slot${limit}${takenBy}`;
      if (node.role === "review" && !fallback) reviewHolds.set(task.id, why);
      wait(task, why);
    }
  }

  return { dispatches, lands, checks, reviewHolds, quotaHolds, waits };
};

/**
 * What a reading offers the plan: the reviews and the claimed tasks waiting
 * at an agent block, the queue, and what holds a task back from a dispatch.
 *
 * A task waiting at an agent block runs on the seat that block takes: a rung
 * for an author, a reviewer for a review. The dispatch resolves the seat the same way from the same reading, so the plan
 * cannot pass over a task the dispatch would have found an agent for, nor the
 * reverse. A rung on a spent account (`walled`) or on a break (`paced`) holds the
 * task back (`outOfQuota`); a block with no rung left for it parks it, as a park block
 * does. A parked task is in neither `queue` nor `review`.
 */
export const candidatesFrom = (reading: {
  readonly claimed: ReadonlyArray<Active>;
  readonly reviewing: ReadonlyArray<Active>;
  /** The queued ready tasks, in the operator's order. */
  readonly queue: ReadonlyArray<Item>;
  /** Fallback ready tasks offered when no queued task is ready. */
  readonly fallback?: ReadonlyArray<Item>;
  readonly fallbackOnHold?: boolean;
  /** The tasks whose author wrote something. */
  readonly committed: ReadonlySet<string>;
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  readonly seats: Seats;
  readonly walled: PerRole<ReadonlySet<string>>;
  /** The seats on an account on break: an author there waits, a reviewer is passed over while another can read. */
  readonly paced: PerRole<ReadonlySet<string>>;
  readonly held: ReadonlyArray<Held>;
}) => {
  const { pipelines, held } = reading;
  const reviews = reviewable(reading.reviewing, reading.committed, pipelines);
  // A returned review wired back to the author leaves the task claimed and
  // waiting at that block (still `in_progress`). It is not under review, so
  // fill must take it from the claimed column or it never runs again.
  const continuing = reading.claimed.filter(({ task }) => waitingAt(pipelines, task) !== undefined);
  const candidates: ReadonlyArray<Active> = [
    ...reviews.review,
    ...continuing,
    ...reading.queue.map((task) => ({ task, worker: undefined, kind: undefined })),
    ...(reading.fallback ?? []).map((task) => ({ task, worker: undefined, kind: undefined })),
  ];
  const rungs = candidates.flatMap(({ task, worker }) => {
    const block = waitingAt(pipelines, task);
    if (block === undefined) return [];
    return [
      {
        task,
        worker,
        role: block.role,
        rung: seatAt(reading.seats, block, task, reading.walled, reading.paced),
      },
    ];
  });
  const outOfQuota = new Set(
    rungs.filter(({ rung }) => rung._tag === "Waiting").map(({ task }) => task.id),
  );
  // A claimed task that an exit sent to a park block waits at no agent, so
  // it is not a candidate; it is parked from the claimed column.
  const stopped = reading.claimed.filter(({ task }) => waitingAt(pipelines, task) === undefined);
  const parks: ReadonlyArray<Park> = [
    ...[...candidates, ...stopped].flatMap(({ task, worker }) => {
      const placement = placementIn(pipelines, task);
      return placement._tag === "Parked"
        ? [{ task, worker, why: `${task.project}'s pipeline parks it at ${placement.node}.` }]
        : [];
    }),
    ...rungs.flatMap(({ task, worker, role, rung }) =>
      rung._tag === "Exhausted" ? [{ task, worker, why: noSeatLeft(role) }] : [],
    ),
  ].filter(
    // A park is a step: a paused project takes none, and a live pane is
    // still finishing its turn.
    ({ task, worker }) =>
      !held.some((entry) => entry.project === task.project && entry.reason !== "dirty") &&
      (worker === undefined || !isBusy(worker)),
  );
  const parked = new Set(parks.map(({ task }) => task.id));
  // The fallback quota gate also defers parking: that step moves the task.
  const deferred = new Set(reading.fallbackOnHold ? reading.fallback?.map(({ id }) => id) : []);
  return {
    reviews,
    outOfQuota,
    parks: parks.filter(({ task }) => !deferred.has(task.id)),
    queue: reading.queue.filter((task) => !parked.has(task.id)),
    fallback: (reading.fallback ?? []).filter((task) => !parked.has(task.id)),
    // Continuing claimed authors sit with reviews so they keep ahead of the
    // queue, as a returned task did when its status was `reviewing`.
    review: [...reviews.review, ...continuing].filter(({ task }) => !parked.has(task.id)),
  };
};

/** Where the task stands in its project's pipeline. A task in a stopped project is placed nowhere, and takes no step. */
