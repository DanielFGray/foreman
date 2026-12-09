import { type PerRole, seatAt } from "../agent-rung.ts";
import { authoredBy, routedRung, sendBackOf } from "../lap.ts";
import { labelFor } from "../fleet.ts";
import { place } from "../pipeline.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import type { Item } from "../records.ts";
import { admit, permit, type Permit } from "../policy.ts";
import type { Seats } from "../reviewers.ts";
import { stepOf as pullRequestStep } from "../pull-request-landing.ts";
import { factsOf } from "../pipeline-facts.ts";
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
  Ask,
  DispatchState,
  Held,
  Park,
  Plan,
  PlannedCheck,
  PlannedDispatch,
  PlannedLanding,
} from "./model.ts";
export const planFrom = (
  current: DispatchState,
  failed: ReadonlySet<string> = new Set(),
  stale: ReadonlySet<string> = new Set(),
): Plan => {
  let free = freeSlots(current);
  let authorAsks = 0;
  const running = runningAt(current.placed);

  const dispatches: Array<PlannedDispatch> = [];
  const lands: Array<PlannedLanding> = [];
  const checks: Array<PlannedCheck> = [];
  const asks: Array<Ask> = [];
  // Admissions planned in this pass count against a grant's `remaining` at
  // once, so one pass cannot admit more tasks than the grant allows. Only a
  // step that is taken admits: a task passed over for want of a slot leaves
  // the grant whole for the next tick.
  let policy = current.policy;
  // A busy hold is one task's own workspace, so it holds every task but that one.
  // A dispatch planned into a free checkout takes it at once, so one pass
  // cannot send two tasks there (rule 2 of docs/workspace-blocks.md).
  const taken = new Map<string, string>();
  const holder = (task: Item) => (entry: Held) =>
    entry.project === task.project && entry.branch === labelFor(task.id);
  // The `dirty` hold is the view of the changes that gate the start, so the
  // gate reads `changes` and not that row. Holds with reason `dirty` are not
  // read here: landings answer a dirty tree per path in `merge`, and a worktree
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
  const admitting = (given: Permit, task: string) => {
    if (given._tag === "Granted" && given.admits) policy = admit(policy, given.scope, task);
  };

  const candidates = [
    ...current.review,
    ...current.queue.map((task) => ({ task, worker: undefined })),
  ].flatMap(({ task, worker }) => {
    const pipeline = runningPipeline(current.pipelines, task.project);
    if (pipeline === undefined) return [];
    const placement = place(pipeline, factsOf(task, pipeline));
    return placement._tag === "At" && placement.state === "waiting"
      ? [{ task, worker, pipeline, placement }]
      : [];
  });
  // A stable sort, so tasks the same distance from the end keep their order.
  candidates.sort((first, second) => first.placement.ahead - second.placement.ahead);

  for (const { task, worker, pipeline, placement } of candidates) {
    const { node } = placement;
    if ((node.kind === "land" || node.kind === "done") && !readyToLand(pipeline, task, worker)) {
      continue;
    }
    // A landing moves the operator's branch, which a task working there holds.
    if ((node.kind === "land" || node.kind === "done") && held(task)) continue;
    if (node.kind === "agent") {
      if (held(task) || !enters(task)) continue;
      if (failed.has(task.id) || stale.has(task.id) || current.outOfQuota.has(task.id)) continue;
      if (worker && isBusy(worker)) continue;
    }
    // A check runs on the branch tip, so a live pane that can still commit
    // waits for its turn to end, as it does at a landing.
    if (node.kind === "command" && (held(task) || (worker && isBusy(worker)))) continue;

    // A pull-request landing takes the step its PR calls for. Publish answers
    // to the publish gates and the merge to the others, because either can be
    // on while the other is not. The steps with one right answer take no gate,
    // so a task the operator merged on GitHub completes with land `off`.
    if (node.kind === "land" && node.how === "pull-request") {
      const reading = current.pullRequests.get(task.id);
      if (reading === undefined || reading._tag === "Unreadable") continue;
      if (policy.paused || policy.projects[task.project]?.paused) continue;
      const step = pullRequestStep(reading);
      if (step === undefined) {
        lands.push({
          task,
          worker,
          permits: [],
          block: node,
          pullRequest: { reading, merge: false },
        });
        continue;
      }
      const gates = placement.gates
        .filter((gate) => (gate.step === "publish") === (step === "publish"))
        .map((gate) => ({
          step: gate.step,
          given: permit(policy, current.scopes, task, gate.step),
        }));
      const denied = gates.some(({ given }) => given._tag === "Denied");
      const asking = denied ? undefined : gates.find(({ given }) => given._tag === "Ask");
      if (asking !== undefined) {
        asks.push({
          task,
          step: asking.step,
          rung: routedRung(task),
          sendBack: sendBackOf(task, pipeline),
        });
      }
      const merge = !denied && asking === undefined;
      // An open PR still takes its review post, and its conflicts and failed
      // checks still return the task, while the merge waits for the operator.
      if (step === "publish" && !merge) continue;
      const permits = merge ? gates.map(({ given }) => given) : [];
      for (const given of permits) admitting(given, task.id);
      lands.push({ task, worker, permits, block: node, pullRequest: { reading, merge } });
      continue;
    }

    // Every gate on the route must permit the step. A gate on `ask` holds the
    // task for one approval of its own step; once approved, a later reading
    // asks about the next gate.
    const gates = placement.gates.map((gate) => ({
      step: gate.step,
      given: permit(policy, current.scopes, task, gate.step),
    }));
    if (gates.some(({ given }) => given._tag === "Denied")) continue;
    const asking = gates.find(({ given }) => given._tag === "Ask");
    if (asking !== undefined) {
      if (asking.step === "author") {
        if (authorAsks >= current.policy.slots) continue;
        authorAsks += 1;
      }
      asks.push({
        task,
        step: asking.step,
        rung:
          node.kind === "land" || node.kind === "done"
            ? routedRung(task)
            : node.kind === "agent" && node.role === "review"
              ? authoredBy(task)
              : undefined,
        sendBack: sendBackOf(task, pipeline),
      });
      continue;
    }

    const permits = gates.map(({ given }) => given);
    if (node.kind === "land" || node.kind === "done") {
      for (const given of permits) admitting(given, task.id);
      lands.push({ task, worker, permits, block: node, pullRequest: undefined });
    } else if (node.kind === "command") {
      for (const given of permits) admitting(given, task.id);
      checks.push({ task, permits, block: node });
    } else if (free > 0 && running.roomAt(task.project, node)) {
      for (const given of permits) admitting(given, task.id);
      free -= 1;
      running.add(task.project, node);
      if (intoCheckout(current.pipelines, task)) taken.set(task.project, task.id);
      dispatches.push({ role: node.role, task, permits, block: node });
    }
  }

  return { dispatches, lands, checks, asks };
};

