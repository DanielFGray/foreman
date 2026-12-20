import { Option } from "effect";
import { NO_SEATS, seatAt } from "../agent-rung.ts";
import { type Item } from "../records.ts";
import { unblockedOf } from "../run-step.ts";
import { type Active, type Provider, type StaleRow } from "./model.ts";
import { type DispatchFailure, decisionsOf, scopeRoster } from "./fleet-state.ts";
import { authoredBy, directBase, landedCommit, reviewedBy, roleAtWork } from "../lap.ts";
import {
  dirtyHoldsOf,
  liveAgents,
  placementIn,
  returnedFrom,
  returnedWhy,
  workspaceOf,
} from "./placement.ts";
import { coveredByQueue, queueFrom, unansweredEntries } from "../queue.ts";
import { pacedSeats, quotaSpare, walledSeats } from "../quota.ts";
import { starvedBlocks } from "../starved.ts";
import { modeOf } from "../policy.ts";
import type { Observation } from "./world.ts";
import { candidatesFrom, planFrom } from "./plan.ts";
import { idleOf, quotaFreesAt, startableIn } from "./idle.ts";

/** What fill decides from: the plan, narrowed to what a dispatch turns on. */
export type Dispatchable = ReturnType<typeof dispatchFrom>;

/**
 * Everything one reading of the world implies, without asking it again.
 *
 * Pure, because that is what lets the narrow reading fill feeds on and the
 * wide one the dashboard draws be the same answer by construction rather
 * than by two code paths agreeing. Nothing here may reach for the store or
 * git: a value that needs another read belongs in `interpret`.
 */
