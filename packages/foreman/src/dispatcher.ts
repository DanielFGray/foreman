import {
  Context,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Fiber,
  Match,
  Metric,
  Option,
  Path,
  Queue,
  Ref,
  Stream,
  SubscriptionRef,
  Layer,
} from "effect";
import { Settings } from "./config.ts";
import { Registry } from "./registry.ts";
import {
  type AgentRole,
  type CloseOptions,
  Fleet,
  labelFor,
  type SpawnOptions,
  taskOf,
  type Worker,
} from "./fleet.ts";
import { directoryFor, verifyDirectoryFor } from "./paths.ts";
import { Prompts } from "./prompt.ts";
import {
  admit,
  expire,
  modeOf,
  permit,
  grant,
  scopesOf,
  type Permit,
  type Policy,
  type Scopes,
  pullRequestOf,
  trackerOf,
  type Step,
  DEFAULT_POLICY,
} from "./policy.ts";
import { policyPath, readPolicy, updatePolicy } from "./policy-file.ts";
import {
  createPullRequest,
  Github,
  mergePullRequest,
  pullRequestsOf,
  requiredChecksOf,
  reviewPullRequest,
} from "./github.ts";
import {
  closingLine,
  MERGEABLE,
  type PullRequestReading,
  readingOf,
  stepOf as pullRequestStep,
} from "./pull-request-landing.ts";
import { queueFrom } from "./queue.ts";
import { phaseOf } from "./task-phase.ts";
import {
  missingTarget,
  Repository,
  type Hold,
  type HoldReason,
  type ProjectHoldReason,
  type Stale,
  wrongBranch,
} from "./repository.ts";
import { Machine } from "./machine.ts";
import { Quota, type Usage, walledSeats } from "./quota.ts";
import {
  authorFor,
  dispatchable as dispatchableRungs,
  type Ladder,
  isEnabled,
  mayAuthor,
  levelOf,
  levelPeers,
  highestFailure,
  ladderProblem,
  providersOf,
  providerOf,
  type LastStarts,
  type Rung,
  type Seat,
  rungsOn,
  seatsOn,
} from "./ladder.ts";
import { type BlockSeat, drawSeat, type PerRole, seatAt, taskWalls } from "./agent-rung.ts";
import { type Reviewer, type Seats, seatOf } from "./reviewers.ts";
import {
  instructionNames,
  nextAgent,
  isUnderReview,
  place,
  routeTarget,
  routeWorkspace,
  targetsOf,
  type AgentNode,
  type CheckNode,
  type DoneNode,
  type LandNode,
  type Pipeline,
  QUEUE,
  offersOf,
  type Placement,
  type Workspace,
} from "./pipeline.ts";
import { factsOf } from "./pipeline-facts.ts";
import {
  pipelineFor,
  pipelinesPath,
  projectPipeline,
  readPipelines,
  type ProjectPipeline,
} from "./pipeline-file.ts";
import {
  agentLog,
  attemptsOf,
  diagnosticIntent,
  type DiagnosticIntent,
  type EpicProgress,
  isOnboarding,
  isResearch,
  scheduleLabel,
  type Item,
  failuresOf,
  needsYou,
  ONBOARD,
  Records,
} from "./records.ts";
import { Tracker } from "./tracker.ts";
import { Refused, RegistryError, RepositoryError, TrackerError } from "./errors.ts";
import {
  authoredBy,
  directBase,
  authorClaim,
  reviewerNamed,
  routedRung,
  routedCommit,
  reviewedBy,
} from "./lap.ts";
import { hitWall, wallAccountOf } from "./harness.ts";
import { newRunFor } from "./run-record.ts";
import { openAgentOf, type RunEvent, type RunStep, stepOf, stoppedAt } from "./run-step.ts";
import { roleOf, type Charge, type Run } from "tasks";
import { openCheckouts, type Project, projectSet } from "./projects.ts";
import { schedulesOf, type Schedule } from "./policy.ts";

import {
  candidatesFrom,
  planFrom,
} from "./dispatcher/plan.ts";
import {
  awaitingLanding,
  claimsAlreadyDone,
  dirtyHoldsOf,
  endedAt,
  handoffExpired,
  isBusy,
  newWorkspace,
  occupancyOf,
  occupies,
  placementIn,
  readyToLand,
  returnedFrom,
  returnedWhy,
  runningPipeline,
  strandedOf,
  targetOf,
  workspaceOf,
} from "./dispatcher/placement.ts";
import {
  DispatcherState,
  makeDispatcherState,
  makeFailures,
} from "./dispatcher/state.ts";
import { makePolicyModule } from "./dispatcher/policy.ts";
import { makeWorkspaces } from "./dispatcher/workspaces.ts";
import { makeWorld, reviewToken } from "./dispatcher/world.ts";
import { makeReading } from "./dispatcher/reading.ts";
import { makeDispatch } from "./dispatcher/dispatch.ts";
import { makeRunActions } from "./dispatcher/run-actions.ts";
import { dispatchFrom, type Dispatchable } from "./dispatcher/dispatch-plan.ts";
import {
  instrumentRun,
  killLogLine,
  makeAgents,
  runAttributes,
  runFor,
  spawnAs,
} from "./dispatcher/agents.ts";
import {
  type Climbing,
  decisionsOf,
  type DispatchFailure,
  failedTasks,
  isUnread,
  landedColumn,
  nextFailure,
  ours,
  recoverable,
  reviewable,
  scopeRoster,
  waiting,
} from "./dispatcher/fleet-state.ts";
import {
  type Active,
  type Ask,
  type Park,
  type PlannedLanding,
  type PlannedCheck,
  type PullRequestLanding,
  type Authored,
  type DecisionCause,
  EMPTY_FLEET,
  type FleetState,
  type Held,
  type Interpretation,
  type InterventionTarget,
  noSeat,
  notAuthored,
  type Owned,
  type Provider,
  type StaleRow,
  type Stranded,
  type Unreviewed,
} from "./dispatcher/model.ts";
const runOutcomes = Metric.counter("foreman.run.outcomes", {
  description: "Settled agent runs by their closed task phase.",
  incremental: true,
});

/** History read above a stopped agent's screen when looking for a usage wall. */
const WALL_READ_LINES = 40;

/** The account a stopped author ran on, and the wall text its screen ended on. */
interface UsageWall {
  readonly provider: string;
  readonly text: string;
}

/**
 * The loop that replaces the human, and the commands a dashboard can give it.
 *
 * Foreman remembers nothing between ticks. What it is doing is read back every
 * time from the multiplexer's workspaces and the task store, because a
 * dispatcher whose memory is authoritative loses the fleet when it restarts —
 * and this one restarts whenever its dashboard is closed. Everything the loop
 * decides is therefore derivable by anyone else looking at the same world.
 */
