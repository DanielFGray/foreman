import { Effect } from "effect";
import { Settings } from "../config.ts";
import { Fleet, type Worker } from "../fleet.ts";
import { failuresOf, needsYou, type Item, Records } from "../records.ts";
import { type RunEvent, type RunStep, stepOf } from "../run-step.ts";
import { type Seat } from "../ladder.ts";
import { highestFailure, levelOf } from "../ladder.ts";
import { type Pipeline } from "../pipeline.ts";
import { Tracker } from "../tracker.ts";
import { makeAgents } from "./agents.ts";
import type { Climbing } from "./fleet-state.ts";
import { makeReading } from "./reading.ts";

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

    /**
     * Writes the row `event` makes on `task` (`stepOf` in `run-step.ts`), in
     * one transaction, and announces a climb the row made. Answers the step,
     * so the caller's log lines read what was decided.
     */
    const record = (task: Climbing, event: RunEvent, pipeline: Pipeline | undefined) =>
      Effect.gen(function* () {
        const seats = yield* seatsNow;
        const done = stepOf(task, event, {
          ladder: seats.ladder,
          reviewers: seats.reviewers,
          attemptsPerLevel: settings.attemptsPerLevel,
          pipeline,
        });
        yield* records.write(task.id, done.row);
        if (done.climb !== undefined) yield* announceClimb(task, done.climb);
        return done;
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
      Effect.gen(function* () {
        const { attempt, climb } = yield* record(task, event, pipeline);
        if (attempt === undefined) return;
        yield* tracker.log(
          task.id,
          climb !== undefined
            ? `${detail} Returned to the queue one level up — ${attempt.count} attempts at ${attempt.rung}'s level exhausted it.`
            : `${detail} Returned to the queue to try ${attempt.rung}'s level again (attempt ${attempt.count} of ${settings.attemptsPerLevel}).`,
        );
      });

    /**
     * Parks a task whose agent stopped without naming an exit at a block that
     * says `stopped: park`: its runs close `stopped`, it leaves the queue for
     * the operator, and no rung is charged. The step decides the park; this
     * tells the operator.
     */
    const parkStopped = (task: Item, worker: Worker, what: string) =>
      Effect.gen(function* () {
        yield* tracker.log(
          task.id,
          `foreman: ${what}, and its block parks such a task. It is yours now.`,
        );
        yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: ${what}`);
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
     * Takes back the highest failure recorded against a task, at the operator's
     * word.
     *
     * The mirror of `climb`, and the correction for every way a rung gets
     * failed without deserving it — a bug, an OOM, an operator killing a run.
     * One level per press: it clears every failure at the highest failed level,
     * unwriting exactly the charges foreman itself would have written, so the
     * floor drops one level. With nothing recorded there is nothing to take
     * back: the task is already at the bottom of the ladder.
     */
    const descend = (task: Climbing) =>
      Effect.gen(function* () {
        // A parked task stands above the top level, so the step down from it is
        // out of the operator's column and onto the strongest models — which is
        // where the failures it already carries put it. Removing the park is
        // that step; the failures are the next one.
        if (needsYou(task)) return yield* records.unpark(task.id);
        const failures = failuresOf(task);
        const { ladder } = yield* seatsNow;
        const highest = highestFailure(ladder, failures);
        if (highest === undefined) return;
        const level = levelOf(ladder, highest);
        yield* Effect.forEach(
          failures.filter((failure) => levelOf(ladder, failure) === level),
          (failure) => records.clearFailure(task.id, failure),
          { discard: true },
        );
      });


  return {
    record,
    announceClimb,
    retryAttempt,
    parkStopped,
    reviewerStopped,
    descend,
  };
});
