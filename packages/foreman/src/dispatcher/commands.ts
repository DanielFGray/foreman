import {
  protectedFingerprint,
  protectedHoldOf,
  PROTECTION_VERDICT,
  RETURNED_PROTECTION,
  type ProtectionDecision,
} from "../protected-hold.ts";
import { Refused } from "../errors.ts";
import { Effect, Option, SubscriptionRef } from "effect";
import { type AgentRole, type CloseOptions, labelFor, Fleet } from "../fleet.ts";
import { dispatchable as dispatchableRungs } from "../ladder.ts";
import { Prompts, roundPrompt } from "../prompt.ts";
import { agentLog, type DiagnosticIntent, type Item, isOnboarding, Records } from "../records.ts";
import { Paths } from "../paths.ts";
import { openAgentOf } from "../run-step.ts";
import { refusalOf } from "../run-fence.ts";
import { handsOn, isUnderReview, place } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { isRound, lapAuthor, MAX_ROUNDS, reviewedBy, roundsOf } from "../lap.ts";
import { blockedReasonOf } from "tasks";
import { freeSlots, isLive, newWorkspace, runningPipeline, workspaceOf } from "./placement.ts";
import { Tracker } from "../tracker.ts";
import {
  freshSession,
  killLogLine,
  makeAgents,
  openRunStarted,
  runFor,
  spawnAs,
} from "./agents.ts";
import type { Authored, InterventionTarget, Unreviewed } from "./model.ts";
import type { Climbing } from "./fleet-state.ts";
import { makeDispatch } from "./dispatch.ts";
import { DispatcherState, makeFailures } from "./state.ts";
import { makeIntervention } from "./intervention.ts";
import { makePolicyModule } from "./policy.ts";
import { makeReading } from "./reading.ts";
import { makeRunActions } from "./run-actions.ts";
import { makeSubmit } from "./submit.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { makeDecisionAnswers } from "./decision-answers.ts";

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
  const decisionAnswers = yield* makeDecisionAnswers;
  const { commanded } = yield* makePolicyModule;
  const { clearFailure } = yield* makeFailures;
  const {
    projectFor,
    tipOf,
    baseOf,
    rangeOf,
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
  const { seatsNow, readWorld } = yield* makeReading;

  const submit = yield* makeSubmit;

  return {
    submit: (...args: Parameters<typeof submit>) => commanded(submit(...args)),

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
          newWorkspace(paths.worktrees, workspace, project, task.id) ?? project.directory;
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

    /**
     * Sends the lap's author one correction round: a run of its own, in a new
     * terminal that resumes the author's harness session. A harness whose
     * session could not be found starts fresh and is told to read the
     * worktree and the task log. The reviewer's run stays open, unless the
     * fleet is full: then the round takes the reviewer's slot. The round's
     * exit, stall, wall or vanish is judged as any author run's.
     */
    correct: (id: string, findings: string) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(id);
          if (reviewedBy(task) === undefined) return { _tag: "NoReview" } as const;
          if (roundsOf(task) >= MAX_ROUNDS) return { _tag: "Limit", max: MAX_ROUNDS } as const;
          const { current } = yield* readWorld;
          const first = Option.getOrUndefined(lapAuthor(task));
          const pipeline = runningPipeline(current.pipelines, task.project);
          // One round at a time: a second author terminal would edit over the first.
          if (openAgentOf(pipeline, task, "author") !== undefined) {
            return { _tag: "RoundOpen" } as const;
          }
          const worker = current.workers.find((candidate) => candidate.task === id);
          // With no free slot the round takes the reviewer's slot: the reviewer
          // ends here and a fresh review follows the round. Refused only when
          // the reviewer holds no slot to give.
          const reviewer = worker?.roles.get("review");
          const reviewerLive = reviewer !== undefined && isLive(reviewer);
          const fullFleet = freeSlots(current) <= 0;
          if (fullFleet && !reviewerLive) return { _tag: "Full" } as const;
          const block = pipeline?.nodes.find(
            (node) => first !== undefined && Option.contains(first.node, node.id),
          );
          const seats = yield* seatsNow;
          const rung = seats.ladder.find(
            (candidate) => first !== undefined && Option.contains(first.rung, candidate.name),
          );
          if (
            first === undefined ||
            block?.kind !== "agent" ||
            rung === undefined ||
            worker === undefined
          ) {
            return { _tag: "NoAuthor" } as const;
          }
          const resume = Option.getOrUndefined(first.session);
          const exit =
            block.exits.find((candidate) => Option.contains(first.ending, candidate.id)) ??
            block.exits[0];
          const prompt = roundPrompt({
            task: id,
            findings,
            exit: exit?.name ?? "done",
            resumed: resume !== undefined,
          });
          // With a full fleet the findings go to the log first: they are the
          // only copy once the reviewer's pane stops, and a failed log write
          // here changes nothing else.
          if (fullFleet) {
            yield* tracker.log(
              id,
              `foreman: no free slot, so correction round ${roundsOf(task) + 1} asks for the reviewer's slot. The reviewer's findings:\n${findings}`,
            );
          }
          // One write opens the round and, on a full fleet, closes the reviewer
          // as `released`. It comes before the spawn, so the agent is launched
          // for its run's id and no round runs without its record.
          yield* record(
            task,
            {
              _tag: "RoundStarted",
              run: runFor(task, rung, block, undefined, undefined, resume, true),
              takesReviewSlot: fullFleet,
            },
            pipeline,
          );
          // The reviewer's pane is the caller's terminal, and this command runs
          // in it, so it stops last: the fleet holds one agent over its slots
          // until then. Its run is closed by now, so the pane stops whether or
          // not the spawn, the count and the log after the write succeed.
          const stopReviewer = fullFleet ? fleet.stop(worker, "review") : Effect.void;
          const run = yield* openRunStarted(records, id, "author");
          // A round that did not start takes its run back. A reviewer whose
          // slot it took is released already: its findings are in the log, and
          // a fresh review follows.
          const agent = yield* fleet
            .spawn(worker, { ...spawnAs(rung, prompt, "author", { run }), resume })
            .pipe(
              Effect.tapError(() =>
                Effect.ignore(records.abandonRound(task)).pipe(
                  Effect.andThen(Effect.ignore(stopReviewer)),
                ),
              ),
            );
          yield* records.countRound(id).pipe(
            Effect.andThen(
              tracker.log(
                id,
                `foreman: correction round ${roundsOf(task) + 1} sent to ${rung.name} (${agent.model ?? rung.model ?? rung.harness}), ${resume === undefined ? "a fresh session: no session to resume" : "resuming its session"}.`,
              ),
            ),
            Effect.onError(() => Effect.ignore(stopReviewer)),
          );
          yield* stopReviewer;
          return { _tag: "Started", fresh: resume === undefined } as const;
        }),
      ),

    /** Starts a fresh agent on a task whose worker vanished. */
    retry: (task: Item) =>
      commanded(
        Effect.gen(function* () {
          // The operator's retry is what clears a repeated dispatch failure:
          // until then the task is held out of the queue as a decision.
          yield* clearFailure(task.id);
          const pipeline = runningPipeline(
            (yield* SubscriptionRef.get(state)).pipelines,
            task.project,
          );
          if (pipeline !== undefined && isUnderReview(place(pipeline, factsOf(task, pipeline)))) {
            return yield* handReview(task);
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
          const session = freshSession(rung);
          // The vanished author's run is still open until the new one is
          // recorded; the new author starts a new lap. The run is recorded
          // before the spawn, so the agent is launched for its id.
          yield* record(
            task,
            {
              _tag: "AuthorReplaced",
              run: runFor(task, rung, block, undefined, undefined, session),
            },
            undefined,
          );
          const run = yield* openRunStarted(records, task.id, "author");
          const agent = yield* fleet
            .spawn(worker, spawnAs(rung, prompt, "author", { run, session }))
            .pipe(Effect.tapError(() => records.abandon(task, "author")));
          yield* tracker.log(task.id, agentLog("author", rung, agent));
        }),
      ),

    /** Reopens a question foreman answered from an earlier decision. */
    overrule: (question: Item) => commanded(decisionAnswers.overrule(question.id)),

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

    decideProtection: (id: string, decision: ProtectionDecision, holdId: string) =>
      commanded(
        Effect.gen(function* () {
          if ((yield* fleet.callerRole) !== "operator") {
            return yield* new Refused({
              detail: "only the operator can decide a protected landing",
            });
          }
          const task = yield* records.show(id);
          const hold = protectedHoldOf(task.parked);
          if (
            (task.status !== "open" && task.status !== "in_progress") ||
            task.parked === undefined ||
            hold?.id !== holdId
          ) {
            return yield* new Refused({
              detail: "the hold changed; read the current attention row",
            });
          }
          yield* record(
            task,
            {
              _tag: "ProtectedDecided",
              decision,
              expectedPark: task.parked,
              verdict: {
                project: task.project,
                task: id,
                slice: task.title,
                node: PROTECTION_VERDICT,
                ending: "released",
                commit: hold.tip,
                notes:
                  decision === "approve"
                    ? protectedFingerprint(hold.target, hold.patch)
                    : RETURNED_PROTECTION,
              },
            },
            undefined,
          );
        }),
      ),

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
     * HEAD on a direct route), so the reviewer's exit after a correction round
     * is named on the tip the round left. The status move is the one the exit's wire implies: a return to the queue
     * reopens the task, and settle releases it; a wire to another block leaves
     * the status alone — the task stays `in_progress` and placement reads the
     * step from the exit. The notes are stored on the run and replace any the
     * run's earlier exit carried.
     *
     * An agent names its role, and its exit lands on the newest open run of
     * that role: a reviewer's run and the author's correction round are open
     * together, and each ends only with its own exit. A caller with no role
     * names it on the newest open agent run.
     *
     * An agent that also names the run it was launched for (`run`) exits
     * only that run, and only while it is open; otherwise the answer is
     * `Fenced`, with the audit line written to the task's log.
     *
     * Any agent run but a correction round may also name a blocked ending
     * (`blocked-<reason>`), which no block declares: it ends the run with no
     * route, and settle parks the task (`docs/agent-exits.md`, "Blocked").
     * `decision` and `prerequisite` say another task holds this one, and
     * their park clears when that task closes, so each is refused while no
     * open task blocks it: the park would clear at once and the next agent
     * would meet the same wall.
     *
     * An author may not hand on a branch that no longer merges into its
     * target: an exit whose route reaches a review or a land (`handsOn`) is
     * refused with the conflicting paths, and nothing is written. The author is still live
     * and can merge; a review of that branch could never land
     * (`docs/design/review-gate.md`).
     */
    exit: (
      id: string,
      name: string,
      notes: Option.Option<string>,
      role?: AgentRole,
      run?: number,
    ) =>
      commanded(
        Effect.gen(function* () {
          const task = yield* records.show(id);
          const { current } = yield* readWorld;
          const pipeline = runningPipeline(
            (yield* SubscriptionRef.get(state)).pipelines,
            task.project,
          );
          const open = openAgentOf(pipeline, task, role);
          // An exit from a run that is no longer open, such as a requeued
          // author's or a settled one's, must not end the run that replaced
          // it: it changes nothing and leaves a line in the task's log.
          const fenced = (line: string) =>
            tracker.log(task.id, line).pipe(Effect.as({ _tag: "Fenced", line } as const));
          const refusal = run === undefined ? undefined : refusalOf(task.runs, run, "exit");
          if (refusal !== undefined) return yield* fenced(refusal);
          if (open === undefined || (run !== undefined && run !== open.run.id)) {
            return { _tag: "NoRun" } as const;
          }
          const { block } = open;
          const blocked = isRound(open.run) ? undefined : blockedReasonOf(name);
          if (
            (blocked === "decision" || blocked === "prerequisite") &&
            !(yield* tracker.blocked(task.id))
          ) {
            return {
              _tag: "NoBlocker",
              block: block.id,
              reason: blocked,
              project: task.project,
            } as const;
          }
          const exit =
            blocked === undefined
              ? block.exits.find((candidate) => candidate.name === name)
              : { id: name, name };
          if (exit === undefined) {
            return {
              _tag: "Undeclared",
              block: block.id,
              declared: block.exits.map((candidate) => candidate.name),
            } as const;
          }
          const conflict = current.conflicting.get(task.id);
          if (
            open.run.role === "author" &&
            conflict !== undefined &&
            pipeline !== undefined &&
            blocked === undefined &&
            handsOn(pipeline, exit)
          ) {
            return { _tag: "Conflicts", block: block.id, paths: conflict.paths } as const;
          }
          const project = yield* projectFor(task.project);
          const commit = project ? yield* tipOf(task, project) : undefined;
          // A reviewer reads the author's commits, it writes none.
          const range =
            project && open.run.role === "author"
              ? yield* rangeOf(task, project, commit)
              : undefined;
          // Reading the world and git took time, and another process may have
          // closed the run meanwhile. The store writes the step only while
          // the run it was decided against is open; a failed write is read
          // again here, so a run that closed in between answers as a closed
          // run does, and the run that replaced it is left alone.
          const closedSince = yield* record(
            task,
            { _tag: "ExitNamed", exit: exit.id, commit, notes, range, role },
            pipeline,
          ).pipe(
            Effect.as(undefined),
            Effect.catch((error) =>
              records.show(id).pipe(
                Effect.flatMap((now) => {
                  const line = refusalOf(now.runs, open.run.id, "exit");
                  return line === undefined ? Effect.fail(error) : Effect.succeed(line);
                }),
              ),
            ),
          );
          if (closedSince !== undefined) {
            return run === undefined ? ({ _tag: "NoRun" } as const) : yield* fenced(closedSince);
          }
          return { _tag: "Named", block: block.id, commit } as const;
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