export class Dispatcher extends Context.Service<Dispatcher>()("Dispatcher", {
  make: Effect.gen(function* () {
    const settings = yield* Settings;
    const fleet = yield* Fleet;
    const records = yield* Records;
    const tracker = yield* Tracker;
    const prompts = yield* Prompts;
    const repository = yield* Repository;
    const quota = yield* Quota;
    const machine = yield* Machine;
    // The pull-request calls run on the `Github` the trackers share.
    const github = yield* Github;
    // The registry the ladder and reviewers are read from every tick.
    const registry = yield* Registry;
    // The process state the world cannot record: the published reading, the
    // failure tally, the wake queue and the policy file's file system.
    const dispatcherState = yield* makeDispatcherState;
    const {
      fleet: state,
      platform,
      signedOut,
      lastBlind,
      dispatchFailures,
      everProbed,
      wake,
      repoOf,
    } = dispatcherState;
    const provideState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.provideService(effect, DispatcherState, dispatcherState);
    const { nudge, commanded, writePolicy, publishPolicy, watchPolicy, admitted } =
      yield* provideState(makePolicyModule);
    const { recordFailure, clearFailure } = yield* provideState(makeFailures);
    const { stopAgents } = yield* makeAgents;
    const workspaces = yield* provideState(makeWorkspaces);
    const {
      drawingOf,
      routeOf,
      tipOf,
      baseOf,
      authorBaseOf,
      trunkNameOf,
      targetOfTask,
      workspaceFor,
      authorWorkspace,
      openWorkspace,
      setUp,
      briefAgeOf,
      resolveProjects,
      projectFor,
      targetHoldsOf,
      branchCommitted,
      holdsIntervenableWork,
      repositoryFor,
      teardown,
      discardBranch,
      eachProject,
    } = workspaces;
    const world = yield* provideState(makeWorld);
    const { observe, readPullRequest } = world;
    const reading = yield* provideState(makeReading);
    const {
      seatsNow,
      read,
      readProviders,
      readSeats,
      readWorld,
      readDispatch,
      withLadderHold,
    } = reading;
    const dispatch = yield* provideState(makeDispatch);
    const {
      fill,
      park,
      seatFor,
      blockFor,
      handAuthor,
      handReview,
      dispatchAuthor,
      authorAt,
      dispatchReview,
      onboard,
      dispatchOnboard,
    } = dispatch;
    const runActions = yield* provideState(makeRunActions);
    const { record, announceClimb, retryAttempt, parkStopped, reviewerStopped, descend } =
      runActions;


    /**
     * Reads the whole world and works out what to do about it.
     *
     * A fleet that is not `running` stops after the reading. Every pass below
     * can write to the task store, git or the multiplexer, and a paused or
     * idle fleet must write nothing: the operator stops the fleet to look at
     * the world without it moving, and a step nobody allowed is not foreman's
     * to take.
     *
     * Order matters. The plan takes the tasks nearest the end of their
     * pipeline first (fewest work blocks left), then in queue order. In the
     * standard pipeline that dispatches reviews before new work: a task waiting
     * to be reviewed is nearly finished and is blocking whatever depends on it,
     * whereas an unclaimed task has not started costing anything yet. Filling
     * slots with new work while reviews pile up is how a queue grows a
     * permanent tail of almost-done tasks.
     *
     * The tick answers `moved`, and acts no further, when `codeMoved` says the
     * checkout this process loaded its code from has a new commit ready to
     * run: the prompts and store migrations on disk then belong to code this
     * process does not run. The host's check installs that checkout first and
     * fails rather than answering true when setup fails, so serve does not
     * restart onto a tree whose install failed. It asks before the reading and
     * again before fill, because a landing in settle can move that checkout
     * and fill renders prompts.
     */
    const tick = <E, R>(codeMoved: Effect.Effect<boolean, E, R>) =>
      Effect.gen(function* () {
        if (yield* codeMoved) return "moved" as const;
        const reading = yield* readSeats;
        const { current, providers } = yield* read(reading);
        if (modeOf(current.policy) !== "running") return "ran" as const;
        // An unusable ladder runs the passes that choose no seat: tidy, reclaim and
        // recover. It skips settle, which hands walled work to a seat and reviews
        // finished work, and fill, which dispatches. Landing is inside settle, so it
        // stops too. That is a wall, not a settled design: with no rungs, each
        // drawing's agent blocks fail validation (offersOf), so landing could not run
        // on this reading even if settle did.
        if (reading._tag === "Unusable") {
          yield* tidy(current);
          yield* reclaim(current);
          yield* recover(current);
          return "ran" as const;
        }
        yield* settle(current, reading.seats);
        yield* tidy(current);
        yield* reclaim(current);
        yield* recover(current);
        if (yield* codeMoved) return "moved" as const;
        // A cadence is read from the world after settle, so the landings it
        // counts are settled before it counts.
        yield* fire(current);
        // The second reading is narrow, not stale. The passes above write to the
        // store and to git, so what fill decides from has to be read after them —
        // but a dispatch turns on ten fields, and the columns only a person reads
        // cost a store read per branch and a `git status` per worktree to build.
        // Reading them again here would be work whose one consumer is the
        // discard.
        yield* fill(yield* readDispatch(providers, reading.seats), reading.seats);
        // A grant with nothing left to cover is removed, so the file says only
        // what still holds.
        if (current.policy.grants.length > 0) {
          yield* writePolicy((policy) => expire(policy, current.scopes));
        }
        return "ran" as const;
      }).pipe(Effect.withSpan("foreman.tick"));

    /**
     * The account a stopped author ran on, when its screen ends on that account's
     * usage wall. The screen is the only place a harness shows it. A screen that
     * cannot be read is no wall, so the ordinary retry path runs.
     */
    const onUsageWall = (
      worker: Worker,
      rung: Seat,
      role: AgentRole,
    ): Effect.Effect<Option.Option<UsageWall>> => {
      const provider = wallAccountOf(rung);
      if (provider === undefined) return Effect.succeed(Option.none());
      return fleet.screen(worker, role, WALL_READ_LINES).pipe(
        Effect.map((screen) =>
          Option.flatMap(screen, (text) => hitWall(rung.harness, text)).pipe(
            Option.map((wallText) => ({ provider, text: wallText })),
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            `reading ${worker.task}'s screen for a usage wall failed: ${error}`,
          ).pipe(Effect.as(Option.none<UsageWall>())),
        ),
      );
    };

    /**
     * Hands a task off after its author stopped on an account's usage wall.
     *
     * The stop is not an attempt and not a failure: nothing was learned about
     * the model, so no count moves and no rung is marked failed. The work is
     * committed so the next author starts from it, and the account is written
     * on the task so its next dispatch skips every rung on it. The agents end,
     * but the worktree stays: teardown would remove it.
     *
     * The commit comes first, so a failed commit leaves the task as it was. The
     * label comes before the release, so a release that fails leaves the task
     * claimed rather than back in the queue on the walled account.
     */
    const handOffWall = (
      task: Item,
      worker: Worker,
      wall: UsageWall,
      walled: PerRole<ReadonlySet<string>>,
      seats: Seats,
      pipeline: Pipeline | undefined,
    ) =>
      Effect.gen(function* () {
        const committed =
          !isOnboarding(task) && (yield* repository.holdsWork(worker.directory, labelFor(task.id)));
        if (committed) {
          yield* repository.commitWork(
            worker.directory,
            labelFor(task.id),
            `chore(foreman): WIP from ${task.id}: its agent stopped on a usage limit before verifying it`,
          );
        }
        yield* record(task, { _tag: "Walled", role: "author" }, pipeline);
        yield* stopAgents(worker);

        // The run just closed `walled` is not in `task`, so its account is added here.
        const next = authorFor(
          seats.ladder,
          failuresOf(task),
          new Set([
            ...taskWalls(seats, task, walled).author,
            ...rungsOn(seats.ladder, wall.provider),
          ]),
        );
        const takeover =
          next._tag === "Dispatch"
            ? `the next author is ${next.rung.name}`
            : next._tag === "Waiting"
              ? `no rung off ${wall.provider} has room, so the task waits in the queue`
              : `every rung off ${wall.provider} has already failed it, so it is the operator's`;
        yield* tracker.log(
          task.id,
          `foreman: the author stopped on ${wall.provider}'s usage wall ("${wall.text}"), which is not a failure of its rung. ${committed ? `Its uncommitted work is committed on ${labelFor(task.id)}.` : "It held no uncommitted work."} ${task.id} will not dispatch onto ${wall.provider} again: ${takeover}.`,
        );
      });

    /**
     * Resolves every worker that stopped, by re-reading its task rather than
     * by interpreting anything the agent printed.
     *
     * An author handing off to review is a success, not a completion: the task
     * stays alive and the review queue picks it up next tick.
     */
    const settle = Effect.fn("foreman.settle")(function* (current: Interpretation, seats: Seats) {
      const coachCutoff = DateTime.subtract(yield* DateTime.now, {
        minutes: settings.coachWindow,
      });
      const stallCutoff = DateTime.toEpochMillis(
        DateTime.subtract(yield* DateTime.now, { minutes: settings.stallGrace }),
      );
      const walledNow = walledSeats(current.providers);

      // A stopped project's tasks stay as they are: its pipeline cannot say
      // which block they stand at, so no ending of theirs can be classified.
      const pipelineOf = (task: Item) => runningPipeline(current.pipelines, task.project);

      // Landing writes to the operator's checkout, so it waits for the policy
      // like every step that spends: an approved branch stays approved. The
      // plan holds only the landings the policy permits.
      yield* Effect.forEach(
        current.lands,
        ({ task, worker, permits, block, pullRequest }) =>
          land(task, worker, block, pullRequest, current.policy).pipe(
            Effect.tap(() => admitted(permits, task.id)),
          ),
        { discard: true },
      );

      // One at a time, after the landings: a check and a landing share the
      // project's proving ground.
      yield* Effect.forEach(
        current.checks,
        ({ task, permits, block }) =>
          runCheck(task, block).pipe(Effect.tap(() => admitted(permits, task.id))),
        { discard: true },
      );

      // An author that handed back an empty branch did not finish, whatever
      // it said by moving the task. Sending a reviewer costs a second agent
      // to read an empty diff. So the task goes back to the queue, which is
      // where unfinished work belongs.
      yield* Effect.forEach(
        current.unbacked.filter(({ task }) => pipelineOf(task) !== undefined),
        ({ task, kind }) =>
          Effect.gen(function* () {
            yield* retryAttempt(
              task,
              `foreman: ${kind ?? "the author"} handed ${task.id} back for review with nothing committed on ${labelFor(task.id)} — there is no work to review.`,
              { _tag: "Stopped", ending: "stopped" },
              pipelineOf(task),
            );
            yield* teardown(task);
          }),
        { discard: true },
      );

      // An agent that named its exit has finished its block, but its run stays
      // open while its pane finishes the turn, and the task stands at the block,
      // ended. Once the pane is idle its run closes with the exit it named (an
      // author handoff with no exit closes `done` at the tip), and the next tick
      // places the task where the exit leads. The exit's `fails` is charged
      // here, before the run closes, because a charging exit wired onward (a
      // drawn cycle) never passes the return path that charges the others.
      yield* Effect.forEach(
        current.review.filter(({ task, worker }) => {
          const pipeline = pipelineOf(task);
          return (
            pipeline !== undefined &&
            (worker === undefined || !isBusy(worker)) &&
            endedAt(pipeline, task)
          );
        }),
        ({ task }) =>
          record(task, { _tag: "HandedOff", tip: task.tip }, pipelineOf(task)).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`closing the handoff of ${task.id} failed: ${error}`),
            ),
          ),
        { discard: true },
      );

      yield* Effect.forEach(
        current.owned.filter(
          ({ task, worker }) =>
            worker.owner === "foreman" &&
            pipelineOf(task) !== undefined &&
            diagnosticIntent(task) !== undefined &&
            worker.state !== "working" &&
            worker.state !== "blocked",
        ),
        ({ task, worker }) =>
          Effect.gen(function* () {
            yield* records.release(task.id);
            yield* fleet.stop(worker, "author");
            yield* records.clearDiagnostic(task.id);
            yield* handAuthor(yield* records.show(task.id));
            yield* Effect.logInfo(`resumed ${task.id} after diagnostic intervention`);
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`resuming ${task.id} after diagnosis failed: ${error}`),
            ),
          ),
        { discard: true },
      );

      yield* Effect.forEach(
        current.owned.filter(({ task, worker }) => {
          // A hand worker is never settled: its turn ending is not the end of the task.
          if (worker.owner !== "foreman") return false;
          const pipeline = pipelineOf(task);
          const run = task.runs.at(-1);
          const block = pipeline?.nodes.find(
            (node) => run !== undefined && Option.contains(run.node, node.id),
          );
          const exit =
            block?.kind === "agent" || block?.kind === "check"
              ? block.exits.find(
                  (candidate) => run !== undefined && Option.contains(run.ending, candidate.id),
                )
              : undefined;
          const placement = pipeline && place(pipeline, factsOf(task, pipeline));
          return (
            pipeline !== undefined &&
            // A task whose last exit the drawing lost, or that waits before an
            // idle block, is the operator's to answer.
            placement?._tag !== "ExitGone" &&
            placement?._tag !== "Idle" &&
            diagnosticIntent(task) === undefined &&
            !awaitingLanding(pipeline, task) &&
            // An agent that named its exit finished; the step above closes its run.
            !endedAt(pipeline, task) &&
            // A closed run wired onward is waiting for its next block, even
            // when stopping its agent left the workspace with no live pane.
            !(
              run?.open === false &&
              exit !== undefined &&
              exit.to !== QUEUE &&
              placement?._tag === "At" &&
              placement.state === "waiting"
            ) &&
            worker.state !== "working"
          );
        }),
        ({ task, worker, kind }) =>
          Effect.gen(function* () {
            const reviewer = reviewedBy(task);
            // A harness that reports no time for its idle turn gets no grace.
            const stalled =
              worker.state === "settled" &&
              (worker.since === undefined || worker.since <= stallCutoff);
            const holdsWork =
              (worker.state === "gone" || stalled) && !isOnboarding(task)
                ? yield* repository.holdsWork(worker.directory, labelFor(task.id))
                : false;
            const pipeline = pipelineOf(task);
            const at =
              pipeline === undefined ? undefined : place(pipeline, factsOf(task, pipeline));
            const phase = phaseOf({
              status: task.status,
              reviewer,
              worker: worker.state,
              attached: isOnboarding(task),
              committed: current.committed.has(task.id),
              holdsWork,
              handoffExpired: handoffExpired(task, coachCutoff),
              underReview: at !== undefined && isUnderReview(at),
              stalled,
            });

            // The rung that actually ran, which is what an outcome is about —
            // the reviewer where one owns the pane, else the author.
            const ran = reviewedBy(task) ?? authoredBy(task);
            const role = reviewedBy(task) ? "review" : "author";
            const rung =
              ran === undefined ? undefined : seatOf(seats, { role, rung: Option.some(ran) });
            // Only a stop without a verdict can be a wall: an onboarding worker
            // stands in the operator's own tree, which foreman never commits, so
            // it is left to the ordinary path.
            const stoppedAuthor =
              role === "author" && (phase === "AuthorStopped" || phase === "VanishedWithWork");
            const stoppedReviewer = role === "review" && phase === "ReviewStopped";
            const wall =
              rung === undefined || isOnboarding(task) || !(stoppedAuthor || stoppedReviewer)
                ? Option.none<UsageWall>()
                : yield* onUsageWall(worker, rung, role);
            if (rung) {
              const attributes = runAttributes(task, rung, role, seats.ladder);
              yield* Effect.annotateCurrentSpan({
                ...attributes,
                outcome: phase,
              });
              yield* Metric.update(
                Metric.withAttributes(runOutcomes, {
                  rung: rung.name,
                  project: task.project,
                  outcome: phase,
                }),
                1,
              );
            }

            yield* Match.value(phase).pipe(
              Match.when("Landed", () =>
                records
                  .endRuns(task.id, { author: "released", review: "released" })
                  .pipe(
                    Effect.andThen(fleet.notify("Task landed", `${task.id} ${task.title}`)),
                    Effect.andThen(teardown(task)),
                  ),
              ),
              Match.when("Canceled", () =>
                records
                  .endRuns(task.id, { author: "canceled", review: "released" })
                  .pipe(
                    Effect.andThen(fleet.notify("Task canceled", `${task.id} ${task.title}`)),
                    Effect.andThen(teardown(task)),
                  ),
              ),
              Match.when("ReviewReturned", () =>
                record(task, { _tag: "ReviewReturned" }, pipelineOf(task)).pipe(
                  Effect.andThen(
                    tracker.log(
                      task.id,
                      `foreman: reviewer ${reviewer} sent ${task.id} back with findings. Returned to the queue — read the review notes above and continue from ${labelFor(task.id)}.`,
                    ),
                  ),
                  Effect.andThen(stopAgents(worker)),
                  Effect.andThen(
                    fleet.notify(
                      "Review returned",
                      `${task.id} was sent back by ${reviewer} — one rung up for its next author`,
                    ),
                  ),
                ),
              ),
              Match.when("VanishedAttached", () => Effect.void),
              Match.when("ReviewVanished", () => Effect.void),
              Match.when("VanishedWithWork", () =>
                Option.match(wall, {
                  onNone: () =>
                    retryAttempt(
                      task,
                      `foreman: ${kind ?? "the author"} vanished mid-task and left unfinished work in ${worker.directory}. Read git status and git log ${labelFor(task.id)} before you plan anything, and continue from what is there.`,
                      { _tag: "Stopped", ending: "vanished" },
                      pipelineOf(task),
                    ),
                  onSome: (hit) =>
                    handOffWall(task, worker, hit, walledNow, seats, pipelineOf(task)),
                }),
              ),
              Match.when("VanishedEmpty", () =>
                retryAttempt(
                  task,
                  `foreman: ${kind ?? "the author"} vanished without writing anything — no commits on ${labelFor(task.id)} and an untouched worktree.`,
                  { _tag: "Stopped", ending: "vanished" },
                  pipelineOf(task),
                ).pipe(Effect.andThen(teardown(task))),
              ),
              Match.when("Blocked", () => Effect.void),
              Match.when("Idle", () => Effect.void),
              Match.when("ReviewWaiting", () => Effect.void),
              Match.when("ReviewExpired", () => stopAgents(worker)),
              Match.when("ReviewStopped", () =>
                Option.match(wall, {
                  onNone: () =>
                    record(
                      task,
                      { _tag: "Stalled", role: "review", who: `reviewer ${reviewer}` },
                      pipelineOf(task),
                    ).pipe(
                      Effect.flatMap((stopped) =>
                        stoppedAt(pipelineOf(task), task) === "park"
                          ? parkStopped(task, worker, stopped.row.park!)
                          : reviewerStopped(task, worker, stopped.reviewer),
                      ),
                    ),
                  onSome: (hit) =>
                    record(task, { _tag: "Walled", role: "review" }, pipelineOf(task)).pipe(
                      Effect.andThen(stopAgents(worker)),
                      Effect.andThen(
                        tracker.log(
                          task.id,
                          `foreman: reviewer ${reviewer} stopped on ${hit.provider}'s usage wall ("${hit.text}"), which is not a failure of its rung. ${task.id} stays in review and will not be read on ${hit.provider} again.`,
                        ),
                      ),
                    ),
                }),
              ),
              Match.when("Residue", () =>
                record(task, { _tag: "Requeued" }, pipelineOf(task)).pipe(
                  Effect.andThen(
                    Effect.forEach([...worker.roles.keys()], (role) => fleet.stop(worker, role), {
                      discard: true,
                    }),
                  ),
                ),
              ),
              Match.when("AuthorStopped", () =>
                Option.match(wall, {
                  onNone: () =>
                    stoppedAt(pipelineOf(task), task) === "park"
                      ? record(
                          task,
                          { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                          pipelineOf(task),
                        ).pipe(
                          Effect.flatMap((stopped) => parkStopped(task, worker, stopped.row.park!)),
                        )
                      : // The pane sat idle past the stall grace. Its work stays for
                        // the next author, as a vanished author's does; only an
                        // empty worktree is removed.
                        stopAgents(worker).pipe(
                          Effect.andThen(
                            current.committed.has(task.id) || holdsWork
                              ? retryAttempt(
                                  task,
                                  `foreman: ${kind ?? "agent"} sat idle for ${settings.stallGrace} minutes without naming an exit and left unfinished work in ${worker.directory}. Read git status and git log ${labelFor(task.id)} before you plan anything, and continue from what is there.`,
                                  { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                                  pipelineOf(task),
                                )
                              : retryAttempt(
                                  task,
                                  `foreman: ${kind ?? "agent"} stopped without finishing (status ${task.status}).`,
                                  { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                                  pipelineOf(task),
                                ).pipe(Effect.andThen(teardown(task))),
                          ),
                          Effect.andThen(
                            fleet.notify(
                              "Task returned",
                              `${task.id} stopped with no exit — back in the queue`,
                            ),
                          ),
                        ),
                  onSome: (hit) =>
                    handOffWall(task, worker, hit, walledNow, seats, pipelineOf(task)),
                }),
              ),
              Match.exhaustive,
            );
          }).pipe(
            Effect.withSpan("foreman.settle.run"),
            Effect.catch((error) => Effect.logWarning(`settling ${task.id} failed: ${error}`)),
          ),
        { discard: true },
      );
    });

    /**
     * Puts a finished branch into the operator's checkout.
     *
     * The only code path that moves the operator's branch. No agent holds merge rights, reviewer
     * or author, so every branch passes the same clean-checkout and verification
     * gate.
     */
    /**
     * Takes the one step a pull-request landing's reading calls for
     * (docs/issue-trackers.md, section 3). `merge` says the land step permits
     * the merge; every other step was gated by the plan, or takes no gate.
     *
     * The local proving ground does not run: the repo's required checks are
     * the verification, and the operator's checkout is never written.
     */
    const landPullRequest = Effect.fn("foreman.landPullRequest")(function* (
      task: Item,
      worker: Worker | undefined,
      project: Project,
      block: LandNode,
      { reading, merge }: PullRequestLanding,
      policy: Policy,
    ) {
      const branch = labelFor(task.id);
      const approved = routedCommit(task);
      if (approved === undefined) return;
      const settings = pullRequestOf(policy, task.project);
      switch (reading._tag) {
        case "Unreadable":
          return;

        // Push first: a publish that stopped after the push finds no PR on
        // the next reading, pushes the same commit again (a no-op) and opens
        // the PR then. An open PR behind the approved commit only takes the push.
        case "Unpublished": {
          const repo = yield* repoOf(task.project);
          yield* repository.push(project.directory, approved, branch);
          if (reading.open !== undefined) {
            return yield* Effect.logInfo(`pushed ${task.id} to PR #${reading.open.number}`);
          }
          const closes = closingLine(task.id, trackerOf(policy, task.project));
          const number = yield* createPullRequest(repo, {
            head: branch,
            base: yield* repository.trunkBranch(project.directory, branch),
            title: task.title,
            body: [`foreman: ${task.id}, reviewed and approved at ${block.id}.`, closes]
              .filter((line) => line !== undefined)
              .join("\n\n"),
          });
          yield* tracker.log(task.id, `foreman: opened pull request #${number} in ${repo}.`);
          return yield* Effect.logInfo(`opened PR #${number} for ${task.id} (${project.name})`);
        }

        // Somebody pushed to the PR. The head is the task's tip, so the
        // approval is void and placement sends the task to review again.
        case "Moved": {
          const fetched = yield* repository.fetchBranch(project.directory, branch);
          if (fetched === "Updated") {
            return yield* tracker.log(
              task.id,
              `foreman: pull request #${reading.pr.number} has a new head, ${reading.pr.head}, which the review did not read. It is fetched into ${branch} for the next review.`,
            );
          }
          return yield* park({
            task,
            worker,
            why: `pull request #${reading.pr.number} was rewritten: its head ${reading.pr.head} does not descend from ${branch}`,
          });
        }

        case "Merged": {
          yield* tracker.log(
            task.id,
            `foreman: pull request #${reading.pr.number} is merged, so the work is on the remote trunk.`,
          );
          yield* Effect.logInfo(`landed ${task.id} (${project.name}) by PR #${reading.pr.number}`);
          yield* record(task, { _tag: "Landed" }, undefined);
          yield* fleet.notify("Task landed", `${task.id} ${task.title}`);
          yield* teardown(task);
          // The commits are on the remote trunk, which the checkout has not
          // pulled, so `remove` keeps the branch as unmerged work.
          return yield* repository.dropBranch(project.directory, branch);
        }

        case "Closed":
          return yield* Match.value(settings.closed).pipe(
            Match.when("park", () =>
              park({
                task,
                worker,
                why: `pull request #${reading.pr.number} was closed without a merge`,
              }),
            ),
            Match.when("requeue", () =>
              tracker
                .log(
                  task.id,
                  `foreman: pull request #${reading.pr.number} was closed without a merge. Returned to the queue at the same rung; the next publish opens a new pull request.`,
                )
                .pipe(Effect.andThen(record(task, { _tag: "Withdrawn" }, undefined))),
            ),
            Match.when("cancel", () =>
              tracker
                .log(
                  task.id,
                  `foreman: pull request #${reading.pr.number} was closed without a merge, so the task is canceled.`,
                )
                .pipe(Effect.andThen(tracker.cancel(task.id))),
            ),
            Match.exhaustive,
          );

        case "Open": {
          const { pr, checks } = reading;
          const repo = yield* repoOf(task.project);
          if (pr.mergeState === "DIRTY") {
            yield* tracker.log(
              task.id,
              `foreman: pull request #${pr.number} no longer merges into its base, because the trunk moved after the branch was cut. Returned to the queue at the same rung. Merge the current trunk into ${branch} and resolve the conflicts before anything else.`,
            );
            yield* record(task, { _tag: "Conflicted" }, undefined);
            return yield* fleet.notify("Landing failed", `${task.id}: PR #${pr.number} conflicts`);
          }
          if (checks.verdict === "fail") {
            yield* tracker.log(
              task.id,
              `foreman: a required check failed on pull request #${pr.number}, so it was not merged and the task is back in the queue.\n\n${checks.output}`,
            );
            yield* record(task, { _tag: "Broke" }, undefined);
            return yield* fleet.notify(
              "Landing failed",
              `${task.id}: PR #${pr.number} check failed`,
            );
          }
          // The review run's verdict goes on the PR once per approved commit.
          if (!pr.reviewed.includes(approved)) {
            const token = reviewToken(settings.reviewTokenEnv);
            yield* reviewPullRequest(
              repo,
              pr.number,
              settings.review === "approve" && token !== undefined
                ? { kind: "approve", token }
                : { kind: "comment" },
              yield* reviewSummary(task),
            );
          }
          if (!merge || checks.verdict === "pending") return;
          if (!MERGEABLE.has(pr.mergeState)) {
            // A review GitHub still wants clears when the operator gives it;
            // a branch that must be brought up to date does not clear by itself.
            if (pr.mergeState === "BEHIND") {
              yield* Effect.logWarning(
                `PR #${pr.number} of ${task.id} must be brought up to date with its base before it merges`,
              );
            }
            return;
          }
          if (checks.verdict === "none") {
            yield* tracker.log(
              task.id,
              `foreman: ${repo} requires no checks, so pull request #${pr.number} merges on review alone.`,
            );
          }
          yield* mergePullRequest(repo, pr.number, approved);
          return yield* Effect.logInfo(`merged PR #${pr.number} of ${task.id} (${project.name})`);
        }
      }
    });

    /**
     * The verdict a reviewer left in the task's log: its latest entry that
     * foreman did not write.
     */
    const reviewSummary = (task: Item) =>
      tracker
        .logs(task.id)
        .pipe(
          Effect.map(
            (logs) =>
              logs.findLast((entry) => !entry.message.startsWith("foreman:"))?.message ??
              `foreman: approved at ${routedCommit(task) ?? "?"}.`,
          ),
        );

    const land = Effect.fn("foreman.land")(function* (
      task: Item,
      worker: Worker | undefined,
      block: LandNode | DoneNode,
      pullRequest: PullRequestLanding | undefined,
      policy: Policy,
    ) {
      yield* Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (!project) return;

        // A done block ends a route with no branch: the author committed onto
        // the operator's branch, and the reviewer approved what it read there.
        // Nothing is left to merge or prove, but the approval holds only while
        // the checkout is still at the commit the reviewer read: a later commit
        // voids it, and the next review reads the new one.
        if (block.kind === "done") {
          const approved = routedCommit(task);
          const head = yield* repository.head(project.directory);
          if (approved === undefined || head !== approved) {
            return yield* Effect.logWarning(
              `completing ${task.id} (${project.name}) refused: the checkout moved after its approval`,
            );
          }
          yield* tracker.log(
            task.id,
            `foreman: completed at ${block.id}. The work was committed onto ${project.name}'s branch, so nothing was merged.`,
          );
          yield* Effect.logInfo(`completed ${task.id} (${project.name}) at ${block.id}`);
          yield* record(task, { _tag: "Landed" }, undefined);
          yield* fleet.notify("Task done", `${task.id} ${task.title}`);
          return yield* teardown(task);
        }

        // The plan reads the PR of every pull-request landing it makes.
        const how = block.how ?? "merge";
        if (how === "pull-request") {
          if (pullRequest === undefined) return;
          return yield* landPullRequest(task, worker, project, block, pullRequest, policy).pipe(
            Effect.provideService(Github, github),
          );
        }

        // The commit the reviewer read is the commit that lands. A tip that moved
        // since the approval voids it, and the next review reads the new one.
        const approved = routedCommit(task);
        const tip = yield* repository.tip(project.directory, labelFor(task.id));
        if (approved === undefined || tip !== approved) {
          return yield* Effect.logWarning(
            `landing ${task.id} (${project.name}) refused: ${labelFor(task.id)} moved after its approval`,
          );
        }

        const result = yield* repository.merge(
          project.directory,
          labelFor(task.id),
          approved,
          project.verify,
          verifyDirectoryFor(project.name),
          `Merge ${labelFor(task.id)}: ${task.title}`,
          how,
        );
        // The approval is a run that names the commit it read, so a later tick
        // lands from it with no pane at all — and a project can stay dirty for hours.
        if (result._tag === "Held") {
          // An operator editing, or another task's branch out in the checkout,
          // clears itself and is not worth a line every poll. Any other hold — a missing landing target, a machine foreman
          // could not run — never clears and must not retry in silence.
          if (result.reason !== "dirty" && result.reason !== "busy" && result.detail) {
            yield* Effect.logWarning(`landing ${task.id} (${project.name}) held: ${result.detail}`);
          }
          return yield* stopAgents(worker);
        }

        // A conflict is not evidence about the model, so it does not climb.
        // Every author branches from the trunk's tip, so a branch whose tip
        // has not moved fast-forwards and cannot conflict at all: a conflict
        // therefore means the trunk moved after this branch was cut, which no
        // model is stronger or weaker at avoiding. Spending a better one on
        // the retry buys nothing, and it is the resolution — not the work —
        // that is outstanding. A task that genuinely cannot get past it still
        // ends stopped, and `retryAttempt` is what bounds that.
        if (result._tag === "Rejected") {
          yield* Effect.logWarning(
            `landing ${task.id} (${project.name}) rejected: ${result.detail}`,
          );
          yield* tracker.log(
            task.id,
            `foreman: this branch no longer merges into ${project.name}'s checkout, because the trunk moved after the branch was cut:\n\n${result.detail}\n\nReturned to the queue at the same rung. Merge the current trunk into this branch and resolve those paths before anything else — the work already on the branch may have been overtaken, so read what the trunk did to those files before assuming the branch's version is the one to keep.`,
          );
          yield* record(task, { _tag: "Conflicted" }, undefined);
          return yield* fleet.notify(
            "Landing failed",
            `${task.id} is behind ${project.name} — back in the queue to rebase`,
          );
        }

        // The branch broke the project. Nothing reached the checkout, so what
        // the task needs is the output — the next author's whole job is the
        // failure below.
        if (result._tag === "Broke") {
          yield* Effect.annotateCurrentSpan("verification", "broken");
          yield* Effect.logWarning(`landing ${task.id} broke ${project.name}'s verification`);
          yield* tracker.log(
            task.id,
            `foreman: merging this branch fails ${project.name}'s verification, so it was not landed and the task is back in the queue.\n\n${result.output}`,
          );
          yield* record(task, { _tag: "Broke" }, undefined);
          return yield* fleet.notify(
            "Landing reverted",
            `${task.id} broke ${project.name} — back in the queue`,
          );
        }

        // Both remaining verdicts end the task, and differ only in what foreman
        // may honestly say it did. `Present` wrote nothing and ran nothing, so
        // it claims neither a merge nor a verification. Two things reach it:
        // an interrupted landing whose merge had already gone in, and a branch
        // whose author named its claim exit and whose
        // reviewer confirmed it. The verdict cannot tell them apart — an empty
        // branch is contained by any checkout — so the label the author left
        // is what names the one in the log.
        if (result._tag === "Present") {
          yield* Effect.logInfo(
            `${task.id} (${project.name}) was already in the checkout; completing`,
          );
          yield* tracker.log(
            task.id,
            claimsAlreadyDone((yield* SubscriptionRef.get(state)).pipelines, task)
              ? `foreman: ${project.name}'s trunk already does what this task asked, and the reviewer confirmed it. Nothing was merged and nothing was verified — the backlog had outlived the work.`
              : isResearch(task)
                ? `foreman: this task's deliverable was a report, and the reviewer confirmed it against its evidence in the log. Nothing was merged and nothing was verified — there was no code to land.`
                : `foreman: ${project.name}'s checkout already contained this branch, so there was nothing to merge. An earlier landing put the commits in without reaching this step.`,
          );
        } else {
          if (!result.verified) {
            yield* tracker.log(
              task.id,
              `foreman: landed on git's exit code alone — ${project.name} names no verification command, or its checkout was already failing before the merge.`,
            );
          }

          // The one line in this file that records a write to a directory a
          // person also works in. Everything else foreman does happens in a
          // worktree it owns and can throw away.
          yield* Effect.logInfo(
            `landed ${task.id} (${project.name})${result.verified ? "" : ", unverified"}`,
          );
        }

        yield* record(task, { _tag: "Landed" }, undefined);
        yield* fleet.notify("Task landed", `${task.id} ${task.title}`);
        yield* teardown(task);
      }).pipe(Effect.catch((error) => Effect.logWarning(`landing ${task.id} failed: ${error}`)));
    });

    /**
     * Runs a check block's command on the task's branch tip, in the project's
     * proving ground, and records the run against that commit.
     *
     * A pass advances the task past the block for as long as the tip stays
     * there. A failure returns it to the queue a rung up with the output in its
     * log, as broken verification does at a landing: the next author's job is
     * the failure. A ground that is not ready says nothing about the branch, and
     * neither does a tip that moved while the command ran, so neither records
     * a run, and a later reading checks again.
     */
    const runCheck = Effect.fn("foreman.check")(function* (task: Item, block: CheckNode) {
      yield* Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (!project) return;
        const tip = yield* tipOf(task, project);
        if (tip === undefined) {
          return yield* Effect.logWarning(
            `checking ${task.id} at ${block.id}: ${labelFor(task.id)} is gone`,
          );
        }
        const base = yield* baseOf(task, project);
        if (base === undefined) {
          return yield* Effect.logWarning(
            `checking ${task.id} at ${block.id}: no commit its work started from`,
          );
        }

        const result = yield* repository.check(
          project.directory,
          tip,
          base,
          block.command,
          verifyDirectoryFor(project.name),
        );
        if (result._tag === "Held") {
          return yield* Effect.logWarning(
            `checking ${task.id} at ${block.id} held: ${result.detail}`,
          );
        }
        if ((yield* tipOf(task, project)) !== tip) {
          return yield* Effect.logWarning(
            `checking ${task.id} at ${block.id}: its work moved while ${block.command} ran`,
          );
        }

        const passed = result._tag === "Passed";
        const check = {
          project: task.project,
          task: task.id,
          node: block.id,
          command: block.command,
          commit: tip,
          ending: passed ? "passed" : "failed",
        } as const;
        yield* record(task, { _tag: "Checked", block, check }, undefined);
        if (passed) {
          if (!result.verified) {
            yield* tracker.log(
              task.id,
              `foreman: \`${block.command}\` fails at the commit its work started from as well, so it says nothing about this work, and the check ${block.id} passes it.`,
            );
          }
          return;
        }

        // The step wrote what the block's `failed` exit says; this reports it.
        const exit = block.exits.find((candidate) => candidate.id === "failed");
        const returns = exit?.to === QUEUE;
        yield* Effect.logWarning(`${task.id} failed the check ${block.id}`);
        yield* tracker.log(
          task.id,
          `foreman: the check ${block.id} ran \`${block.command}\` at ${tip}, and it failed${returns ? ", so the task is back in the queue" : ""}.\n\n${result.output}`,
        );
        if (returns) {
          yield* fleet.notify("Check failed", `${task.id} failed ${block.id} — back in the queue`);
        }
      }).pipe(Effect.catch((error) => Effect.logWarning(`checking ${task.id} failed: ${error}`)));
    });

    /**
     * Deletes the branches whose work the projects already have and no task
     * still refers to.
     *
     * A sweep rather than a step inside landing, because a merge is not the
     * only way a branch arrives in the checkout — you land one by hand and the
     * ref should go the same way. It runs every tick against the world as it
     * is, so nothing has to remember what it merged.
     *
     * What it may not sweep is a branch some task is still in the middle of,
     * because that ref is the only proof the task's author committed anything.
     * Delete it while the task is still in review and the next tick reads a
     * task with no branch, concludes nothing was written, and sends finished
     * work back to the queue.
     *
     * The reading that chose each branch spans several store and git reads
     * taken at different moments, so a dispatch from another process can land
     * between them and leave a live task's brand-new branch (empty, hence
     * "merged") in none of the lists. The store is therefore asked again at
     * delete time: only a task that is closed or gone loses its branch.
     */
    const closedNow = (task: string) =>
      records.lookup(task).pipe(
        Effect.map(
          Option.match({
            onNone: () => true,
            onSome: (item) => item.status === "done" || item.status === "canceled",
          }),
        ),
      );

    const tidy = (current: Interpretation) =>
      Effect.gen(function* () {
        yield* Effect.forEach(
          current.prunable,
          (entry) =>
            closedNow(entry.task).pipe(
              Effect.flatMap((closed) =>
                closed ? repository.remove(entry.directory, entry.branch) : Effect.succeed(false),
              ),
              Effect.flatMap((deleted) =>
                deleted
                  ? // Named rather than counted. A branch foreman deleted is the
                    // one thing about a prune anyone ever goes looking for
                    // afterwards, and there are only ever a handful in a tick.
                    Effect.logInfo(`pruned ${entry.branch} in ${entry.project}`)
                  : Effect.void,
              ),
              Effect.catch((error) =>
                Effect.logWarning(`pruning ${entry.branch} in ${entry.project} failed: ${error}`),
              ),
            ),
          { discard: true },
        );
      });

    /**
     * Returns claims that nobody is working on any more.
     *
     * Only a claim foreman's own agent made, which its author run records,
     * and only once no agent of the task is live and it has gone stale. A
     * claim made by hand or by another session is that person's to give up:
     * foreman cannot tell an abandoned one from one whose owner is away.
     */
    const reclaim = (current: Interpretation) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const cutoff = DateTime.subtract(now, { hours: settings.staleAfter });
        // A task before an idle block waits for the operator to wire it, and
        // keeps its claim and workspace until it can go on.
        const idle = new Set(
          current.placed.flatMap(({ task, placement }) =>
            placement._tag === "Idle" ? [task.id] : [],
          ),
        );

        yield* Effect.forEach(
          [
            ...current.working.filter(({ task }) => authoredBy(task) !== undefined),
            ...current.review.filter(({ task }) => reviewedBy(task) !== undefined),
          ].filter(
            ({ task, worker }) =>
              !idle.has(task.id) &&
              (worker === undefined || (worker.owner === "foreman" && worker.state === "gone")) &&
              DateTime.isLessThan(DateTime.fromDateUnsafe(task.lastActivityAt), cutoff),
          ),
          ({ task, worker }) =>
            Effect.gen(function* () {
              yield* tracker.log(
                task.id,
                `foreman: claim released — no activity since ${task.lastActivityAt.toISOString()}.`,
              );
              yield* records.release(task.id);
              // Only a workspace that still exists is taken down. A worker
              // whose workspace already closed leaves its worktree behind on
              // purpose: it may hold the interrupted agent's edits, and the
              // next author opens onto them.
              if (worker) yield* teardown(task);
              yield* Effect.logInfo(`reclaimed ${task.id} (${task.project})`);
            }).pipe(
              Effect.catch((error) => Effect.logWarning(`reclaiming ${task.id} failed: ${error}`)),
            ),
          { discard: true },
        );
      });

    /**
     * Puts the longest-waiting recoverable branch back in front of a reviewer.
     *
     * Everything else foreman does about a branch is reached through its task,
     * and these are branches with no task in the pipeline. Nothing
     * will pick them up, so nothing will pick them up next tick either: without
     * this they wait on an operator noticing a row, which is the manual step
     * this exists to delete.
     *
     * One per tick, oldest first, so the list works itself off in the order the
     * work was abandoned and never arrives as a burst of reviewers. It needs no
     * counter to do that: submitting the oldest is what makes the next tick see
     * a different oldest, and a tick that finds none does nothing.
     *
     * `submit`, not a dispatch. The review pass already orders reviews ahead of
     * new work and picks the rung off the ladder, and recovered work has no
     * claim to jump that. It runs while draining for the same reason the review
     * pass does: this is the pipeline emptying itself, not taking work on.
     */
    const recover = (current: Interpretation) =>
      Effect.gen(function* () {
        const oldest = current.unreviewed.find(recoverable);
        if (!oldest) return;
        yield* tracker.claim(oldest.task);
        yield* tracker.log(
          oldest.task,
          `foreman: ${oldest.task} is done, but ${oldest.branch} still holds commits ${oldest.project} never took, so the landing never completed. Nothing in the pipeline reaches a done task, so it is claimed again for its step to decide whether the work is worth landing.`,
        );
        yield* Effect.logInfo(`recovered ${oldest.task} (${oldest.project}) for review`);
      }).pipe(Effect.catch((error) => Effect.logWarning(`recovering a branch failed: ${error}`)));

    /**
     * Files the task one schedule has fired for, or does nothing when its
     * cadence has not reached its count.
     *
     * The window opens at the creation of the newest task the schedule filed,
     * or at the start of time, and the count is the landed work since then: the
     * tasks whose author run closed landed, excluding the schedule's own
     * filings, which are the cadence's bookkeeping rather than its work. When
     * the count reaches the cadence's `landed` and no filing is still open, one
     * task is filed with the rendered title and instructions, and waits for the
     * author gate like any task.
     */
    const fileOne = (project: string, schedule: Schedule) =>
      Effect.gen(function* () {
        const filed = yield* tracker.labeled(project, scheduleLabel(schedule.name));
        const since = filed.reduce<Date>(
          (latest, task) => (task.createdAt.getTime() > latest.getTime() ? task.createdAt : latest),
          new Date(0),
        );
        const closed = yield* records.closedSince(since);
        const landed = new Set<string>();
        for (const run of closed) {
          if (run.project !== project) continue;
          if (roleOf(run.work) !== "author") continue;
          const outcome = Option.getOrUndefined(run.outcome);
          if (outcome !== "committed" && outcome !== "answered") continue;
          if (filed.some((task) => task.id === run.task)) continue;
          landed.add(run.task);
        }
        const waiting = filed.some(
          (task) => task.status === "open" || task.status === "in_progress",
        );
        if (landed.size < schedule.every.landed || waiting) return;
        const title = yield* prompts.fill(schedule.title, { project, since: since.toISOString() });
        const description = yield* prompts.template(schedule.template, {
          project,
          since: since.toISOString(),
        });
        const id = yield* tracker.add({
          project,
          title,
          description,
          labels: [...(schedule.labels ?? []), scheduleLabel(schedule.name)],
        });
        yield* Effect.logInfo(`schedule ${schedule.name} filed ${id} for ${project}`);
      });

    /**
     * Fires every schedule of every open project the reading covers, after
     * settle. A paused project takes no step, schedules included.
     *
     * An intention is not work, and a schedule is the operator's intention to
     * repeat a pattern: it files, and the filed task then waits for the author
     * gate like any task. Nothing is held in memory between ticks, so a restart
     * fires from the same world the last tick did.
     */
    const fire = Effect.fn("foreman.fire")(function* (current: Interpretation) {
      const { policy } = current;
      yield* Effect.forEach(
        current.projects.filter((project) => !policy.projects[project.name]?.paused),
        (project) =>
          Effect.forEach(schedulesOf(policy, project.name), (schedule) =>
            fileOne(project.name, schedule).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  `the ${schedule.name} schedule of ${project.name} did not file: ${error}`,
                ),
              ),
            ),
          ),
        { concurrency: "unbounded" },
      );
    });

    const dispatchDiagnostic = (
      target: InterventionTarget,
      intent: DiagnosticIntent,
      rungName: string,
    ) =>
      Effect.gen(function* () {
        const task = yield* records.show(target.task.id);
        if (task.status === "done" || task.status === "canceled") return;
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
        yield* stopAgents(target.worker);
        if (reviewedBy(task) !== undefined) yield* records.endReview(task.id, "released");
        if (task.status !== "in_progress") yield* tracker.claim(task.id);
        yield* handReview(yield* records.show(task.id));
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
        const rung = (yield* seatsNow).ladder.find((candidate) => candidate.name === rungName);
        if (!rung) return;
        yield* stopAgents(target.worker);
        yield* records.clearDiagnostic(task.id);
        yield* records.release(task.id);
        yield* raiseFloor(task, rung);
        yield* handAuthor(yield* records.show(task.id), rung);
      });

    return {
      /** The dashboard state, replaced as a whole on every tick. */
      state,

      /** Reads and settles the world once, never stopping for a code change. `run` repeats it. */
      tick: Effect.asVoid(tick(Effect.succeed(false))),

      /**
       * Tells `run` to tick now instead of at the end of its poll interval. A
       * host calls it after a one-shot command changed the world from another
       * process, so the next reading shows what the command did.
       */
      wake: nudge,

      /** Reads the world once without acting on it. */
      read: readWorld.pipe(Effect.asVoid),

      /**
       * Runs until interrupted, or until `codeMoved` answers true. A host
       * whose code comes from a checkout foreman lands into passes a check of
       * that checkout (including its setup), and starts a new process on the
       * new code when `run` returns. A failing `codeMoved` fails the run so
       * the host can publish the failure and keep the loaded code.
       */
      run: <E = never, R = never>(
        codeMoved: Effect.Effect<boolean, E, R> = Effect.succeed(false),
      ) =>
        Effect.gen(function* () {
          yield* Effect.logInfo(
            `foreman up: over the open spaces' projects, polling every ${settings.pollInterval}s, policy in ${policyPath()}`,
          );
          yield* github.run(["auth", "status"]).pipe(
            Effect.as(Option.none<string>()),
            Effect.catch((error) => Effect.succeedSome(error.detail)),
            Effect.flatMap((reason) => Ref.set(signedOut, reason)),
          );
          yield* Effect.forkScoped(watchPolicy);
          while ((yield* tick(codeMoved)) === "ran") {
            yield* Effect.raceFirst(
              Effect.sleep(Duration.seconds(settings.pollInterval)),
              Queue.take(wake),
            );
          }
          yield* Effect.logInfo(
            "foreman's own code has a new commit: stopping so the host starts again on it",
          );
        }),

      /** Brings a task's workspace to the front so you can take over. */
      focus: (worker: Worker) => fleet.focus(worker),

      /** Runs the project's preview script in a task's worktree, and returns the terminal it runs in. */
      preview: (worker: Worker, script: string) => fleet.preview(worker, script),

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
          const worktree = newWorkspace(workspace, project, task.id) ?? project.directory;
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
              if (
                pipeline !== undefined &&
                isUnderReview(place(pipeline, factsOf(task, pipeline)))
              ) {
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
       * one and the stranded column shows the rest.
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
       */
      exit: (id: string, name: string, notes: Option.Option<string>) =>
        commanded(
          Effect.gen(function* () {
            const task = yield* records.show(id);
            yield* readWorld;
            const pipeline = runningPipeline(
              (yield* SubscriptionRef.get(state)).pipelines,
              task.project,
            );
            const open = openAgentOf(pipeline, task);
            if (open === undefined) return { _tag: "NoRun" } as const;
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
       * Answers an ask with one grant: the step it holds, on that one task,
       * counted once. The grant is an ordinary one, so the next tick takes the
       * step as it would for any granted task. It keeps covering the task until
       * the task is finished, so a rejected review's rerun is not asked again.
       */
      approve: (ask: Ask) =>
        commanded(
          updatePolicy(policyPath(), (policy) => grant(policy, ask.task.id, [ask.step], 1)).pipe(
            Effect.provideContext(platform),
            Effect.asVoid,
          ),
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
    } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make);
}



// Temporary re-exports while the split lands; dispatcher.ts is deleted at the end.
export {
  planFrom,
  candidatesFrom,
} from "./dispatcher/plan.ts";
export {
  placementIn,
  returnedFrom,
  workspaceOf,
  targetOf,
  occupancyOf,
  awaitingLanding,
  handoffExpired,
  readyToLand,
  strandedOf,
  newWorkspace,
  freeSlots,
  isBusy,
} from "./dispatcher/placement.ts";
export {
  type Climbing,
  decisionsOf,
  type DispatchFailure,
  type FailureReport,
  failedTasks,
  isUnread,
  waiting,
  recoverable,
  landedColumn,
  reviewable,
  ours,
  scopeRoster,
  isFleetWork,
  nextFailure,
} from "./dispatcher/fleet-state.ts";
export {
  type Active,
  type Ask,
  type Authored,
  type DecisionCause,
  EMPTY_FLEET,
  type FleetState,
  type Held,
  type Interpretation,
  type InterventionTarget,
  type Owned,
  type Park,
  type Plan,
  type PlannedCheck,
  type PlannedDispatch,
  type PlannedLanding,
  type Provider,
  type PullRequestLanding,
  type StaleRow,
  type Stranded,
  type Unreviewed,
  notAuthored,
} from "./dispatcher/model.ts";