/**
 * What a reading offers the plan: the reviews and the claimed tasks waiting
 * at an agent block, the queue, and what holds a task back from a dispatch.
 *
 * A task waiting at an agent block runs on the seat that block takes: a rung
 * for an author, a reviewer for a review. The dispatch resolves the seat the same way from the same reading, so the plan
 * cannot pass over a task the dispatch would have found an agent for, nor the
 * reverse. A rung on a spent account (`walled`) holds the task back
 * (`outOfQuota`); a block with no rung left for it parks it, as a park block
 * does. A parked task is in neither `queue` nor `review`.
 */
export const candidatesFrom = (reading: {
  readonly claimed: ReadonlyArray<Active>;
  readonly reviewing: ReadonlyArray<Active>;
  /** The ranked queue. */
  readonly queue: ReadonlyArray<Item>;
  /** The tasks whose author wrote something. */
  readonly committed: ReadonlySet<string>;
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  readonly seats: Seats;
  readonly walled: PerRole<ReadonlySet<string>>;
  /** The seats on an over-pace account: passed over while another seat can take the task. */
  readonly paced?: PerRole<ReadonlySet<string>>;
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
  ];
  const rungs = candidates.flatMap(({ task, worker }) => {
    const block = waitingAt(pipelines, task);
    if (block === undefined) return [];
    return [
      {
        task,
        worker,
        role: block.role,
        rung: seatAt(
          reading.seats,
          block,
          task,
          reading.walled,
          undefined,
          undefined,
          reading.paced,
        ),
      },
    ];
  });
  const outOfQuota = new Set(
    rungs.filter(({ rung }) => rung._tag === "Waiting").map(({ task }) => task.id),
  );
  const parks: ReadonlyArray<Park> = [
    ...candidates.flatMap(({ task, worker }) => {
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
  return {
    reviews,
    outOfQuota,
    parks,
    queue: reading.queue.filter((task) => !parked.has(task.id)),
    // Continuing claimed authors sit with reviews so they keep ahead of the
    // queue, as a returned task did when its status was `reviewing`.
    review: [...reviews.review, ...continuing].filter(({ task }) => !parked.has(task.id)),
  };
};

/** Where the task stands in its project's pipeline. A task in a stopped project is placed nowhere, and takes no step. */
