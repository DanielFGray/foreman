import { Effect, Option, Ref, SubscriptionRef } from "effect";
import { type AgentRole, type CloseOptions, labelFor, Fleet } from "../fleet.ts";
import { dispatchable as dispatchableRungs } from "../ladder.ts";
import { Prompts } from "../prompt.ts";
import { agentLog, type DiagnosticIntent, type Item, isOnboarding, Records } from "../records.ts";
import { Paths } from "../paths.ts";
import { updatePolicy } from "../policy-file.ts";
import { setScopeStep } from "../policy.ts";
import { openAgentOf } from "../run-step.ts";
import { isUnderReview, place } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { reviewedBy, sendBackOf } from "../lap.ts";
import { RecordsError } from "../errors.ts";
import { newWorkspace, runningPipeline, workspaceOf } from "./placement.ts";
import { Tracker } from "../tracker.ts";
import { killLogLine, makeAgents, runFor, spawnAs } from "./agents.ts";
import type { Ask, Authored, InterventionTarget, Unreviewed } from "./model.ts";
import type { Climbing } from "./fleet-state.ts";
import { makeDispatch } from "./dispatch.ts";
import { DispatcherState, makeFailures } from "./state.ts";
import { makeIntervention } from "./intervention.ts";
import { makePolicyModule } from "./policy.ts";
import { makeReading } from "./reading.ts";
import { makeRunActions } from "./run-actions.ts";
import { makeWorkspaces } from "./workspaces.ts";

/**
 * The commands a dashboard, the CLI and a coordinator give the dispatcher.
 *
 * Each one reads the world, acts on one row, and wakes the loop so the next
 * reading shows what it changed. They are here rather than in the tick because
 * they are the operator's hand, not the loop's own decision.
 */