export const dispatchFrom = (
  observation: Observation,
  providers: ReadonlyArray<Provider>,
  failed: ReadonlyArray<readonly [string, DispatchFailure]>,
  landingHolds: ReadonlyMap<string, string>,
) => {
  const {
    taking,
    readings,
    roster,
    seats,
    held: observedHeld,
    claimed,
    reviewing,
    epics,
    queue,
    onBlocker,
    queueEntries,
    epicChains,
    policy,
    policyError,
    pipelines,
    branches,
    changes,
    pullRequests,
    urls,
    everyProject,
  } = observation;

  const tasks = new Map(
    readings.flatMap(({ worker, task }) =>
      Option.isSome(task) ? [[worker.task, task.value] as const] : [],
    ),
  );

  // A workspace in a project foreman manages whose task the store denies.
  // Nothing will ever be dispatched into it and no task records it, so it
  // would otherwise sit open forever — the one residue foreman can name
  // but not prove is spent, because the worktree may still hold work.
  // A hand worker with no task in the store is not an orphan: the coordinator
  // that started it owns it, and `close` would end the coordinator's work.
  const orphans = readings.flatMap(({ worker, task }) =>
    Option.isNone(task) && worker.owner === "foreman" ? [worker] : [],
  );

  const { owned, workers } = scopeRoster(roster, tasks);
  const ownedByTask = new Map(owned.map((entry) => [entry.task.id, entry]));

  // Authorship, not availability. A branch whose commits the checkout
  // already has still proves the author wrote something — and a task in
  // review whose branch was merged by hand needs landing, not requeueing.
  // A task on the operator's own branch has no branch of its own: its
  // author wrote something when the tip moved past the commit it started from.
  // A task that landed on a route that goes on needs no branch either: its
  // land run records the work in the target.
  const committed = new Set([
    ...branches.filter((entry) => !entry.empty).map((entry) => entry.task),
    ...[...claimed, ...reviewing]
      .filter(
        (task) =>
          landedCommit(task) !== undefined ||
          (workspaceOf(pipelines, task) === "none" &&
            task.tip !== undefined &&
            task.tip !== directBase(task)),
      )
      .map((task) => task.id),
  ]);

  // The conflicts of every task branch that no longer merges into its
  // target, by task. An author may not hand such a branch on, and one that
  // stops on it parks (`docs/design/review-gate.md`).
  const conflicting = new Map(
    branches.flatMap(({ task, stale }) => (stale === undefined ? [] : [[task, stale] as const])),
  );

  // A branch the trunk has overtaken, under a task still in review. The
  // branch cannot land, so the review of it cannot be applied either — the
  // review pass holds it out for the tick, and settle returns the task to its
  // author. Only a task at
  // review surfaces: an open branch reaches this same row when its author
  // hands off, and one an author is working on shows in its own column.
  // Oldest first, the order the fleet spends on them.
  //
  // The task is joined off the review list rather than read back: only a
  // task at review passes this filter, so every row's item is one the same
  // reading already holds.
  const underReview = new Map(reviewing.map((task) => [task.id, task]));
  const stale = branches
    .flatMap(({ stale, project, branch, task }) => {
      if (stale === undefined) return [];
      const item = underReview.get(task);
      return item === undefined
        ? []
        : [
            {
              project,
              branch,
              task: item,
              paths: stale.paths,
              modifyDelete: stale.modifyDelete,
            } satisfies StaleRow,
          ];
    })
    .sort(
      (first, second) => first.task.lastActivityAt.getTime() - second.task.lastActivityAt.getTime(),
    );

  // What the sweep may delete: a merged ref for work nothing in the
  // pipeline is still pointing at. The branch is a task's only proof that
  // its author wrote anything, and a merge can arrive from outside foreman
  // — a hand-merged branch swept on the tick before its reviewer settles
  // leaves that task looking like one nobody ever committed to. A task the
  // fleet still accounts for is never swept: the queue will dispatch onto
  // that same branch, and a claim with no worker is already a decision the
  // operator is being asked about.
  //
  // An orphan's task is deleted, so it is in none of the lists above, yet
  // its terminal may still stand in the worktree. The sweep removes
  // that worktree, so the orphan's branch is kept for the operator to close.
  const accounted = new Set([...claimed, ...reviewing, ...queue].map((task) => task.id));
  const orphaned = new Set(orphans.map((worker) => worker.task));
  const prunable = branches.filter(
    (entry) =>
      entry.merged &&
      !accounted.has(entry.task) &&
      !ownedByTask.has(entry.task) &&
      !orphaned.has(entry.task),
  );

  // Which rungs and reviewers have no allowance left. A spent account
  // changes which seat a task gets, and at the top of the ladder whether it
  // can be dispatched at all.
  const walled = walledSeats(providers);

  // Work waiting on the operator is ready by every measure the task store knows and
  // still must not be dispatched: it is waiting on a decision no agent can
  // make. Split here rather than in fill, so a reader can say where it
  // went instead of leaving it to look like a queue that stopped moving.
  // A task waiting on an allowance stays in the queue, and `outOfQuota`
  // holds it back from a dispatch.
  const failedIds = new Set(failed.map(([task]) => task));
  const {
    queue: ordered,
    taskList,
    yours,
  } = queueFrom({
    ready: queue,
    ladder: seats.ladder,
    projects: [...taking],
    epics,
    failed: failedIds,
    entries: queueEntries,
    chains: epicChains,
    now: new Date(),
  });
  const queuedIds = coveredByQueue(queueEntries, [...queue, ...claimed, ...reviewing], epicChains);
  const active = (items: ReadonlyArray<Item>) =>
    items.map(
      (task) =>
        ownedByTask.get(task.id) ?? {
          task,
          worker: undefined,
          kind: roleAtWork(task) === "review" ? reviewedBy(task) : authoredBy(task),
        },
    );

  // One mapping, three columns. working and review each take a slice of
  // these, and decisionsOf reads the vanished-worker rows off the same
  // arrays rather than mapping the lists a second time.
  // Where each task stands in its project's pipeline: the work queue first in
  // the operator's order, then the rest of the task list in score order.
  const queuedSet = new Set(ordered.map(({ id }) => id));
  const readyOrder = [...ordered, ...taskList.filter(({ id }) => !queuedSet.has(id))];
  const placed = [...readyOrder, ...yours, ...claimed, ...reviewing].map((task) => ({
    task,
    placement: placementIn(pipelines, task),
  }));
  const held = [...observedHeld, ...dirtyHoldsOf(changes, observedHeld, placed, pipelines)];
  // A task whose last exit the drawing lost waits for the operator: no
  // column works it and no reclaim releases it, since nothing says where
  // it would go.
  const gone = new Map(
    placed.flatMap(({ task, placement }) =>
      placement._tag === "ExitGone" ? [[task.id, placement.reason] as const] : [],
    ),
  );
  const claimedActive = active(claimed).filter(({ task }) => !gone.has(task.id));
  // A claim the drawing places at a waiting block (between two agents) has
  // no worker by design: nothing vanished, the task waits for its next block.
  const waiting = new Set(
    placed.flatMap(({ task, placement }) =>
      placement._tag === "At" && placement.state === "waiting" ? [task.id] : [],
    ),
  );
  // A fallback slot is work foreman has in flight without a work-queue entry:
  // its author, its review, or its return for another block. A claim made
  // outside foreman runs no agent of foreman's, so it holds no slot; a claim
  // waiting between two blocks has no worker by design, so it does. A task
  // parked for the operator is not in flight for foreman either.
  const runningFallback = [
    ...claimed.filter(
      (task) => waiting.has(task.id) || ownedByTask.get(task.id)?.worker.owner === "foreman",
    ),
    ...reviewing,
  ].filter((task) => !queuedIds.has(task.id) && task.parked === undefined).length;
  const fallbackLimit = Math.max(0, policy.fallback - runningFallback);
  const spare = quotaSpare(providers);
  const fallbackOffered = ordered.length === 0 && fallbackLimit > 0 ? taskList : [];
  const reviewingActive = active(reviewing);
  const exitGone = active(claimed).flatMap((row): ReadonlyArray<Active> => {
    const reason = gone.get(row.task.id);
    return reason === undefined ? [] : [{ ...row, cause: { _tag: "ExitGone", detail: reason } }];
  });
  // A task a landing handed back waits for the operator whatever the author
  // step says: in a project whose space is closed the queue never takes it.
  const returned = queue.flatMap((task): ReadonlyArray<Active> => {
    const land = returnedFrom(pipelines, task);
    const detail =
      land === undefined
        ? undefined
        : returnedWhy(
            land,
            branches.find((entry) => entry.task === task.id)?.stale,
            pullRequests.get(task.id),
          );
    return detail === undefined
      ? []
      : [
          {
            task,
            worker: ownedByTask.get(task.id)?.worker,
            kind: authoredBy(task),
            cause: { _tag: "LandingReturned", detail },
          },
        ];
  });
  const returnedIds = new Set(returned.map(({ task }) => task.id));

  const {
    reviews,
    outOfQuota,
    parks,
    queue: unparked,
    fallback: fallbackUnparked,
    review,
  } = candidatesFrom({
    claimed: claimedActive,
    reviewing: reviewingActive,
    queue: ordered,
    fallback: fallbackOffered,
    fallbackOnHold: !spare,
    committed,
    pipelines,
    seats,
    walled,
    paced: pacedSeats(providers),
    held,
  });

  // Planned here, from the reading fill decides from, so the dispatches fill
  // makes and the reading shows are the same plan by construction.
  const branchHolds = new Map<string, string>();
  for (const { task, targetError } of branches) {
    const item = underReview.get(task);
    if (item && targetError !== undefined && workspaceOf(pipelines, item) !== "none")
      branchHolds.set(task, targetError);
  }
  // Holds the review for the tick the row exists; settle returns the task.
  for (const row of stale) {
    branchHolds.set(row.task.id, `stale branch conflicts in ${row.paths.join(", ")}`);
  }
  const plan = planFrom(
    {
      workers,
      outOfQuota,
      queue: unparked,
      fallback: fallbackUnparked,
      fallbackLimit,
      fallbackOnHold: !spare,
      held,
      review,
      policy,
      pipelines,
      placed,
      changes,
      pullRequests,
    },
    failedIds,
    branchHolds,
  );

  const offered = ordered.length > 0 ? ordered : fallbackOffered;
  // An outside claim has no Foreman block to advance.
  const inFlight = [...reviewing, ...claimed.filter(({ id }) => waiting.has(id))];
  const waitingWork = [...offered, ...inFlight];
  const noSpare = providers.length > 0 && !spare;
  const quotaHolds = plan.quotaHolds.filter(
    ({ task, block, fallback }) =>
      (!fallback || providers.length > 0) &&
      (block === undefined || seatAt(seats, block, task, NO_SEATS, NO_SEATS)._tag === "Dispatch"),
  );
  const idleness = idleOf({
    slotInUse: workers.some((worker) => liveAgents(worker) > 0),
    startable: startableIn(plan, landingHolds),
    offered: waitingWork.map(({ id }) => id),
    outOfQuota: new Set(quotaHolds.map(({ task }) => task.id)),
    unresolved: unansweredEntries(queueEntries, waitingWork, epicChains).length,
    noSpare,
    freesAt: () => quotaFreesAt(providers, seats, quotaHolds),
    stopped: modeOf(policy) !== "running",
  });

  return {
    idleness,
    projects: everyProject,
    urls,
    pullRequests,
    workers,
    owned,
    held,
    orphans,
    providers,
    starved: starvedBlocks(pipelines, seats, providers),
    outOfQuota,
    queue: readyOrder,
    yours,
    working: claimedActive,
    unbacked: reviews.unbacked,
    review: reviews.review.map((active): Active => {
      const reviewHold = plan.reviewHolds.get(active.task.id);
      return reviewHold === undefined ? active : { ...active, reviewHold };
    }),
    dispatches: plan.dispatches,
    lands: plan.lands,
    landWaits: plan.landWaits,
    merging: new Set(
      plan.lands.flatMap((land) =>
        land.pullRequest?.reading._tag === "Open" ? [land.task.id] : [],
      ),
    ),
    checks: plan.checks,
    parks,
    // A blocked park whose blocker closed: the store lists the task as ready.
    unblocks: yours.flatMap((task) => {
      const park = onBlocker.has(task.id) ? undefined : unblockedOf(task);
      return park === undefined ? [] : [{ task, park }];
    }),
    pipelines,
    placed,
    epics,
    committed,
    conflicting,
    prunable,
    stale,
    // A task whose dispatch failed is that decision, not whatever its
    // leftover workspace or label would name it — so it is filtered out
    // of the ordinary kinds rather than shown twice. The failures that
    // have no row here yet are read back in `interpret`.
    // A returned task's kept workspace is that decision, not an orphaned one.
    decisions: [
      ...decisionsOf(
        claimedActive.filter(({ task }) => !waiting.has(task.id)),
        reviewingActive,
        owned,
      ).filter(({ task }) => !returnedIds.has(task.id)),
      ...exitGone,
      ...returned,
    ].filter((decision) => !failedIds.has(decision.task.id)),
    policy,
    policyError,
  };
};
