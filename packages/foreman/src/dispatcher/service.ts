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
import { Settings } from "../config.ts";
import { Registry } from "../registry.ts";
import {
  type AgentRole,
  type CloseOptions,
  Fleet,
  labelFor,
  type SpawnOptions,
  taskOf,
  type Worker,
} from "../fleet.ts";
import { directoryFor, verifyDirectoryFor } from "../paths.ts";
import { Prompts } from "../prompt.ts";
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
} from "../policy.ts";
import { policyPath, readPolicy, updatePolicy } from "../policy-file.ts";
import {
  createPullRequest,
  Github,
  mergePullRequest,
  pullRequestsOf,
  requiredChecksOf,
  reviewPullRequest,
} from "../github.ts";
import {
  closingLine,
  MERGEABLE,
  type PullRequestReading,
  readingOf,
  stepOf as pullRequestStep,
} from "../pull-request-landing.ts";
import { queueFrom } from "../queue.ts";
import { phaseOf } from "../task-phase.ts";
import {
  missingTarget,
  Repository,
  type Hold,
  type HoldReason,
  type ProjectHoldReason,
  type Stale,
  wrongBranch,
} from "../repository.ts";
import { Machine } from "../machine.ts";
import { Quota, type Usage, walledSeats } from "../quota.ts";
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
} from "../ladder.ts";
import { type BlockSeat, drawSeat, type PerRole, seatAt, taskWalls } from "../agent-rung.ts";
import { type Reviewer, type Seats, seatOf } from "../reviewers.ts";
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
} from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import {
  pipelineFor,
  pipelinesPath,
  projectPipeline,
  readPipelines,
  type ProjectPipeline,
} from "../pipeline-file.ts";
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
} from "../records.ts";
import { Tracker } from "../tracker.ts";
import { Refused, RegistryError, RepositoryError, TrackerError } from "../errors.ts";
import {
  authoredBy,
  directBase,
  authorClaim,
  reviewerNamed,
  routedRung,
  routedCommit,
  reviewedBy,
} from "../lap.ts";
import { hitWall, wallAccountOf } from "../harness.ts";
import { newRunFor } from "../run-record.ts";
import { openAgentOf, type RunEvent, type RunStep, stepOf, stoppedAt } from "../run-step.ts";
import { roleOf, type Charge, type Run } from "tasks";
import { openCheckouts, type Project, projectSet } from "../projects.ts";
import { schedulesOf, type Schedule } from "../policy.ts";

import {
  candidatesFrom,
  planFrom,
} from "./plan.ts";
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
} from "./placement.ts";
import {
  DispatcherState,
  makeDispatcherState,
  makeFailures,
} from "./state.ts";
import { makePolicyModule } from "./policy.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { makeWorld, reviewToken } from "./world.ts";
import { makeReading } from "./reading.ts";
import { makeDispatch } from "./dispatch.ts";
import { makeRunActions } from "./run-actions.ts";
import { makeLanding } from "./landing.ts";
import { makeSettle } from "./settle.ts";
import { makeCommands } from "./commands.ts";
import { makeIntervention } from "./intervention.ts";
import { makeMaintenance } from "./maintenance.ts";
import { dispatchFrom, type Dispatchable } from "./dispatch-plan.ts";
import {
  instrumentRun,
  killLogLine,
  makeAgents,
  runAttributes,
  runFor,
  spawnAs,
} from "./agents.ts";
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
} from "./fleet-state.ts";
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
} from "./model.ts";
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
    const landing = yield* provideState(makeLanding);
    const { landPullRequest, reviewSummary, land, runCheck } = landing;
    const settle = yield* provideState(makeSettle);
    const intervention = yield* provideState(makeIntervention);
    const { dispatchDiagnostic, dispatchFormalReview, raiseFloor, dispatchContinuation } =
      intervention;
    const maintenance = yield* provideState(makeMaintenance);
    const { tidy, reclaim, recover, fire } = maintenance;
    const commands = yield* provideState(makeCommands);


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
        yield* settle.settle(current, reading.seats);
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

      ...commands,
    } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make);
}