export const makeCommands = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const prompts = yield* Prompts;
  const paths = yield* Paths;
  const dispatcherState = yield* DispatcherState;
  const state = dispatcherState.fleet;
  const platform = dispatcherState.platform;
  const dispatchFailures = dispatcherState.dispatchFailures;
  const { commanded } = yield* makePolicyModule;
  const {
    projectFor,
    tipOf,
    baseOf,
    authorBaseOf,
    trunkNameOf,
    briefAgeOf,
    authorWorkspace,
    discardBranch,
    teardown,
    branchCommitted,
  } = yield* makeWorkspaces;
  const { blockFor, handAuthor, handReview, seatFor, dispatchOnboard, onboard } =
    yield* makeDispatch;
  const { record, descend } = yield* makeRunActions;
  const { dispatchDiagnostic, dispatchFormalReview, dispatchContinuation } =
    yield* makeIntervention;
  const { stopAgents } = yield* makeAgents;
  const { clearFailure, recordFailure } = yield* makeFailures;
  const { seatsNow, readWorld } = yield* makeReading;

  return {
    /** Stops a live attempt, records why, and returns the task unchanged to the queue. */
    kill: (target: InterventionTarget, reason: Option.Option<string>) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(target.task.id);
          if (task.status === "done" || task.status === "canceled" || !target.worker) return;
          yield* stopAgents(target.worker);
          yield* records.release(task.id);
          yield* tracker.log(task.id, killLogLine(reason));
          yield* teardown(task);
        }),
      ),

    /**
     * Salvages the uncommitted work in one project, so it can be dispatched
     * to again. Offered for any held project, including one being edited
     * right now: only the operator knows whether they have stepped away.
     */
    onboard: (project: string) =>
      commanded(
        Effect.gen(function* () {
          const found = yield* projectFor(project);
          if (found) yield* onboard(found);
        }),
      ),

    /**
     * Starts a queued task's author now, on the rung the tick would choose or
     * on the dispatchable one named, and answers what it started or why it
     * started nothing. A named rung is the operator's choice for this one
     * dispatch and writes no label, so the task's evidence is unchanged.
     */
    author: (task: Item, rung: Option.Option<string>) =>
      commanded(
        Option.match(rung, {
          onNone: () => handAuthor(task),
          onSome: (name) =>
            Effect.gen(function* () {
              const rungs = dispatchableRungs((yield* seatsNow).ladder);
              const named = rungs.find((candidate) => candidate.name === name);
              if (named) return yield* handAuthor(task, named);
              const names: ReadonlyArray<string> = rungs.map((candidate) => candidate.name);
              return { _tag: "UnknownRung", rung: name, rungs: names } satisfies Authored;
            }),
        }),
      ),

    /**
     * The prompt a role would be sent on this task, rendered against the
     * worktree a fresh dispatch opens. `undefined` when the task is in no
     * managed project, or when a review has no branch to diff yet.
     */
    prompt: (role: AgentRole, id: string) =>
      Effect.gen(function* () {
        const task = yield* records.show(id);
        const project = yield* projectFor(task.project);
        if (!project) return undefined;
        const block = yield* blockFor(task, role);
        if (block === undefined) return undefined;
        const { pipelines } = yield* SubscriptionRef.get(state);
        const workspace = workspaceOf(pipelines, task);
        const worktree =
          newWorkspace(paths.checkouts, workspace, project, task.id) ?? project.directory;
        const base =
          role === "author" ? yield* authorBaseOf(task, project) : yield* baseOf(task, project);
        if (!base) return undefined;
        const trunk = yield* trunkNameOf(task, project);
        return yield* prompts.agent(block, {
          task,
          pipeline: runningPipeline(pipelines, task.project),
          worktree,
          repository: project.directory,
          workspace,
          base,
          trunk,
          verify: project.verify,
          briefAge: yield* briefAgeOf(task, project, trunk),
        });
      }),

    /** Starts a fresh agent on a task whose worker vanished. */
    retry: (task: Item) =>
      commanded(
        Effect.gen(function* () {
          // A dispatch that failed is not a claim: the failure happened
          // before the claim, so the task is still open (or still reviewing,
          // when the review dispatch failed). Retrying clears the failure and
          // dispatches fresh, which claims it on the way; a failed retry
          // starts a new tally instead of restoring the previous one. The
          // threshold, not mere presence, is the test: a task can carry a
          // single remembered failure and still be claimed, and that is an
          // author to retry, not a dispatch to re-attempt.
          if (((yield* Ref.get(dispatchFailures)).get(task.id)?.count ?? 0) >= 2) {
            yield* clearFailure(task.id);
            if (isOnboarding(task)) {
              const project = yield* projectFor(task.project);
              if (project) {
                yield* dispatchOnboard(task, project).pipe(
                  Effect.catch((error) => recordFailure(task.id, error)),
                );
              }
              return;
            }
            const pipeline = runningPipeline(
              (yield* SubscriptionRef.get(state)).pipelines,
              task.project,
            );
            const atReview =
              pipeline !== undefined && isUnderReview(place(pipeline, factsOf(task, pipeline)));
            return yield* (atReview ? handReview(task) : handAuthor(task)).pipe(
              Effect.catch((error) => recordFailure(task.id, error)),
            );
          }

          {
            const pipeline = runningPipeline(
              (yield* SubscriptionRef.get(state)).pipelines,
              task.project,
            );
            if (pipeline !== undefined && isUnderReview(place(pipeline, factsOf(task, pipeline)))) {
              return yield* handReview(task);
            }
          }

          // A salvage run that stopped is retried as a salvage run. Sending an
          // author into a worktree would show it a copy of the last commit,
          // which is precisely the state that has none of the work in it.
          if (isOnboarding(task)) {
            const project = yield* projectFor(task.project);
            if (project) yield* dispatchOnboard(task, project);
            return;
          }

          const project = yield* projectFor(task.project);
          if (!project) return;
          const block = yield* blockFor(task, "author");
          if (block === undefined) return;
          const seats = yield* seatsNow;
          const choice = yield* seatFor(task, block, seats);
          if (choice._tag !== "Dispatch") return;
          const rung = choice.seat;
          // The workspace may be gone — the pane that was its only one closed
          // by hand. `fleet.open` resolves to the worktree git still has, so
          // a retry re-adopts the same directory with its edits instead of
          // losing them.
          const { worker, prompt } = yield* authorWorkspace(task, project, block);
          const agent = yield* fleet.spawn(worker, spawnAs(rung, prompt, "author"));
          // The vanished author's run is still open; the new author starts a new lap.
          yield* record(
            task,
            { _tag: "AuthorReplaced", run: runFor(task, rung, block) },
            undefined,
          );
          yield* tracker.log(task.id, agentLog("author", rung, agent));
        }),
      ),

    /** Hands a task back to the queue and takes its workspace down. */
    release: (task: Item) =>
      commanded(
        Effect.gen(function* () {
          yield* records.release(task.id);
          yield* teardown(task);
        }),
      ),

    /**
     * Drops the branch a landing handed back, so the task's next author
     * starts from the current trunk. The task stays open at its rung: with
     * its branch gone the approval binds nothing, so it is plain queued work.
     */
    requeueFresh: (task: Item) =>
      commanded(
        discardBranch(task).pipe(
          Effect.andThen(
            tracker.log(
              task.id,
              `foreman: deleted ${labelFor(task.id)} and its worktree at the operator's word; the next author starts from the current trunk.`,
            ),
          ),
        ),
      ),

    /** Drops the branch a landing handed back, and cancels the task. */
    cancel: (task: Item) =>
      commanded(
        discardBranch(task).pipe(
          Effect.andThen(
            tracker.log(
              task.id,
              `foreman: deleted ${labelFor(task.id)} and its worktree, and canceled the task, at the operator's word.`,
            ),
          ),
          Effect.andThen(tracker.cancel(task.id)),
        ),
      ),

    /**
     * Takes down a workspace whose task nothing owns.
     *
     * The orphaned-workspace decision is residue from a failed dispatch: the
     * task is neither claimed nor under review, so closing the workspace is
     * the whole answer. Releasing instead would reopen a done or canceled
     * task, and the branch survives either way — the sweep prunes a merged
     * one and the unreviewed column shows the rest.
     *
     * Named by the workspace rather than the task, because a workspace whose
     * task the store has deleted is closed the same way and has no task to
     * name it by.
     */
    close: (workspace: CloseOptions) => commanded(fleet.close(workspace)),

    /** Closes a queued task without creating a workspace or landing code. */
    complete: (task: Item, reason: string) =>
      commanded(
        tracker
          .log(task.id, `foreman: marked done from queue: ${reason}`)
          .pipe(Effect.andThen(record(task, { _tag: "Landed" }, undefined))),
      ),

    diagnose: (target: InterventionTarget, intent: DiagnosticIntent, rung: string) =>
      commanded(dispatchDiagnostic(target, intent, rung)),

    reviewIntervention: (target: InterventionTarget, diagnosticRung: string | undefined) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(target.task.id);
          if (yield* branchCommitted(task)) return yield* dispatchFormalReview(target);
          if (diagnosticRung) yield* dispatchDiagnostic(target, "review", diagnosticRung);
        }),
      ),

    continueAt: (target: InterventionTarget, rung: string) =>
      commanded(dispatchContinuation(target, rung)),

    /** Moves a task one rung up the ladder for its next dispatch. */
    climb: (task: Climbing) => commanded(record(task, { _tag: "Climbed" }, undefined)),

    /** Moves a task one rung down the ladder, correcting an unearned climb. */
    descend: (task: Climbing) => commanded(descend(task)),

    /**
     * Ends an open review run no reviewer is behind, at the operator's
     * word.
     *
     * The world records whether a reviewer was dispatched, not whether that
     * reviewer is still alive, so only the operator can say the run is
     * stale — the dashboard offers this exactly where the workspace is gone
     * and the task is open. An open review run on an open task is as stale
     * as the reviewer behind it: nothing is awaiting landing, and the task
     * is going to change hands. Liveness is the view's call; the run is
     * re-checked here only so an already-ended snapshot ends nothing.
     *
     * It ends `released`, not `stopped`: a reviewer that vanished says
     * nothing about whether its rung can read the diff, so the rung stays
     * open to review it again.
     */
    unassign: (task: Climbing) =>
      commanded(
        Effect.gen(function* () {
          if (reviewedBy(task) === undefined) return;
          yield* records.endReview(task.id, "released");
        }),
      ),

    /**
     * Names the exit that ends the task's open agent run (`foreman exit`).
     *
     * The name must be one the block of that run declares; otherwise nothing
     * is written and the answer lists the declared names. The exit records
     * the task's tip as its route reads it (the branch tip, or the checkout's
     * HEAD on a direct route), so a correction round needs no special case:
     * the reviewer names its exit after the round, on the tip the round left. The
     * status move is the one the exit's wire implies: a return to the queue
     * reopens the task, and settle releases it; a wire to another block leaves
     * the status alone — the task stays `in_progress` and placement reads the
     * step from the exit. The notes are stored on the run and replace any the
     * run's earlier exit carried.
     *
     * An agent names its role, and its exit lands only on the open run of that
     * role: while a reviewer's run is open, the author's pane answering a
     * correction round has no run of its own, and an exit it names must not
     * end the reviewer's.
     */
    exit: (id: string, name: string, notes: Option.Option<string>, role?: AgentRole) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(id);
          yield* readWorld;
          const pipeline = runningPipeline(
            (yield* SubscriptionRef.get(state)).pipelines,
            task.project,
          );
          const open = openAgentOf(pipeline, task);
          if (open === undefined || (role !== undefined && role !== open.run.role)) {
            return { _tag: "NoRun" } as const;
          }
          const { block } = open;
          const exit = block.exits.find((candidate) => candidate.name === name);
          if (exit === undefined) {
            return {
              _tag: "Undeclared",
              block: block.id,
              declared: block.exits.map((candidate) => candidate.name),
            } as const;
          }
          const project = yield* projectFor(task.project);
          const commit = project ? yield* tipOf(task, project) : undefined;
          yield* record(task, { _tag: "ExitNamed", exit: exit.id, commit, notes }, pipeline);
          return { _tag: "Named", block: block.id, commit } as const;
        }),
      ),

    /**
     * Answers an ask with the task's own mode: the step it holds, on that one
     * task, set to `on`. The next tick takes the step as it would for any task
     * whose own mode is `on`, and the task stays under the mode until the
     * dispatcher drops the scope after the task closes.
     */
    approve: (ask: Ask) =>
      commanded(
        updatePolicy(paths.policy, (policy) =>
          setScopeStep(policy, ask.task.id, ask.step, "on"),
        ).pipe(Effect.provideContext(platform), Effect.asVoid),
      ),
    /**
     * Sends a task waiting at a gate back to its author, with the operator's
     * notes as the findings the author reads in `foreman show`. The step is the
     * one a reviewer's returning exit makes (`SentBack` in `run-step.ts`); the
     * task's drawing says which exit that is (`sendBackOf`), and it is read
     * again here because the ask may be a tick old.
     */
    reject: (ask: Ask, notes: string) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(ask.task.id);
          yield* readWorld;
          const pipeline = runningPipeline(
            (yield* SubscriptionRef.get(state)).pipelines,
            task.project,
          );
          const back = pipeline && sendBackOf(task, pipeline);
          const project = yield* projectFor(task.project);
          const commit = project ? yield* tipOf(task, project) : undefined;
          if (back === undefined || commit === undefined) {
            return yield* new RecordsError({
              command: "reject",
              detail: `${task.id} has no review to send it back through`,
            });
          }
          yield* record(
            task,
            {
              _tag: "SentBack",
              verdict: {
                project: task.project,
                task: task.id,
                slice: task.title,
                node: back.node,
                ending: back.exit.id,
                commit,
                notes,
              },
            },
            pipeline,
          );
          yield* tracker.log(task.id, `foreman: the operator sent ${task.id} back: ${notes}`);
        }),
      ),

    /**
     * Puts an unread branch back in the pipeline. Claiming a done or canceled
     * task starts it again; placement then stands it where its exits lead,
     * and the next tick's fill dispatches there. Writing a claim rather than
     * spawning here is what keeps reviews ahead of new work.
     *
     * A branch whose task is gone is skipped: it has no id to dispatch
     * against, so it stays on the list until a person deals with it.
     */
    adopt: (branch: Unreviewed) =>
      commanded(
        branch.status === undefined
          ? Effect.void
          : tracker.claim(branch.task).pipe(
              Effect.andThen(
                tracker.log(
                  branch.task,
                  `foreman: ${branch.branch} holds commits ${branch.project} never took, and nothing was going to read them. Claimed so its step can decide whether they are worth landing.`,
                ),
              ),
              Effect.catch((error) =>
                Effect.logWarning(`adopting ${branch.task} failed: ${error}`),
              ),
            ),
      ),
  };
});
