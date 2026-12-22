import { Effect, SubscriptionRef } from "effect";
import { Fleet } from "../fleet.ts";
import { type Rung } from "../ladder.ts";
import { Prompts } from "../prompt.ts";
import { type DiagnosticIntent, type Item, Records, failuresOf } from "../records.ts";
import { Tracker } from "../tracker.ts";
import { reviewedBy } from "../lap.ts";
import { Refused } from "../errors.ts";
import { instrumentRun, makeAgents, spawnAs } from "./agents.ts";
import { makeDispatch } from "./dispatch.ts";
import { type InterventionTarget } from "./model.ts";
import { makeReading } from "./reading.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { freeSlots, liveAgents, noFreeSlot } from "./placement.ts";
import { DispatcherState } from "./state.ts";

/**
 * The operator's hand on a task: a diagnostic run, a formal re-review, or a
 * continuation on a named rung.
 *
 * Each is an ordinary dispatch with its floor adjusted, so the same seat
 * choice, workspace and run recording apply. Nothing here invents a new path.
 */
export const makeIntervention = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const prompts = yield* Prompts;
  const { seatsNow } = yield* makeReading;
  const state = (yield* DispatcherState).fleet;
  const { projectFor, workspaceFor, holdsIntervenableWork } = yield* makeWorkspaces;
  const { stopAgents } = yield* makeAgents;
  const { handAuthor, handReview } = yield* makeDispatch;

  /**
   * An intervention is the operator's answer to a park. A task that stays
   * parked reads as the operator's, so the exit of the run the intervention
   * started is never acted on and its agent keeps its fleet slot.
   */
  const takeBackPark = (task: Item) =>
    task.parked === undefined ? Effect.void : records.unpark(task.id).pipe(Effect.asVoid);

  /** An intervention replaces this task's panes before it starts its next agent. */
  const requireSlot = (target: InterventionTarget) =>
    Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(state);
      if (target.worker && liveAgents(target.worker) > 0) return;
      if (freeSlots(current) <= 0) return yield* new Refused({ detail: noFreeSlot(current) });
    });

  const dispatchDiagnostic = (
    target: InterventionTarget,
    intent: DiagnosticIntent,
    rungName: string,
  ) =>
    Effect.gen(function* () {
      const task = yield* records.show(target.task.id);
      if (task.status === "done" || task.status === "canceled") return;
      yield* requireSlot(target);
      const project = yield* projectFor(task.project);
      const seats = yield* seatsNow;
      const rung = seats.ladder.find((candidate) => candidate.name === rungName);
      if (!project || !rung || !(yield* holdsIntervenableWork(task, target.worker))) return;

      yield* stopAgents(target.worker);
      yield* records.release(task.id);
      yield* records.markDiagnostic(task.id, intent);
      yield* Effect.gen(function* () {
        const worker = yield* workspaceFor(task, project);
        const prompt = yield* prompts.diagnose(task, worker.directory, project.directory, intent);
        yield* tracker.claim(task.id);
        const agent = yield* instrumentRun(
          task,
          rung,
          "author",
          seats.ladder,
          fleet.spawn(worker, spawnAs(rung, prompt, "author")),
        );
        yield* tracker.log(
          task.id,
          `foreman: diagnostic ${intent} assigned to ${rung.name} (${agent.model ?? rung.model ?? rung.harness})`,
        );
        yield* Effect.logInfo(`${intent} intervention on ${task.id} with ${rung.name}`);
        yield* takeBackPark(task);
      }).pipe(
        Effect.onError(() =>
          records
            .clearDiagnostic(task.id)
            .pipe(Effect.andThen(records.release(task.id)), Effect.ignore),
        ),
      );
    });

  const dispatchFormalReview = (target: InterventionTarget) =>
    Effect.gen(function* () {
      const task = yield* records.show(target.task.id);
      if (task.status === "done" || task.status === "canceled") return;
      yield* requireSlot(target);
      yield* stopAgents(target.worker);
      if (reviewedBy(task) !== undefined) yield* records.endReview(task.id, "released");
      if (task.status !== "in_progress") yield* tracker.claim(task.id);
      yield* handReview(yield* records.show(task.id));
      yield* takeBackPark(task);
    });

  /**
   * Records every rung of every level below a chosen rung's level as having
   * failed, which is what the operator saying "carry on from here" means.
   *
   * A task never names the rung that runs next, so the floor is what keeps
   * the next author from dropping below the chosen level.
   */
  const raiseFloor = (task: Item, rung: Rung) =>
    Effect.gen(function* () {
      const { ladder } = yield* seatsNow;
      const already = new Set(failuresOf(task));
      const beneath = ladder.filter(
        (lower) => lower.level < rung.level && !already.has(lower.name),
      );
      yield* Effect.forEach(beneath, (lower) => records.markFailure(task.id, lower.name), {
        discard: true,
      });
    });

  /**
   * Resumes a task on the rung the operator named, with the floor raised to
   * its level. The named rung runs it, as `foreman dispatch --rung` does: a
   * peer in its level is not the operator's choice.
   */
  const dispatchContinuation = (target: InterventionTarget, rungName: string) =>
    Effect.gen(function* () {
      const task = yield* records.show(target.task.id);
      if (task.status === "done" || task.status === "canceled") return;
      yield* requireSlot(target);
      const rung = (yield* seatsNow).ladder.find((candidate) => candidate.name === rungName);
      if (!rung) return;
      yield* stopAgents(target.worker);
      yield* records.clearDiagnostic(task.id);
      yield* records.release(task.id);
      yield* raiseFloor(task, rung);
      const started = yield* handAuthor(yield* records.show(task.id), rung);
      if (started._tag === "Started") yield* takeBackPark(task);
    });

  return { dispatchDiagnostic, dispatchFormalReview, raiseFloor, dispatchContinuation };
});
