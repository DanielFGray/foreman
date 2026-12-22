import { Effect, Option } from "effect";
import { Settings } from "../config.ts";
import { Fleet, type Worker } from "../fleet.ts";
import { countOf, failuresOf, needsYou, type Item, Records, SIZE } from "../records.ts";
import { type RunEvent, type RunStep, stepOf } from "../run-step.ts";
import { authorFor, highestFailure, levelOf } from "../ladder.ts";
import { type Pipeline } from "../pipeline.ts";
import { Tracker } from "../tracker.ts";
import { makeAgents } from "./agents.ts";
import type { Climbing } from "./fleet-state.ts";
import { makeReading } from "./reading.ts";
import { makeWorkspaces } from "./workspaces.ts";

/**
 * What a stopped or finished agent leaves behind.
 *
 * Every write here is one step's row in the task store plus the line that
 * tells the operator what it meant. The rung a row charges, and the climb it
 * makes, are decided by `stepOf`; this module only routes the result.
 */
export const makeRunActions = Effect.gen(function* () {
  const settings = yield* Settings;
  const fleet = yield* Fleet;
  const tracker = yield* Tracker;
  const records = yield* Records;
  const { seatsNow } = yield* makeReading;
  const { stopAgents } = yield* makeAgents;
  const { projectFor, rangeOf } = yield* makeWorkspaces;

  /**
   * Writes the row `event` makes on `task` (`stepOf` in `run-step.ts`), in
   * one transaction, and announces a climb the row made. Answers the step,
   * so the caller's log lines read what was decided.
   *
   * A row that closes an author run closes it with the commits that run
   * wrote, whatever ended it (a vanished pane, a stop, a wall, a requeue), so
   * the next author on a kept branch does not claim them. The events that name
   * a tip (an exit, a review start, a handoff) carry their own range.
   */
  const record = (task: Climbing, event: RunEvent, pipeline: Pipeline | undefined) =>
    Effect.gen(function* () {
      const seats = yield* seatsNow;
      const stepped = stepOf(task, event, {
        ladder: seats.ladder,
        reviewers: seats.reviewers,
        attemptsPerLevel: settings.attemptsPerLevel,
        pipeline,
      });
      const done = yield* withRange(task, stepped);
      yield* records.write(task, done.row);
      if (done.climb !== undefined) yield* announceClimb(task, done.climb);
      return done;
    });

  /** `step` with the range of the open author run it closes, when it names none. */
  const withRange = (task: Climbing, step: RunStep) =>
    Effect.gen(function* () {
      const { close } = step.row;
      if (close?.author === undefined || close.range !== undefined) return step;
      if (!task.runs.some((run) => run.open && run.role === "author")) return step;
      const project = yield* projectFor(task.project);
      const item = yield* records.lookup(task.id);
      const range =
        project && Option.isSome(item) ? yield* rangeOf(item.value, project) : undefined;
      return range === undefined
        ? step
        : { ...step, row: { ...step.row, close: { ...close, range } } };
    });

  /**
   * Says what a climb left. With every configured rung failed the task is
   * the operator's: one the best model could not finish should stop, not
   * cycle. Silence there would mean waiting forever, so it is announced like
   * any other worker that needs somebody. A rung that is merely walled is not
   * exhaustion — the account resets and the fleet carries on — so the
   * account is left out of this reading.
   */
  const announceClimb = (task: Climbing, climbed: NonNullable<RunStep["climb"]>) =>
    Effect.gen(function* () {
      const { failed, next } = climbed;
      // The durable write, not a stopped attempt: this annotation records
      // exactly the evidence the ladder acted on.
      yield* Effect.annotateCurrentSpan({
        escalation: "true",
        "rung.failed": failed,
        "rung.next": next._tag === "Dispatch" ? next.rung.name : next._tag,
      });
      if (next._tag === "Yours") {
        yield* tracker.log(
          task.id,
          `foreman: every rung of the ladder has been tried on ${task.id}. It is yours now — write the decision into this task, then run \`foreman descend ${task.id}\` to take back the charges at its highest failed level and put it back in the queue.`,
        );
        yield* fleet.notify("Needs a decision", `${task.id} ${task.title}`);
      }
    });

  /**
   * Routes an agent that stopped without finishing, which has said nothing
   * about its rung: the step retries the rung until it is spent (see
   * `retry` in `run-step.ts`), and this logs which. A usage wall is not
   * routed here at all (see `handOffWall`). A reviewer rejecting the work is
   * a judgement and never passes through here.
   */
  const retryAttempt = (
    task: Climbing,
    detail: string,
    event: Extract<RunEvent, { _tag: "Stalled" | "Stopped" }>,
    pipeline: Pipeline | undefined,
  ) =>
    record(task, event, pipeline).pipe(
      Effect.flatMap((stepped) => sayAttempt(task, detail, stepped)),
    );

  /** Logs which way a retry went: the same level again, or one level up. */
  const sayAttempt = (task: Climbing, detail: string, { attempt, climb }: RunStep) =>
    attempt === undefined
      ? Effect.void
      : tracker.log(
          task.id,
          climb !== undefined
            ? `${detail} Returned to the queue one level up — ${attempt.count} attempts at ${attempt.rung}'s level exhausted it.`
            : `${detail} Returned to the queue to try ${attempt.rung}'s level again (attempt ${attempt.count} of ${settings.attemptsPerLevel}).`,
        );

  /**
   * Parks a task whose agent stopped without naming an exit, where the step
   * parked it (`stalled` in `run-step.ts`): its runs close `stopped`, it
   * leaves the queue for the operator, and no rung is charged. The step
   * decides the park and its reason; this tells the operator.
   */
  const parkStopped = (task: Item, worker: Worker | undefined, park: string) =>
    Effect.gen(function* () {
      yield* tracker.log(task.id, `foreman: ${park}. It is yours now.`);
      yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: ${park}`);
      yield* stopAgents(worker);
    });

  /**
   * Hands a task to the next reviewer after one stopped without a verdict,
   * or parks it when no rung is left (`reviewerStop` in `run-step.ts`), and
   * says which.
   */
  const reviewerStopped = (task: Item, worker: Worker, reviewer: RunStep["reviewer"]) =>
    Effect.gen(function* () {
      const ran = reviewer?.ran ?? "the reviewer";
      if (reviewer?.next === undefined) {
        yield* tracker.log(
          task.id,
          `foreman: reviewer ${ran} stopped without a verdict, and no rung above it is left to read ${task.id}. It is yours now.`,
        );
        yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: no reviewer left`);
      } else {
        yield* tracker.log(
          task.id,
          `foreman: reviewer ${ran} ${reviewer.said ? "approved a commit the branch has moved past" : "stopped without a verdict"}. ${task.id} stays in review; the next reviewer is ${reviewer.next.name}.`,
        );
      }
      yield* stopAgents(worker);
    });

  /**
   * Takes back what keeps a task out of the queue, at the operator's word.
   *
   * The mirror of `climb`, and the correction for every way a rung gets
   * failed without deserving it — a bug, an OOM, an operator killing a run.
   * A park is removed first. A task also stays the operator's while its
   * charges fail every rung, so when the ladder still reads exhausted after
   * the park is gone, the same call forgives the charges at the highest failed
   * level: the task is dispatchable when it returns. Without a park, one level
   * per call: it clears every failure at the highest failed level, unwriting
   * exactly the charges foreman itself would have written, so the floor drops
   * one level. With nothing recorded there is nothing to take back.
   */
  const descend = (task: Climbing) =>
    Effect.gen(function* () {
      const { ladder } = yield* seatsNow;
      const failures = failuresOf(task);
      const unparked = needsYou(task);
      if (unparked) yield* records.unpark(task.id);
      if (unparked && authorFor(ladder, failures, countOf(task, SIZE))._tag !== "Yours") {
        return yield* tracker.log(task.id, `foreman: descend took back the park on ${task.id}.`);
      }
      const highest = highestFailure(ladder, failures);
      if (highest === undefined) {
        if (unparked)
          yield* tracker.log(task.id, `foreman: descend took back the park on ${task.id}.`);
        return;
      }
      const level = levelOf(ladder, highest);
      const forgiven = failures.filter((failure) => levelOf(ladder, failure) === level);
      yield* Effect.forEach(forgiven, (failure) => records.clearFailure(task.id, failure), {
        discard: true,
      });
      yield* tracker.log(
        task.id,
        `foreman: descend took back ${unparked ? "the park and " : ""}the charges on ${forgiven.join(", ")} (level ${level}) from ${task.id}.`,
      );
    });

  return {
    record,
    announceClimb,
    retryAttempt,
    sayAttempt,
    parkStopped,
    reviewerStopped,
    descend,
  };
});
