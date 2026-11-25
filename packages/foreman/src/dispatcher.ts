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
import { checkoutRepo } from "./github-tracker.ts";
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

const runOutcomes = Metric.counter("foreman.run.outcomes", {
  description: "Settled agent runs by their closed task phase.",
  incremental: true,
});

/**
 * The task-log line a kill writes: the attempt note, plus the operator's
 * reason when one was given.
 *
 * Absence is carried as absence, so a kill with no reason writes the bare
 * attempt line, and a blank one writes it too — only real text earns a suffix.
 */
const killLogLine = (reason: Option.Option<string>): string => {
  const note = Option.getOrElse(reason, () => "").trim();
  const suffix = note === "" ? "" : `: ${note}`;
  return `foreman: operator killed this attempt${suffix}`;
};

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
    // The GitHub repo of each project, read from its checkout and never stored.
    const repoOf = yield* checkoutRepo(fleet, repository);
    // The pull-request calls run on the `Github` the trackers share.
    const github = yield* Github;
    // Why `gh` is not signed in, asked once when `run` starts: a sign-in
    // changes only by the operator's hand, and asking each tick costs a process
    // per GitHub project. While it is set, every GitHub project reads
    // unreachable with this reason, and a restart asks again. A one-shot
    // command never runs the loop, so it does not ask; its GitHub reads fail
    // with gh's own error instead.
    const signedOut = yield* Ref.make(Option.none<string>());
    // The registry the ladder and reviewers are read from every tick.
    const registry = yield* Registry;
    // The blind-seat warning last logged, so a steady set is logged once.
    const lastBlind = yield* Ref.make<string | undefined>(undefined);

    const runAttributes = (
      task: Pick<Item, "id" | "project" | "labels" | "runs" | "charges">,
      rung: Seat,
      role: AgentRole,
      ladder: Ladder,
    ) => ({
      task: task.id,
      project: task.project,
      rung: rung.name,
      model: rung.model ?? rung.harness,
      role,
      // A reviewer has no level, so its attempt counts its own runs alone.
      attempt:
        attemptsOf(task, role === "author" ? levelPeers(ladder, rung.name) : [rung.name]) + 1,
      labels: task.labels.join(","),
    });

    const instrumentRun = <A, E, R>(
      task: Pick<Item, "id" | "project" | "labels" | "runs" | "charges">,
      rung: Seat,
      role: AgentRole,
      ladder: Ladder,
      effect: Effect.Effect<A, E, R>,
    ) => {
      const attributes = runAttributes(task, rung, role, ladder);
      return effect.pipe(Effect.tap(() => Effect.annotateCurrentSpan(attributes)));
    };

    const state = yield* SubscriptionRef.make(EMPTY_FLEET);

    // The policy file is read and written from inside the loop, so its file
    // system is taken once here rather than required of every method.
    const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

    // The one piece of in-process state: the world does not record foreman's own attempts. A dispatch
    // failure is only observed by trying, and the trying is what must stop —
    // the worktree that made `open` fail will still exist next tick, so a
    // second attempt learns nothing. Two identical failures move the task to a
    // decision instead of a third attempt. A restart forgets the tally, which
    // costs the dispatcher two attempts to relearn it; the tasks themselves stay
    // safe in the queue either way.
    const dispatchFailures = yield* Ref.make(new Map<string, DispatchFailure>());

    // Whether the accounts have been read at all yet. A fleet that has just
    // started has nothing to say about them, and "no reading" and "nothing
    // left" are not distinguishable on a dashboard — so the first tick asks
    // whatever the fleet is doing, and one that is not running then stops. One probe per
    // process, which is also what makes a restart show the accounts without
    // the operator having to start the fleet to see them.
    const everProbed = yield* Ref.make(false);

    // The poll interval is how long foreman waits to notice something nobody
    // told it about. An operator pressing a key told it, so that case has no
    // reason to wait at all — the loop takes whichever arrives first. Sliding
    // and one deep: a burst of keystrokes means one tick, not a backlog of
    // them, because each tick already reads the whole world.
    const wake = yield* Queue.sliding<void>(1);
    const nudge = Queue.offer(wake, undefined).pipe(Effect.asVoid);

    /** Runs an operator's command, then lets the loop see what it changed. */
    const commanded = <A, E, R>(command: Effect.Effect<A, E, R>) =>
      command.pipe(Effect.tap(() => nudge));

    /**
     * Rewrites the policy file. A write that fails is logged and dropped: the
     * file is the operator's, and the worst a lost write costs is one grant
     * admitting a task it already admitted, or expiring a pass late.
     */
    const writePolicy = (change: (policy: Policy) => Policy) =>
      updatePolicy(policyPath(), change).pipe(
        Effect.provideContext(platform),
        Effect.asVoid,
        Effect.catchCause(Effect.logWarning),
      );

    /**
     * Puts the policy file's current contents into the published reading, and
     * says whether that changed it. A tick spends seconds reading the world,
     * and the operator's click should not wait for it: the policy is one local
     * file, so it is published on its own. The tick still reads the file itself
     * for the decisions it makes.
     */
    const publishPolicy = Effect.gen(function* () {
      const { policy, error } = yield* readPolicy(policyPath()).pipe(
        Effect.provideContext(platform),
      );
      const text = (p: Policy, e: string | undefined) => JSON.stringify([p, e]);
      const before = yield* SubscriptionRef.get(state);
      if (text(before.policy, before.policyError) === text(policy, error)) return false;
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        policy,
        policyError: error,
      }));
      return true;
    });

    /**
     * Publishes each change to the policy file as it happens, then wakes the
     * loop so the next tick acts on it. A change to the pipelines file only
     * wakes the loop, because every tick reads that file. The directory is
     * watched, not the files, because writes use atomic rename. A pipelines
     * file outside the policy's directory, and a watcher that cannot start,
     * cost only the delay: the poll still reads both files.
     */
    const watchPolicy = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const file = policyPath();
      const drawn = paths.basename(pipelinesPath());
      yield* fs.makeDirectory(paths.dirname(file), { recursive: true });
      yield* fs.watch(paths.dirname(file)).pipe(
        Stream.runForEach((event) => {
          const name = paths.basename(event.path);
          if (name === paths.basename(file)) {
            return publishPolicy.pipe(Effect.flatMap((changed) => (changed ? nudge : Effect.void)));
          }
          return name === drawn ? nudge : Effect.void;
        }),
      );
    }).pipe(
      Effect.provideContext(platform),
      Effect.catchCause((cause) => Effect.logWarning("policy watcher stopped", cause)),
    );

    /** Records that each grant among `permits` took on a task, once the step they allowed has run. */
    const admitted = (permits: ReadonlyArray<Permit>, task: string) => {
      const grants = permits.flatMap((given) =>
        given._tag === "Granted" && given.admits ? [given.scope] : [],
      );
      return grants.length === 0
        ? Effect.void
        : writePolicy((policy) => grants.reduce((next, scope) => admit(next, scope, task), policy));
    };

    /**
     * Records a dispatch failure against its task, and says so in the log once
     * per failure rather than once per tick.
     *
     * The first failure is news and is logged. The second identical failure is
     * a decision: logged once with the count, and from there the task is held
     * out of the queue and surfaced in decisions. A different failure resets
     * the tally, because it is a new fact rather than a repeat.
     */
    const recordFailure = (task: string, error: unknown) =>
      Ref.modify(dispatchFailures, (current) => {
        const detail = String(error);
        const { failures: next, count, report } = nextFailure(current, task, detail);
        const log =
          report === "first"
            ? Effect.logWarning(`dispatching ${task} failed: ${detail}`)
            : report === "repeat"
              ? Effect.logWarning(
                  `dispatching ${task} failed ${count} times: ${detail} — stopped retrying; retry once the cause is cleared`,
                )
              : Effect.void;
        return [log, next] as const;
      }).pipe(Effect.flatten);

    /** Forgets a task's dispatch failures, so a retry starts the tally over. */
    const clearFailure = (task: string) =>
      Ref.update(dispatchFailures, (current) => {
        if (!current.has(task)) return current;
        const next = new Map(current);
        next.delete(task);
        return next;
      });

    /**
     * Reads the world once and publishes it, acting on nothing.
     *
     * The first half of every tick, and the whole of what a one-shot command
     * needs before it acts on a row: the command line holds no dashboard, so
     * this is how it learns which rows exist.
     */
    const read = (reading: SeatsReading) =>
      Effect.gen(function* () {
        const seats = reading._tag === "Usable" ? reading.seats : NO_SEATS;
        // Read once and handed to both readings. A tick observes twice — before
        // it acts, and again on fresh eyes before it fills — while an allowance
        // moves on the order of hours, so asking each provider twice a poll
        // would be a request every few seconds for a number that cannot have
        // changed between them.
        //
        // Forked rather than awaited, because it is the slowest read in the tick
        // and the last one any decision needs: a provider is asked over the
        // network, while everything below is a local store or a git checkout.
        // Waiting for it first is the tick standing still for as long as the
        // slowest account takes to answer. It is still this tick's reading — the
        // join is before anything interprets it — so nothing is decided from a
        // probe that finished during an earlier tick.
        //
        // Asked at all only where the answer has a consumer. A fleet that is not
        // running dispatches nothing, so no gate reads an allowance, and the
        // spent accounts in attention are not what stopped it — the policy is,
        // and the published reading already says so. Probing on regardless is a
        // network request every poll to explain a halt that has another cause.
        // The policy is the previous reading's: a pause takes one poll to stop
        // the probes, and the probe is all that lags.
        const previousPolicy = (yield* SubscriptionRef.get(state)).policy;
        const wanted = modeOf(previousPolicy) === "running" || !(yield* Ref.get(everProbed));
        if (wanted) yield* Ref.set(everProbed, true);
        const probing = yield* Effect.forkChild(
          wanted ? readProviders(seats) : Effect.succeed<ReadonlyArray<Provider>>([]),
        );
        const observation = yield* observe(seats);
        // A tick that did not ask carries the last answer rather than publishing
        // an empty set, because "not read" and "no accounts" look identical on a
        // dashboard and only one of them is true. Carried for the view alone:
        // the gate that reads an allowance runs only while the fleet is
        // running, and a running fleet probes on every tick, so no
        // dispatch is ever decided from a reading this line kept.
        const previous = yield* SubscriptionRef.get(state);
        const providers = wanted ? yield* Fiber.join(probing) : previous.providers;

        const interpreted = yield* interpret(observation, providers);
        const current =
          reading._tag === "Usable" ? interpreted : withLadderHold(interpreted, reading.reason);
        yield* SubscriptionRef.set(state, current);
        // The file may have changed after this reading took its copy, and then
        // this set overwrote the watcher's newer copy, so publish the file again.
        yield* publishPolicy;
        return { current, providers };
      });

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
     * A rung or reviewer whose account cannot be named is dispatched blind:
     * foreman cannot ask whether it has room left, so the fleet learns it is
     * out of quota by spending a run on it. Not an error, and the operator is
     * the one who can say which plan a bare harness is signed in to, so the
     * warning names the seats. Logged when the set changes, not every poll.
     */
    const warnBlind = (ladder: Ladder, reviewers: ReadonlyArray<Reviewer>) =>
      Effect.gen(function* () {
        const blind = [...dispatchableRungs(ladder), ...reviewers]
          .filter((seat) => providerOf(seat) === undefined)
          .map((seat) => `"${seat.name}"`);
        const note = blind.length === 0 ? undefined : blind.join(", ");
        if (note === (yield* Ref.get(lastBlind))) return;
        yield* Ref.set(lastBlind, note);
        if (note !== undefined) {
          yield* Effect.logWarning(
            `no provider derivable for ${note} in the registry — set "provider" on each so foreman can read its remaining quota before dispatching`,
          );
        }
      });

    /** A registry that cannot be read refuses as an unusable ladder does, naming the read. */
    const registryUnreadable = (error: RegistryError) =>
      new Refused({ detail: `registry unreadable: ${error.detail}` });

    /**
     * The ladder and the reviewers, read from the registry as one reading, or
     * refused with the reason they cannot dispatch. Every hand command reads
     * through here, so a command refuses on an unusable ladder instead of
     * acting on it.
     */
    const seatsNow = Effect.gen(function* () {
      const ladder = yield* registry.readLadder.pipe(Effect.mapError(registryUnreadable));
      const reviewers = yield* registry.readReviewers.pipe(Effect.mapError(registryUnreadable));
      const problem = ladderProblem(ladder);
      if (problem !== undefined) return yield* new Refused({ detail: problem });
      return { ladder, reviewers } satisfies Seats;
    });

    /**
     * A tick's reading of the ladder: `Usable` with its seats, or `Unusable`
     * with the reason. Read every tick, so `foreman ladder disable` and a
     * reviewer edit reach the next dispatch with no restart, and serve keeps
     * running when the ladder cannot dispatch.
     */
    const readSeats = seatsNow.pipe(
      Effect.tap(({ ladder, reviewers }) => warnBlind(ladder, reviewers)),
      Effect.map((seats): SeatsReading => ({ _tag: "Usable", seats })),
      Effect.catchTag("Refused", (refused) =>
        Effect.succeed<SeatsReading>({ _tag: "Unusable", reason: refused.detail }),
      ),
    );

    /** The seats an unusable ladder is observed with: none, so nothing is offered or chosen. */
    const NO_SEATS: Seats = { ladder: [], reviewers: [] };

    /** The world read as a tick reads it, for a command that reads without acting. */
    const readWorld = readSeats.pipe(Effect.flatMap(read));

    /**
     * Holds every open project for the ladder's reason, over the reading this
     * tick took. The rows it adds are the only ones that name the ladder, so a
     * reading that is usable publishes none.
     */
    const withLadderHold = (current: Interpretation, reason: string): Interpretation => ({
      ...current,
      held: [
        ...current.held,
        ...current.projects.map((project): Held => ({
          project: project.name,
          reason: "ladder",
          detail: reason,
        })),
      ],
    });

    /**
     * What each account behind the ladder has left of its allowance.
     *
     * A provider foreman could not read is carried to the dashboard but never
     * counted as spent: an unreachable usage endpoint is foreman's own network
     * trouble, and stopping the fleet on it would be the opposite of what the
     * gate is for. Its rungs stay dispatchable and an agent meets the wall
     * itself.
     */
    const readProviders = (seats: Seats) =>
      Effect.forEach(
        providersOf(seats.ladder, seats.reviewers),
        (provider) =>
          quota.usage(provider).pipe(
            Effect.map((usage): Provider => ({
              provider,
              plan: usage.plan,
              allowances: usage.allowances,
              rungs: rungsOn(seats.ladder, provider),
              reviewers: seatsOn(seats.reviewers, provider),
              unreadable: undefined,
            })),
            Effect.catch((error) =>
              (error.permanent
                ? // A permanent failure — an account with no usage source, a
                  // missing credential, an expired token — repeats on every poll,
                  // so it is carried to the dashboard and never logged. Only a
                  // transient one, which may clear by itself, is worth a line.
                  Effect.void
                : Effect.logWarning(`quota unreadable for ${provider}: ${error.detail}`)
              ).pipe(
                Effect.as<Provider>({
                  provider,
                  plan: undefined,
                  allowances: [],
                  rungs: rungsOn(seats.ladder, provider),
                  reviewers: seatsOn(seats.reviewers, provider),
                  unreadable: error.detail,
                }),
              ),
            ),
          ),
        { concurrency: "unbounded" },
      );

    /**
     * One reading of the world, holding only what every consumer of it needs.
     *
     * The tick reads twice — the passes between the two write to the store and
     * to git, so what fill decides from must be read after them — and this is
     * the part both readings pay for. Everything here gates a dispatch: `held`
     * passes a project over, `branches` says which reviews have a diff behind
     * them, and the focus scope decides the reserved slot. The columns that
     * only a person looks at are read in `interpret` instead, so the second
     * reading does not pay for them.
     */
    const observe = (seats: Seats) =>
      Effect.gen(function* () {
        // The roster is every dispatcher's: the fleet lists every task's workers
        // whoever started them, and a label records no ownership — two
        // foremen against different configs are not competing for the same
        // slots. The checkout a workspace's worktree belongs to is what the
        // config's project set scopes, and the fleet reports it, so ownership is
        // settled before the store is asked anything. Scoping by the task's
        // project instead means one store read per workspace on the machine
        // before knowing whether any of them is this dispatcher's — and it cannot
        // classify a workspace whose task has been deleted at all.
        const everyone = yield* fleet.roster;
        const resolved = yield* resolveProjects(everyone);

        // The operator's policy, read every pass so an edit takes effect on the
        // next one.
        const { policy, error: policyError } = yield* readPolicy(policyPath()).pipe(
          Effect.provideContext(platform),
        );

        // Each project's tracker reads its tasks once for this reading. A
        // project whose tracker did not answer leaves the project set: none of
        // its workers is ours this reading, so none settles or reads as an
        // orphan, and none of its branches is swept, because the tracker that
        // would say which tasks still hold them said nothing.
        const unreachable = yield* Effect.forEach(resolved.projects, (project) =>
          Effect.gen(function* () {
            const reason = yield* Ref.get(signedOut);
            if (trackerOf(policy, project.name) === "github" && Option.isSome(reason)) {
              return yield* new TrackerError({ command: "gh auth status", detail: reason.value });
            }
            yield* tracker.refresh(project.name);
          }).pipe(
            Effect.as<ReadonlyArray<Held>>([]),
            Effect.catch((error) =>
              Effect.logWarning(`holding ${project.name}: ${error.message}`).pipe(
                Effect.as<ReadonlyArray<Held>>([
                  { project: project.name, reason: "unreachable", detail: error.message },
                ]),
              ),
            ),
          ),
        ).pipe(Effect.map((rows) => rows.flat()));
        const projects = resolved.projects.filter(
          (project) => !unreachable.some((held) => held.project === project.name),
        );
        const { ambiguous } = resolved;
        const open = new Set(projects.filter((project) => project.open).map((p) => p.name));
        const roster = ours(everyone, new Set(projects.map((project) => project.directory)));

        // Every workspace's task, read once. The roster is joined to the store
        // rather than filtered through status queries, because a task leaves a
        // column's status at the exact moment it moves to another — the durable
        // join is what lets work that has reached a terminal state still be
        // settled.
        //
        // A store that would not answer is not an answer: the workspace is left
        // out of this reading entirely and the next tick asks again. Only
        // `lookup` returning nothing is a fact, and it makes the workspace an
        // orphan below.
        const scopedNames = new Set(projects.map((project) => project.name));
        const readings = yield* Effect.forEach(roster, (worker) =>
          records.lookup(worker.task).pipe(
            Effect.map((task) => [{ worker, task }] as const),
            Effect.catch((error) =>
              Effect.logWarning(`skipped worker ${worker.task}: ${error}`).pipe(
                Effect.as<ReadonlyArray<{ worker: Worker; task: Option.Option<Item> }>>([]),
              ),
            ),
          ),
        ).pipe(
          Effect.map((entries) => entries.flat()),
          // A hand worker has no checkout to be scoped by, so its task's project
          // decides whether it is this dispatcher's to count.
          Effect.map((entries) =>
            entries.filter(
              ({ worker, task }) =>
                worker.owner === "foreman" ||
                (Option.isSome(task) && scopedNames.has(task.value.project)),
            ),
          ),
        );

        // Each checkout's tip and its uncommitted paths. A task that works in the
        // operator's checkout starts only from a clean tree, and a task on the
        // operator's own branch reads its work at that tip. A checkout that cannot
        // answer is held as unreadable, so nothing starts or lands there.
        type CheckoutState = {
          readonly project: string;
          readonly changes: ReadonlyArray<string>;
          readonly head: string | undefined;
          readonly unanswered: string | undefined;
        };
        const checkoutStates = yield* Effect.forEach(
          projects,
          (project): Effect.Effect<CheckoutState> =>
            Effect.all([
              repository.changes(project.directory),
              repository.head(project.directory),
            ]).pipe(
              Effect.map(([changes, head]): CheckoutState => ({
                project: project.name,
                changes,
                head,
                unanswered: undefined,
              })),
              Effect.catch((error: RepositoryError): Effect.Effect<CheckoutState> =>
                Effect.succeed({
                  project: project.name,
                  changes: [],
                  head: undefined,
                  unanswered: error.detail,
                }),
              ),
            ),
        );
        const changes: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
          checkoutStates
            .filter((entry) => entry.unanswered === undefined && entry.changes.length > 0)
            .map((entry) => [entry.project, entry.changes] as const),
        );
        const unanswered = checkoutStates.flatMap((entry): ReadonlyArray<Held> =>
          entry.unanswered === undefined
            ? []
            : [{ project: entry.project, reason: "unreadable", detail: entry.unanswered }],
        );
        const heads = new Map(checkoutStates.map((entry) => [entry.project, entry.head] as const));

        // Which checkouts the operator is presently working in. Read every tick
        // like everything else: you clean a tree up between two ticks and the
        // project comes back on its own. The reason rides along, because a hold
        // that clears itself and one that needs a hand-run command must not read
        // the same on the dashboard.
        const checkouts = yield* Effect.forEach(projects, (project) =>
          repository.isFree(project.directory).pipe(
            Effect.map((result: Hold): ReadonlyArray<Held> =>
              result._tag === "Clean"
                ? []
                : [
                    {
                      project: project.name,
                      reason: result.reason,
                      detail: result.detail,
                      ...(result.branch === undefined ? {} : { branch: result.branch }),
                    },
                  ],
            ),
            // A checkout foreman cannot read is a checkout it must not merge
            // into either, so an unreadable repository is held rather than free.
            Effect.catch((error: RepositoryError) =>
              Effect.logWarning(`holding ${project.name}: ${error}`).pipe(
                Effect.as<ReadonlyArray<Held>>([
                  {
                    project: project.name,
                    reason: "unreadable",
                    detail: error.detail,
                  },
                ]),
              ),
            ),
          ),
        ).pipe(
          Effect.map((rows) =>
            rows.reduce<ReadonlyArray<Held>>((all, row) => [...all, ...row], []),
          ),
        );
        // Tasks name a project, not a directory, so a name two checkouts share
        // is held rather than guessed at; closing one of the spaces resolves it.
        const checkoutHolds: ReadonlyArray<Held> = [
          ...checkouts,
          ...unreachable,
          ...unanswered,
          ...ambiguous.map((one): Held => ({
            project: one.name,
            reason: "ambiguous",
            detail: `two checkouts are named ${one.name}: ${one.directories.join(", ")}`,
          })),
        ];

        // Every claimed task across every tracker, then split: managed projects
        // keep flowing through settle and fill; the rest surface as stranded so
        // closing a project's last space cannot silence mid-pipeline work. A
        // per-project claim query never asks for a project that has left the
        // managed set, which is exactly the silence this reading closes.
        // Placement later splits working authors from tasks under review.
        const everywhere = yield* records.claimedEverywhere;
        // Open-or-running is judged before the unreachable filter: a project whose
        // tracker failed this reading is held, not stranded. An ambiguous name is
        // open too, so it is managed here even though no one checkout is picked.
        const managedNames = new Set(
          [...resolved.projects, ...resolved.ambiguous].map((entry) => entry.name),
        );
        const reachable = new Set(projects.map((project) => project.name));
        const inFlight = everywhere.filter((task) => reachable.has(task.project));
        const stranded = strandedOf(everywhere, managedNames);
        // One query, gated by the task store: `ready` returns a task only once every task
        // blocking it is done, whichever project that blocker lives in. The
        // allowlist is applied afterwards, to the tasks store's answer rather than to the
        // question, so a blocker outside the fleet still holds its dependents.
        const queue = yield* records.ready(Option.none());
        // The queue ranks by the epics over its own tasks; a board groups the
        // claimed tasks by theirs too.
        const epics = yield* records.epicsOver([...queue, ...inFlight]);

        // Each project's pipeline, read with the policy and checked against the
        // ladder on every pass: a ladder edit can make a drawing invalid.
        const drawings = yield* readPipelines(pipelinesPath()).pipe(
          Effect.provideContext(platform),
        );
        const offers = offersOf(seats);
        // One expansion per project: instruction names come from those readings.
        const projectReadings = projects.map(
          (project) => [project.name, pipelineFor(drawings.value, project.name)] as const,
        );
        const instructionSources = [
          ...projectReadings.flatMap(([, reading]) =>
            reading._tag === "Expanded" ? [reading.pipeline] : [],
          ),
        ];
        const instructions = yield* prompts.instructions(
          instructionSources.flatMap(instructionNames),
        );
        const pipelines: ReadonlyMap<string, ProjectPipeline> = new Map(
          projectReadings.map(([name, reading]) => [
            name,
            projectPipeline(reading, drawings.error, offers, instructions),
          ]),
        );
        const targetHolds = yield* Effect.forEach(projects, (project) => {
          const pipeline = runningPipeline(pipelines, project.name);
          return pipeline === undefined ? Effect.succeed([]) : targetHoldsOf(project, pipeline);
        }).pipe(Effect.map((rows) => rows.flat()));
        const scopes = yield* scopesOf(policy.grants, records.lookup, records.children);

        // Foreman's branches, in every project. One read, three questions: which
        // branches nothing in the pipeline accounts for, whether a task handed
        // back for review has anything on it, and which refs the sweep may
        // delete. One read keeps these answers consistent.
        const branches = yield* eachProject(projects, (project) =>
          repository.branches(project.directory).pipe(
            Effect.map((refs) =>
              refs.flatMap((ref) => {
                const task = taskOf(ref.branch);
                return task
                  ? [
                      {
                        ...ref,
                        project: project.name,
                        directory: project.directory,
                        task,
                      },
                    ]
                  : [];
              }),
            ),
          ),
        );

        // An approval is bound to the commit the reviewer read, so every task
        // carries the tip its work has in this reading: its branch's, or, for a
        // direct task, the checkout's while it holds the checkout.
        const tips = new Map(branches.map((entry) => [entry.task, entry.tip] as const));

        const withTip = (task: Item): Item => ({
          ...task,
          tip:
            workspaceOf(pipelines, task) === "none"
              ? occupies(pipelines, task)
                ? heads.get(task.project)
                : undefined
              : tips.get(task.id),
        });

        const tipped = inFlight.map(withTip);
        const claimed = tipped.filter((task) => !isUnderReview(placementIn(pipelines, task)));
        const reviewing = tipped.filter((task) => isUnderReview(placementIn(pipelines, task)));

        const occupancy = occupancyOf(pipelines, [...claimed, ...reviewing, ...queue]);

        // The pull request of each task at a pull-request land block, and of
        // each queued task such a landing returned (`returnedFrom`). It is the
        // world's record of that landing, so it is read like git, every reading. A
        // returned task costs one `gh` call per reading until it is claimed again
        // or its branch is gone, because its reason is read from that pull request.
        const tippedQueue = queue.map(withTip);
        const pullRequests = new Map(
          yield* Effect.forEach([...claimed, ...reviewing, ...tippedQueue], (task) => {
            const placement = placementIn(pipelines, task);
            const land =
              placement._tag === "At" && placement.node.kind === "land"
                ? placement.node
                : returnedFrom(pipelines, task);
            const project = projects.find((candidate) => candidate.name === task.project);
            return land?.how === "pull-request" && project !== undefined
              ? readPullRequest(task, project, policy).pipe(
                  Effect.map((reading) => [[task.id, reading] as const]),
                )
              : Effect.succeed([]);
          }).pipe(Effect.map((entries) => entries.flat())),
        );

        // The page of each task in hand, for the front ends. It comes from the
        // read the refresh above made, so it asks nothing new.
        const urls = new Map(
          yield* Effect.forEach([...claimed, ...reviewing, ...queue], (task) =>
            tracker.url(task.id).pipe(
              Effect.map(
                Option.match({ onNone: () => [], onSome: (url) => [[task.id, url] as const] }),
              ),
              Effect.orElseSucceed(() => []),
            ),
          ).pipe(Effect.map((entries) => entries.flat())),
        );

        return {
          projects,
          open,
          readings: readings.map(({ worker, task }) => ({
            worker,
            task: Option.map(task, withTip),
          })),
          roster,
          held: [...checkoutHolds, ...targetHolds, ...occupancy],
          seats,
          claimed,
          reviewing,
          stranded,
          epics,
          queue: tippedQueue,
          policy,
          policyError,
          pipelines,
          scopes,
          branches,
          changes,
          pullRequests,
          urls,
          everyProject: resolved.projects,
        } as const;
      });

    type Observation = Effect.Success<ReturnType<typeof observe>>;
    type Dispatchable = ReturnType<typeof dispatchFrom>;
    /** The tick's ladder and reviewers, or why they cannot dispatch. */
    type SeatsReading =
      | { readonly _tag: "Usable"; readonly seats: Seats }
      | { readonly _tag: "Unusable"; readonly reason: string };

    /**
     * Everything one reading of the world implies, without asking it again.
     *
     * Pure, because that is what lets the narrow reading fill feeds on and the
     * wide one the dashboard draws be the same answer by construction rather
     * than by two code paths agreeing. Nothing here may reach for the store or
     * git: a value that needs another read belongs in `interpret`.
     */
    const dispatchFrom = (
      observation: Observation,
      providers: ReadonlyArray<Provider>,
      failed: ReadonlyArray<readonly [string, DispatchFailure]>,
    ) => {
      const {
        projects,
        open,
        readings,
        roster,
        seats,
        held: observedHeld,
        claimed,
        reviewing,
        stranded,
        epics,
        queue,
        policy,
        policyError,
        pipelines,
        scopes,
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
      const committed = new Set([
        ...branches.filter((entry) => !entry.empty).map((entry) => entry.task),
        ...[...claimed, ...reviewing]
          .filter(
            (task) =>
              workspaceOf(pipelines, task) === "none" &&
              task.tip !== undefined &&
              task.tip !== directBase(task),
          )
          .map((task) => task.id),
      ]);

      // A branch the trunk has overtaken, under a task still in review. The
      // branch cannot land, so the review of it cannot be applied either — the
      // review pass holds it out and the operator decides instead. Only a task at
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
          (first, second) =>
            first.task.lastActivityAt.getTime() - second.task.lastActivityAt.getTime(),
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
      const { queue: ordered, yours } = queueFrom({
        ready: queue,
        ladder: seats.ladder,
        projects: [...open],
        epics,
        failed: failedIds,
        now: new Date(),
      });

      const active = (items: ReadonlyArray<Item>) =>
        items.map(
          (task) =>
            ownedByTask.get(task.id) ?? {
              task,
              worker: undefined,
              kind: reviewedBy(task) ?? authoredBy(task),
            },
        );

      // One mapping, three columns. working and review each take a slice of
      // these, and decisionsOf reads the vanished-worker rows off the same
      // arrays rather than mapping the lists a second time.
      // Where each task stands in its project's pipeline.
      const placed = [...ordered, ...yours, ...claimed, ...reviewing].map((task) => ({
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
      const reviewingActive = active(reviewing);
      const exitGone = active(claimed).flatMap((row): ReadonlyArray<Active> => {
        const reason = gone.get(row.task.id);
        return reason === undefined
          ? []
          : [{ ...row, cause: { _tag: "ExitGone", detail: reason } }];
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
        review,
      } = candidatesFrom({
        claimed: claimedActive,
        reviewing: reviewingActive,
        queue: ordered,
        committed,
        pipelines,
        seats,
        walled,
        held,
      });

      // Planned here, from the reading the gates read, so the asks a reading
      // shows and the dispatches fill makes are the same plan by construction.
      const plan = planFrom(
        {
          workers,
          outOfQuota,
          queue: unparked,
          held,
          review,
          policy,
          scopes,
          pipelines,
          placed,
          changes,
          pullRequests,
        },
        failedIds,
        new Set(stale.map((row) => row.task.id)),
      );

      return {
        projects: everyProject,
        urls,
        pullRequests,
        workers,
        owned,
        held,
        orphans,
        providers,
        outOfQuota,
        queue: ordered,
        yours,
        stranded,
        working: claimedActive,
        ...reviews,
        dispatches: plan.dispatches,
        lands: plan.lands,
        merging: new Set(
          plan.lands.flatMap((land) => (land.pullRequest?.merge === true ? [land.task.id] : [])),
        ),
        checks: plan.checks,
        parks,
        asks: plan.asks,
        pipelines,
        placed,
        epics,
        committed,
        prunable,
        stale,
        // A task whose dispatch failed is that decision, not whatever its
        // leftover workspace or label would name it — so it is filtered out
        // of the ordinary kinds rather than shown twice. The failures that
        // have no row here yet are read back in `interpret`.
        // A returned task's kept workspace is that decision, not an orphaned one.
        decisions: [
          ...decisionsOf(claimedActive, reviewingActive, owned).filter(
            ({ task }) => !returnedIds.has(task.id),
          ),
          ...exitGone,
          ...returned,
        ].filter((decision) => !failedIds.has(decision.task.id)),
        policy,
        policyError,
        scopes,
      };
    };

    /** What fill decides from: one reading, narrowed to what a dispatch turns on. */
    const readDispatch = (providers: ReadonlyArray<Provider>, seats: Seats) =>
      Effect.gen(function* () {
        const failed = failedTasks(yield* Ref.get(dispatchFailures));
        // Read once per tick, for fill alone: which rung of a level is next
        // in turn turns no gate, so the wide reading has no use for it.
        const lastStarts = yield* records.lastStarts;
        return {
          ...dispatchFrom(yield* observe(seats), providers, failed),
          lastStarts,
        };
      });

    /**
     * Everything one observation implies, including what only a person reads.
     *
     * `dispatchFrom` plus the columns a dashboard draws and nothing decides
     * from — which cost a store read per branch and a `git status` per
     * worktree, and are why the tick's second reading calls `dispatchFrom`
     * directly instead of coming back through here.
     */
    const interpret = (observation: Observation, providers: ReadonlyArray<Provider>) =>
      Effect.gen(function* () {
        const failed = failedTasks(yield* Ref.get(dispatchFailures));
        const current = dispatchFrom(observation, providers, failed);
        const { claimed, reviewing, queue, branches, projects } = observation;
        const { committed } = current;
        const ownedByTask = new Set(current.owned.map((entry) => entry.task.id));

        // Everything below is read for a person to look at rather than for a
        // dispatch to turn on, which is why it is here and not in `dispatchFrom`:
        // the tick's second reading skips all of it.
        const landed = yield* eachProject(projects, (project) => records.landed(project.name));

        const now = yield* DateTime.now;

        const workCandidates = new Map(
          [...queue, ...claimed, ...reviewing]
            .filter(
              (task) =>
                authoredBy(task) !== undefined &&
                !committed.has(task.id) &&
                !ownedByTask.has(task.id),
            )
            .map((task) => [task.id, task]),
        );
        const holdingWork = yield* Effect.forEach(workCandidates.values(), (task) =>
          repository.holdsWork(directoryFor(task.project, task.id), labelFor(task.id)).pipe(
            Effect.map((holdsWork) => (holdsWork ? [task.id] : [])),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          ),
        ).pipe(Effect.map((ids) => ids.flat()));
        const resumable = new Set([...committed, ...holdingWork]);

        // Every branch, joined to whatever the task store still says about its task. Read
        // for all of them rather than for a pre-filtered few, so the one rule
        // that decides which are unread sees the same rows the operator does.
        // A branch whose task was deleted outright resolves to nothing at all,
        // and it is the reason to read git rather than the task store, so it is kept.
        //
        // Oldest first, which is the order they are recovered in.
        const unreviewed = yield* Effect.forEach(branches, ({ branch, task, project, merged }) =>
          records.show(task).pipe(
            Effect.map((item) => ({
              title: item.title as string | undefined,
              status: item.status as string | undefined,
              activity: item.lastActivityAt as Date | undefined,
            })),
            Effect.orElseSucceed(() => ({
              title: undefined,
              status: undefined,
              activity: undefined,
            })),
            Effect.map((item) => ({
              project,
              branch,
              task,
              merged,
              ...item,
            })),
          ),
        ).pipe(
          Effect.map((rows) =>
            rows
              .filter(isUnread)
              // `merged` is what the rule was decided from, and every surviving
              // row has the same answer, so it is not carried into the column.
              .map(({ project, branch, task, title, status, activity }): Unreviewed => ({
                project,
                branch,
                task,
                title,
                status,
                activity,
              }))
              .sort((first, second) => waiting(first) - waiting(second)),
          ),
        );

        // A task whose dispatch failed twice with the same error is a decision,
        // not a queue entry to keep offering. The failure rides the row so the
        // operator sees what to clear before retrying. The tally lives across
        // ticks, so the decision outlasts the tick that recorded the failure.
        const failedDecisions = yield* Effect.forEach(failed, ([task, failure]) =>
          records.show(task).pipe(
            Effect.map((item): Active => ({
              task: item,
              worker: undefined,
              kind: undefined,
              cause: { _tag: "DispatchFailed", detail: failure.detail },
            })),
            // The task may have been closed or deleted since it failed.
            Effect.orElseSucceed(() => undefined),
          ),
        ).pipe(Effect.map((rows) => rows.filter((row): row is Active => row !== undefined)));

        // The GitHub repo of each project whose checkout is on GitHub, whatever
        // its tracker: the same read the pull-request landing makes, cached per
        // checkout once it answers. A checkout with no GitHub remote has none.
        const repos = new Map(
          yield* Effect.forEach(observation.everyProject, (project) =>
            repoOf(project.name).pipe(
              Effect.map((repo) => [[project.name, repo] as const]),
              Effect.orElseSucceed(() => []),
            ),
          ).pipe(Effect.map((entries) => entries.flat())),
        );

        // Free RAM and per-worker RSS: a hint for the operator, never a gate.
        // Each worker's worktree (else its directory) is the attribution root;
        // children under that cwd count toward the same worker.
        const roots = current.workers.map((worker) => ({
          task: worker.task,
          directory: worker.worktree ?? worker.directory,
        }));
        const [availableMemory, byDirectory] = yield* Effect.all([
          machine.available,
          machine.residentUnder(roots.map((root) => root.directory)),
        ]);
        const workerMemory = new Map(
          roots.map((root) => [root.task, byDirectory.get(root.directory) ?? 0] as const),
        );

        return {
          ...current,
          resumable,
          unreviewed,
          // Newest landing first: the column is history, and the task store returns it
          // grouped by project in config order rather than by when work landed.
          landed: landedColumn(landed, now, settings.landedWindow),
          decisions: [...current.decisions, ...failedDecisions],
          repos,
          availableMemory: Option.getOrUndefined(availableMemory),
          workerMemory,
          observedAt: now,
        } satisfies Interpretation;
      });

    /** The run row for an agent about to start on this task at `block`. */
    const runFor = (task: Item, rung: Seat, block: AgentNode, commit?: string, base?: string) =>
      newRunFor({
        task,
        branch: labelFor(task.id),
        harness: rung.harness,
        model: rung.model,
        rung: rung.name,
        provider: providerOf(rung),
        role: block.role,
        node: block.id,
        commit,
        base,
      });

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
     * What the pull request of a task's branch says about its approved
     * commit. A failed read is `Unreadable`, logged, and the task takes no
     * step there this reading.
     */
    const readPullRequest = (task: Item, project: Project, policy: Policy) =>
      Effect.gen(function* () {
        const approved = routedCommit(task);
        if (approved === undefined) {
          return { _tag: "Unreadable", detail: "no approved commit" } as const;
        }
        const settings = pullRequestOf(policy, task.project);
        if (settings.review === "approve" && reviewToken(settings.reviewTokenEnv) === undefined) {
          return {
            _tag: "Unreadable",
            detail: `${project.name} posts approving reviews, but ${settings.reviewTokenEnv ?? "no reviewTokenEnv"} names no token`,
          } as const;
        }
        const repo = yield* repoOf(task.project);
        const pulls = yield* pullRequestsOf(repo, labelFor(task.id));
        const open = pulls.find((pr) => pr.state === "OPEN" && pr.head !== approved);
        const behind =
          open !== undefined &&
          (yield* repository.descends(project.directory, open.head, approved));
        const located = readingOf(pulls, approved, () => behind);
        if (located._tag !== "Ready") return located;
        const checks = yield* requiredChecksOf(repo, located.pr.number);
        return { _tag: "Open", pr: located.pr, checks } as const;
      }).pipe(
        Effect.provideService(Github, github),
        Effect.catch((error) =>
          Effect.succeed({ _tag: "Unreadable", detail: error.message } as const),
        ),
        Effect.tap((reading: PullRequestReading) =>
          reading._tag === "Unreadable"
            ? Effect.logWarning(
                `the pull request of ${task.id} (${project.name}) is unreadable: ${reading.detail}`,
              )
            : Effect.void,
        ),
      );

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

    /**
     * Claims work for every free slot, review first.
     *
     * Tasks in a held project are passed over. Every branch eventually merges
     * into that checkout, so dispatching there would put its landing against
     * the operator's own edits — and the operator would find their branch
     * moving under them mid-change. The tasks stay in the queue, and the
     * dashboard names the project so the reason is visible rather than
     * mysterious.
     */
    const fill = (
      current: Dispatchable & { readonly lastStarts: PerRole<LastStarts> },
      seats: Seats,
    ) =>
      Effect.gen(function* () {
        yield* Effect.forEach(current.parks, park, { discard: true });
        // A task whose dispatch has failed twice is held out of the plan.
        // Its failure is a fact about the world, so a third attempt would
        // repeat the second; the operator clears the cause and retries.
        // This tick's burst, not a memory: one set per fill pass, read by the
        // authors only, and discarded with it. Its whole job is to stop every
        // slot in this pass drawing on the one account the reading calls healthy.
        const drawn = new Set<string>();
        // This tick's copy of the last starts: each dispatch records its seat as
        // started, so the free slots of one tick spread over a level and over
        // the reviewers.
        const started = {
          author: new Map(current.lastStarts.author),
          review: new Map(current.lastStarts.review),
        };
        yield* Effect.forEach(
          current.dispatches,
          (dispatch) =>
            (dispatch.role === "review"
              ? dispatchReview(dispatch.task, dispatch.block, seats, started)
              : dispatchAuthor(dispatch.task, dispatch.block, seats, drawn, started)
            ).pipe(
              Effect.tap(() => admitted(dispatch.permits, dispatch.task.id)),
              Effect.tap(() => clearFailure(dispatch.task.id)),
              Effect.catch((error) => recordFailure(dispatch.task.id, error)),
            ),
          { discard: true },
        );
      });

    /**
     * Hands a task to the operator: its route ends at a park block, or the
     * block it waits at has no rung left for it.
     *
     * The task is released first, so it leaves the pipeline for the operator's
     * column, and the next reading does not park it again.
     */
    const park = ({ task, why }: Park) =>
      Effect.gen(function* () {
        yield* records.park(task.id, why);
        yield* tracker.log(task.id, `foreman: ${task.id} is yours now: ${why}`);
        yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: ${why}`);
      }).pipe(Effect.catch((error) => Effect.logWarning(`parking ${task.id} failed: ${error}`)));

    /** The workspace the task's route gives it, from the published reading. */
    /** The pipeline the task's project runs now, if it runs one. */
    const drawingOf = (task: Item) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(({ pipelines }) => runningPipeline(pipelines, task.project)),
      );

    const routeOf = (task: Item) =>
      SubscriptionRef.get(state).pipe(Effect.map(({ pipelines }) => workspaceOf(pipelines, task)));

    /**
     * The commit the task's work stands at now: its branch's tip, or the
     * checkout's HEAD for a task on the operator's own branch.
     */
    const tipOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        return (yield* routeOf(task)) === "none"
          ? yield* repository.head(project.directory)
          : yield* repository.tip(project.directory, labelFor(task.id));
      });

    /**
     * The commit the task's work started from: its branch's fork point, or
     * the first direct author's base, since direct work has no undo.
     */
    const baseOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        return (yield* routeOf(task)) === "none"
          ? directBase(task)
          : yield* repository.base(project.directory, labelFor(task.id));
      });

    /**
     * The commit an author's work starts from, which its prompt names as
     * `{{ base }}`: the task's base, or, before there is one, where a first
     * run starts: the tip of the branch its route lands on, else the
     * checkout's HEAD.
     */
    const authorBaseOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        const base = yield* baseOf(task, project);
        if (base !== undefined) return base;
        const onto = yield* targetOfTask(task);
        if (onto === undefined) return yield* repository.head(project.directory);
        const tip = yield* repository.tip(project.directory, onto);
        if (tip === undefined) {
          return yield* new RepositoryError({
            directory: project.directory,
            detail: missingTarget(onto),
          });
        }
        return tip;
      });

    /**
     * The branch the task's work lands on, which its prompt names as trunk:
     * the one its branch records (`Repository.trunkBranch`), or, before the
     * branch is cut and for a direct task, which has none, the one its route
     * names, else the branch the checkout has out.
     */
    const trunkNameOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        const branch = labelFor(task.id);
        if ((yield* repository.tip(project.directory, branch)) !== undefined) {
          return yield* repository.trunkBranch(project.directory, branch);
        }
        const onto = yield* targetOfTask(task);
        if (onto !== undefined) return onto;
        const head = yield* repository.checkedOut(project.directory);
        if (head === undefined) {
          return yield* new RepositoryError({
            directory: project.directory,
            detail: "the checkout has no branch out",
          });
        }
        return head;
      });

    /** The branch the task's route lands on, when its lands name one. */
    const targetOfTask = (task: Item) =>
      SubscriptionRef.get(state).pipe(Effect.map(({ pipelines }) => targetOf(pipelines, task)));

    /** The workspace a reviewer or diagnostic agent runs in, set up. */
    const workspaceFor = (task: Item, project: Project) =>
      openWorkspace(task, project).pipe(Effect.tap(setUp));

    /**
     * The workspace an author starts in, with its prompt.
     *
     * A worktree's branch takes in its target first (`Repository.catchUp`),
     * between opening and setup, so setup installs what the merged tree
     * needs. Only an author's: a reviewer reads the commit it was sent, and a
     * merge under it would move the tip it approves. Only a worktree's: the
     * operator's checkout is never merged into. Never under a working agent:
     * a hand dispatch reaches here before `Fleet.spawn` refuses it, and a
     * merge would change files that agent is editing.
     */
    const authorWorkspace = (task: Item, project: Project, block: AgentNode) =>
      Effect.gen(function* () {
        const worker = yield* openWorkspace(task, project);
        const catchUp =
          worker.worktree === undefined || isBusy(worker)
            ? undefined
            : yield* repository.catchUp(worker.worktree, labelFor(task.id));
        yield* setUp(worker);
        const trunk = yield* trunkNameOf(task, project);
        const workspace = yield* routeOf(task);
        const prompt = yield* prompts.agent(block, {
          task,
          pipeline: yield* drawingOf(task),
          worktree: worker.directory,
          repository: project.directory,
          workspace,
          base: yield* authorBaseOf(task, project),
          trunk,
          catchUp,
          briefAge: yield* briefAgeOf(task, project, trunk),
        });
        return { worker, workspace, prompt };
      });

    /** Opens or adopts the task's workspace, where its route says it goes. */
    const openWorkspace = (task: Item, project: Project) =>
      Effect.gen(function* () {
        // The task's route chooses where a new workspace goes. One that
        // exists is adopted wherever git has the branch out.
        const directory = newWorkspace(yield* routeOf(task), project, task.id);
        return directory === undefined
          ? yield* fleet.attach({ task: task.id, repository: project.directory })
          : yield* fleet.open({
              task: task.id,
              repository: project.directory,
              branch: labelFor(task.id),
              directory,
              onto: yield* targetOfTask(task),
            });
      });

    /**
     * Makes a workspace usable. Every dispatch runs it, so the setup step
     * cannot drift between the paths that need it. A worktree whose setup
     * failed is not handed to an agent: the failure is the project's or the
     * machine's, never the task's, and an agent given a directory that cannot
     * build will spend its run discovering that and charge it to the branch.
     */
    const setUp = (worker: Worker) =>
      Effect.gen(function* () {
        const setup = yield* repository.setup(worker.directory);
        if (setup && !setup.passed) {
          return yield* new RepositoryError({
            directory: worker.directory,
            detail: `worktree setup failed:\n${setup.output}`,
          });
        }
      });

    /**
     * How old the task's brief is: the days since it was filed, and the
     * commits its trunk has taken since. `undefined` when git cannot say.
     * Measured from filing, not from the last activity, because foreman's own
     * log lines are activity and say nothing about whether the brief still
     * matches the code.
     */
    const briefAgeOf = (task: Item, project: Project, trunk: string) =>
      Effect.gen(function* () {
        const commits = yield* repository.commitsSince(project.directory, trunk, task.createdAt);
        if (commits === undefined) return undefined;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const days = Math.floor((now - task.createdAt.getTime()) / 86_400_000);
        return { days, commits };
      });

    /**
     * The seat `block` runs this task on now, or why none can.
     *
     * It reads the same tick's allowances as the plan, for the same reason:
     * every dispatch and the plan that offered the task must agree, or the plan
     * passes over work a dispatch would have found an agent for. No seat is
     * not an error. The task keeps its place and a later tick, or an allowance
     * reset, asks again. The reading is the tick's own: `state` is published
     * before any pass runs, and for an operator's command it is the reading the
     * dashboard was showing when they pressed the key.
     */
    const seatFor = Effect.fnUntraced(function* (
      task: Item,
      block: AgentNode,
      seats: Seats,
      drawn?: Set<string>,
      started?: PerRole<Map<string, Date>>,
    ) {
      const walled = walledSeats((yield* SubscriptionRef.get(state)).providers);
      const choice = drawSeat(seats, block, task, walled, drawn, started);
      if (choice._tag !== "Dispatch") {
        yield* Effect.logInfo(
          `${block.role} of ${task.id} at ${block.id} deferred: ${noSeat(block.role, block.model, choice._tag)}`,
        );
      }
      return choice;
    });

    /**
     * The agent block an agent started by hand runs at: the first block of
     * `role` on the task's route that it has not passed. Nothing when the
     * project's pipeline is stopped or the route has no such block, and the
     * dispatch is then refused: its run would record a block the task never
     * stood at.
     */
    const blockFor = Effect.fnUntraced(function* (task: Item, role: AgentRole) {
      const pipeline = runningPipeline((yield* SubscriptionRef.get(state)).pipelines, task.project);
      const block =
        pipeline === undefined ? undefined : nextAgent(pipeline, factsOf(task, pipeline), role);
      if (block === undefined) {
        yield* Effect.logWarning(
          `${role} of ${task.id} refused: ${task.project}'s pipeline has no ${role} block on its route`,
        );
      }
      return block;
    });

    /**
     * Starts an author by hand, at the author block on the task's route: on
     * `rung` when one is named, else on the rung a tick would choose.
     */
    const handAuthor = (task: Item, rung?: Rung) =>
      Effect.gen(function* () {
        const block = yield* blockFor(task, "author");
        if (block === undefined) {
          return { _tag: "NoAuthorBlock", project: task.project } satisfies Authored;
        }
        const seats = yield* seatsNow;
        return rung === undefined
          ? yield* dispatchAuthor(task, block, seats)
          : yield* authorAt(task, rung, block, seats);
      });

    /** Starts a reviewer by hand, at the review block on the task's route. */
    const handReview = (task: Item) =>
      Effect.gen(function* () {
        const block = yield* blockFor(task, "review");
        if (block === undefined) return;
        yield* dispatchReview(task, block, yield* seatsNow);
      });

    const dispatchAuthor = Effect.fn("foreman.dispatch.author")(function* (
      task: Item,
      block: AgentNode,
      seats: Seats,
      drawn?: Set<string>,
      started?: PerRole<Map<string, Date>>,
    ) {
      // The task carries its failures in its labels, so the choice survives a
      // restart, and the allowances are this tick's reading. `drawn` and
      // `started` are this tick's burst, not the task's history: only `fill`
      // has them, so only it spreads.
      const choice = yield* seatFor(task, block, seats, drawn, started);
      if (choice._tag !== "Dispatch") {
        return { _tag: "NoSeat", seat: choice._tag, model: block.model } satisfies Authored;
      }
      return yield* authorAt(task, choice.seat, block, seats);
    });

    /** Opens the task's workspace, claims it and starts its author on this rung. */
    const authorAt = Effect.fn("foreman.dispatch.authorAt")(function* (
      task: Item,
      rung: Seat,
      block: AgentNode,
      seats: Seats,
    ) {
      const project = yield* projectFor(task.project);
      if (!project) return { _tag: "Unmanaged", project: task.project } satisfies Authored;

      // The workspace opens before the claim. If it opened after, a task
      // would briefly be claimed with nothing to show for it, and that state
      // is indistinguishable from an abandoned claim.
      const { worker, workspace, prompt } = yield* authorWorkspace(task, project, block);
      // A task on the operator's branch has no branch to diff against, so its
      // author run records where the checkout stood when it started.
      const base = workspace === "none" ? yield* repository.head(project.directory) : undefined;
      yield* record(
        task,
        { _tag: "AuthorStarted", run: runFor(task, rung, block, undefined, base) },
        undefined,
      );
      const agent = yield* instrumentRun(
        task,
        rung,
        "author",
        seats.ladder,
        fleet.spawn(worker, spawnAs(rung, prompt, "author")).pipe(
          // The agent never started, so the claim would strand the task until
          // the stale sweep noticed, and its run never happened. Hand both back
          // immediately instead.
          Effect.tapError(() => records.abandon(task.id, "author")),
        ),
      );
      yield* tracker.log(task.id, agentLog("author", rung, agent));
      yield* Effect.logInfo(
        `dispatched ${task.id} (${task.project}) to ${rung.name} in ${worker.directory}`,
      );
      return { _tag: "Started", rung: rung.name } satisfies Authored;
    });

    const dispatchReview = Effect.fn("foreman.dispatch.review")(function* (
      task: Item,
      block: AgentNode,
      seats: Seats,
      started?: PerRole<Map<string, Date>>,
    ) {
      const project = yield* projectFor(task.project);
      if (!project) return;

      // The fork point is how the reviewer names the author's work from
      // inside its own worktree; without it the only diff it could read is in
      // the operator's checkout. A task on the operator's own branch reads
      // everything since its first author started (it has no undo). The status
      // is untouched, so a later tick tries again.
      const workspace = yield* routeOf(task);
      const base = yield* baseOf(task, project);
      const tip = yield* tipOf(task, project);
      if (!base || tip === undefined) {
        return yield* Effect.logWarning(
          `review of ${task.id} deferred: no base for its work in ${project.directory} (a branch with no recorded upstream has no target; set one with git branch --set-upstream-to=<target> foreman/${task.id})`,
        );
      }

      // Resolved here rather than by each caller, so fill, a retry and an
      // intervention all pick a reviewer the same way. The status is untouched
      // when no reviewer can read the diff, so the task keeps its place.
      const choice = yield* seatFor(task, block, seats, undefined, started);
      if (choice._tag !== "Dispatch") return;
      const rung = choice.seat;
      const worker = yield* workspaceFor(task, project);

      const prompt = yield* prompts.agent(block, {
        task,
        pipeline: yield* drawingOf(task),
        worktree: worker.directory,
        repository: project.directory,
        workspace,
        base,
        trunk: yield* trunkNameOf(task, project),
        verify: project.verify,
      });
      // The run records the tip the reviewer is about to read: its approval
      // is about this commit until the reviewer names its exit, which records
      // the tip it names it on.
      yield* record(
        task,
        { _tag: "ReviewStarted", run: runFor(task, rung, block, tip) },
        undefined,
      );
      const agent = yield* instrumentRun(
        task,
        rung,
        "review",
        seats.ladder,
        fleet
          .spawn(worker, spawnAs(rung, prompt, "review"))
          .pipe(Effect.tapError(() => records.abandon(task.id, "review"))),
      );
      yield* tracker.log(task.id, agentLog("review", rung, agent));
      yield* Effect.logInfo(`review of ${task.id} (${task.project}) to ${rung.name}`);
    });

    /**
     * Sends an agent into a project's own checkout to salvage what is there.
     *
     * Onboarding is how a held project rejoins the queue without the operator
     * doing the reconciling by hand. The agent reads the uncommitted work,
     * names what it was doing, runs the project's own checks, commits what it
     * finds to a rescue branch, and puts the operator's branch back where it
     * was with a clean tree. Whatever it found broken becomes ordinary tasks in
     * that project, which the fleet then picks up with review like any others.
     *
     * The frontier model, always. Reading a hundred files of abandoned work and
     * inferring what somebody meant is the judgement cheap models are worst at,
     * and this runs once per project rather than once per task.
     */
    const onboard = (project: Project) =>
      Effect.gen(function* () {
        const id = yield* tracker.add({
          project: project.name,
          title: `Adopt uncommitted work in ${project.name}`,
          description: `Foreman found uncommitted changes in ${project.directory}. This task is the salvage run: preserve the work on a rescue branch, report what it was doing and what passes, and leave the checkout clean.`,
          labels: [ONBOARD],
        });

        yield* dispatchOnboard(yield* records.show(id), project);
      });

    const dispatchOnboard = Effect.fn("foreman.dispatch.onboard")(function* (
      task: Item,
      project: Project,
    ) {
      const seats = yield* seatsNow;
      // Salvage needs judgement; the dearest author-enabled rung takes it.
      const authors = seats.ladder.filter((rung) => isEnabled(rung) && mayAuthor(rung));
      const rung = authors[authors.length - 1];
      if (rung === undefined) return;
      const block = yield* blockFor(task, "author");
      if (block === undefined) return;

      // Attached, not a worktree: the work being rescued exists only in this
      // checkout, so a copy of the last commit would show the agent nothing.
      const worker = yield* fleet.attach({
        task: task.id,
        repository: project.directory,
      });
      const prompt = yield* prompts.onboard(task, project.directory);
      // On a direct route the reviewer reads from where the checkout stood, as
      // for any direct author.
      const base =
        (yield* routeOf(task)) === "none" ? yield* repository.head(project.directory) : undefined;

      yield* record(
        task,
        { _tag: "AuthorStarted", run: runFor(task, rung, block, undefined, base) },
        undefined,
      );
      const agent = yield* instrumentRun(
        task,
        rung,
        "author",
        seats.ladder,
        fleet
          .spawn(worker, spawnAs(rung, prompt, "author"))
          .pipe(Effect.tapError(() => records.abandon(task.id, "author"))),
      );
      yield* tracker.log(task.id, agentLog("author", rung, agent));
      yield* Effect.logInfo(`onboarding ${project.name} as ${task.id} with ${rung.name}`);
    });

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

    /**
     * The project set for one reading: the checkouts open spaces sit in, and
     * the checkouts foreman's agents still run in (`src/projects.ts`).
     */
    const resolveProjects = (everyone: ReadonlyArray<Worker>) =>
      Effect.gen(function* () {
        const open = yield* openCheckouts(fleet, repository);
        const running = everyone.flatMap((worker) =>
          worker.repository === undefined ? [] : [worker.repository],
        );
        const { projects, ambiguous } = projectSet(open, running);
        const verified = yield* Effect.forEach(projects, (project) =>
          repository
            .scriptsOf(project.directory)
            .pipe(Effect.map((scripts): Project => ({ ...project, ...scripts }))),
        );
        return { projects: verified, ambiguous };
      });

    /** A project of the latest reading, which every command and pass follows. */
    const projectFor = (name: string) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(({ projects }) => projects.find((candidate) => candidate.name === name)),
      );

    /**
     * The `noBranch` holds a project's landing targets put on it: a branch
     * its lands name that git does not have, and a target a route in the
     * checkout lands on that the checkout does not have out (rule 6 of
     * docs/workspace-blocks.md). Both hold dispatch and landing alike, and
     * both clear the tick the operator makes or checks out the branch. A
     * checkout with no branch out, or a task's, is held by `isFree` already.
     */
    const targetHoldsOf = (project: Project, pipeline: Pipeline) =>
      Effect.gen(function* () {
        const { named, inCheckout } = targetsOf(pipeline);
        const missing = yield* Effect.filter(named, (target) =>
          repository.tip(project.directory, target).pipe(Effect.map((tip) => tip === undefined)),
        );
        const head = yield* repository.checkedOut(project.directory);
        const elsewhere =
          head === undefined || taskOf(head) !== undefined
            ? []
            : inCheckout
                .filter((target) => target !== head && !missing.includes(target))
                .map((target) => wrongBranch(target, head));
        return [...missing.map(missingTarget), ...elsewhere].map((detail): Held => ({
          project: project.name,
          reason: "noBranch",
          detail,
        }));
      }).pipe(
        // An unreadable checkout is held by `isFree` already, with its reason.
        Effect.catch((error: RepositoryError) =>
          Effect.logWarning(`reading ${project.name}'s landing targets: ${error}`).pipe(
            Effect.as<ReadonlyArray<Held>>([]),
          ),
        ),
      );

    const branchCommitted = (task: Item) =>
      Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (!project) return false;
        const branches = yield* repository.branches(project.directory);
        return branches.find((branch) => branch.branch === labelFor(task.id))?.empty === false;
      });

    const holdsIntervenableWork = (task: Item, worker: Worker | undefined) =>
      worker
        ? Effect.succeed(true)
        : branchCommitted(task).pipe(
            Effect.flatMap((committed) =>
              committed
                ? Effect.succeed(true)
                : repository
                    .holdsWork(directoryFor(task.project, task.id), labelFor(task.id))
                    .pipe(Effect.orElseSucceed(() => false)),
            ),
          );

    /**
     * Ends every agent on a task's workspace.
     *
     * Nothing ends a settled agent but closing it, so it
     * holds its model's memory for as long as the pane exists, and a pane
     * already carrying a role is never dispatched into again. Every settle
     * whose record is already in the task store therefore ends here: what the
     * agent did is in the log, and the pane is only cost from there on. The
     * worktree outlives the workspace, so the next role re-adopts it through
     * `Fleet.open` with the uncommitted work still in it.
     *
     * All roles, not the one the labels call active. An author outlives its
     * handoff now, so author and reviewer are legitimately live at once and
     * naming a single role from the task store would guess wrong exactly when
     * both exist. Every caller here means "end this task's agents" anyway.
     */
    const stopAgents = (worker: Worker | undefined) =>
      worker?.owner === "foreman"
        ? Effect.forEach([...worker.roles.keys()], (role) => fleet.stop(worker, role), {
            discard: true,
          })
        : Effect.void;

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

    /** The checkout a project's work lands in, when foreman is configured for it. */
    const repositoryFor = (task: { readonly project: string }) =>
      projectFor(task.project).pipe(Effect.map((project) => project?.directory));

    /**
     * Takes down a task's workspace and, with it, the worktree foreman made.
     * `fleet.close` resolves the same way `open` does, so a workspace the fleet has
     * already dropped still leaves its worktree removed rather than orphaned.
     */
    const teardown = (task: { readonly id: string; readonly project: string }) =>
      repositoryFor(task).pipe(
        Effect.flatMap((repository) => fleet.close({ task: task.id, repository })),
      );

    /**
     * Ends the task's agents, removes its worktree and deletes its branch,
     * commits included.
     *
     * Refused, with nothing changed, when any check fails:
     * - The reading has no checkout for the project, so nothing says where
     *   the branch lives.
     * - The task is no longer open, or an agent is working on it. The row
     *   the operator answered was read before this ran, and a tick may have
     *   dispatched the task since; going on would end that agent and delete
     *   its new commits.
     * - The operator's checkout has the branch out on a dirty tree. Teardown
     *   leaves such a branch in place, so git would refuse the delete only
     *   after the worktree and agents were gone.
     *
     * A delete that git still refuses after teardown is logged to the task,
     * saying what was already taken down.
     */
    const discardBranch = (task: Item) =>
      Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (project === undefined) {
          return yield* new Refused({
            detail: `${task.project} has no checkout in this reading; open a space on it first`,
          });
        }
        const branch = labelFor(task.id);
        const now = yield* records.lookup(task.id);
        if (Option.isNone(now) || now.value.status !== "open") {
          return yield* new Refused({
            detail: `${task.id} is ${Option.isNone(now) ? "gone" : now.value.status} now, not a returned task; read it again`,
          });
        }
        if ((yield* fleet.roster).some((worker) => worker.task === task.id && isBusy(worker))) {
          return yield* new Refused({ detail: `an agent is working on ${task.id} now` });
        }
        if ((yield* repository.checkedOut(project.directory)) === branch) {
          const dirty = yield* repository.changes(project.directory);
          if (dirty.length > 0) {
            return yield* new Refused({
              detail: `${project.directory} has ${branch} out with uncommitted changes in ${dirty.join(", ")}; commit or clear them first`,
            });
          }
        }
        yield* fleet.close({ task: task.id, repository: project.directory });
        yield* repository
          .dropBranch(project.directory, branch)
          .pipe(
            Effect.tapError((error) =>
              tracker.log(
                task.id,
                `foreman: took down the agents and worktree of ${task.id}, but git would not delete ${branch}: ${error.message}`,
              ),
            ),
          );
      });

    const eachProject = <A>(
      projects: ReadonlyArray<Project>,
      read: (project: Project) => Effect.Effect<ReadonlyArray<A>, Error>,
    ) =>
      Effect.forEach(projects, (project) =>
        read(project).pipe(
          // One unreadable project must not blind foreman to the other seven.
          Effect.catch((error) =>
            Effect.logWarning(`skipped ${project.name}: ${error}`).pipe(
              Effect.as<ReadonlyArray<A>>([]),
            ),
          ),
        ),
      ).pipe(Effect.map((perProject) => perProject.flat()));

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

/**
 * Selects work for the free slots without performing any dispatch side effects.
 *
 * Each task is placed in its project's pipeline. A task waiting at a work block
 * is a candidate when every gate on its route permits it, and candidates are
 * taken nearest the end of the pipeline first (fewest work blocks left), then
 * in the order given: the review column, then the queue. In the standard
 * pipeline that is landings, then reviews, then new work.
 *
 * Each dispatch carries the permits its gates gave it, so the caller can
 * record which grants admitted the task once the dispatch has happened. A task
 * the policy does not allow is passed over and keeps no slot.
 *
 * A task whose gate is set to `ask` is listed in `asks` and takes no slot: a
 * slot is spent when a step runs, not when the operator is asked about it. So
 * review and climb asks are listed whatever the free count, and an ask ahead
 * in the queue never holds back a granted task behind it. Author asks are
 * capped at the policy's `slots`, so an `ask` author step does not list the
 * whole queue. Approving an ask grants the step, and the granted dispatch then
 * waits for a free slot like any other. A landing and a check run no agent, so
 * neither takes a slot.
 *
 * An agent block with `slots` runs at most that many of its tasks at once,
 * inside the fleet's own limit. The tasks running there are counted from
 * where `placed` stands them, and each dispatch this pass plans there counts
 * too.
 */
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
    if (node.kind === "check" && (held(task) || (worker && isBusy(worker)))) continue;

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
      if (asking !== undefined) asks.push({ task, step: asking.step, rung: routedRung(task) });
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
      });
      continue;
    }

    const permits = gates.map(({ given }) => given);
    if (node.kind === "land" || node.kind === "done") {
      for (const given of permits) admitting(given, task.id);
      lands.push({ task, worker, permits, block: node, pullRequest: undefined });
    } else if (node.kind === "check") {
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
      { task, worker, role: block.role, rung: seatAt(reading.seats, block, task, reading.walled) },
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
export const placementIn = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): Placement => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? { _tag: "Outside" } : place(pipeline, factsOf(task, pipeline));
};

/**
 * The land block a queued task was handed back from, if its approval still stands.
 *
 * A landing that returns a task (a conflict, a pull request that no longer
 * merges or was closed) reopens it and leaves its runs as they were, so its
 * exits still lead to that land while they bind its tip. They are read as if
 * the task were still claimed, through `place`, so the one-commit rule has one
 * copy: a new commit or a deleted branch voids the approval, and the task is
 * plain queued work again. A project the reading has no pipeline for has no
 * land to name.
 */
export const returnedFrom = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): LandNode | undefined => {
  if (task.status !== "open") return undefined;
  const pipeline = runningPipeline(pipelines, task.project);
  if (pipeline === undefined) return undefined;
  const placement = place(pipeline, { ...factsOf(task, pipeline), status: "in_progress" });
  return placement._tag === "At" && placement.node.kind === "land" ? placement.node : undefined;
};

/**
 * Why the landing at `land` handed the task back, as the world shows it now:
 * git's conflicting paths for a local landing, the pull request for one on
 * GitHub. Nothing when the world shows no such reason — a branch that broke
 * verification, or one the operator released, is ordinary queued work.
 */
const returnedWhy = (
  land: LandNode,
  stale: Stale | undefined,
  reading: PullRequestReading | undefined,
): string | undefined => {
  if (land.how !== "pull-request") {
    return stale === undefined
      ? undefined
      : `the branch conflicts with its target in ${stale.paths.join(", ")}`;
  }
  if (reading?._tag === "Closed") {
    return `pull request #${reading.pr.number} was closed without a merge`;
  }
  return reading?._tag === "Open" && reading.pr.mergeState === "DIRTY"
    ? `pull request #${reading.pr.number} no longer merges into its base`
    : undefined;
};

/**
 * How many tasks run at each agent block, per project, from where the tasks
 * stand: a block's id names it only inside its own project's pipeline.
 */
const runningAt = (placed: DispatchState["placed"]) => {
  const counts = new Map<string, number>();
  const key = (project: string, node: AgentNode) => JSON.stringify([project, node.id]);
  const add = (project: string, node: AgentNode) =>
    void counts.set(key(project, node), (counts.get(key(project, node)) ?? 0) + 1);
  for (const { task, placement } of placed) {
    if (
      placement._tag === "At" &&
      placement.state === "running" &&
      placement.node.kind === "agent"
    ) {
      add(task.project, placement.node);
    }
  }
  return {
    add,
    /** Whether the block may start one more task: it has no cap, or room under it. */
    roomAt: (project: string, node: AgentNode) =>
      node.slots === undefined || (counts.get(key(project, node)) ?? 0) < node.slots,
  };
};

/** The agent block a task waits at, when it waits at one. */
const waitingAt = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): AgentNode | undefined => {
  const placement = placementIn(pipelines, task);
  return placement._tag === "At" && placement.state === "waiting" && placement.node.kind === "agent"
    ? placement.node
    : undefined;
};

/** Why a block parks a task when no seat of its role is left for it. */
const noSeatLeft = (role: AgentNode["role"]): string =>
  `the block it waits at has no ${role === "author" ? "rung" : "reviewer"} left that has not failed it.`;

const isBusy = (worker: Worker): boolean =>
  worker.state === "working" || worker.state === "blocked";

/**
 * Slots the policy leaves for one more agent: the tick fills them, and
 * `foreman dispatch` refuses when none is left.
 */
export const freeSlots = (reading: {
  readonly workers: ReadonlyArray<Worker>;
  readonly policy: Policy;
}): number => reading.policy.slots - reading.workers.filter(isBusy).length;

export interface DispatchState {
  readonly workers: ReadonlyArray<Worker>;
  readonly outOfQuota: ReadonlySet<string>;
  readonly queue: ReadonlyArray<Item>;
  readonly held: ReadonlyArray<Held>;
  readonly review: ReadonlyArray<Pick<Active, "task" | "worker">>;
  readonly policy: Policy;
  readonly scopes: Scopes;
  /** Each project's pipeline. A task whose project's pipeline is stopped or absent takes no step. */
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  /** Where every queued and owned task stands, from which each block's running tasks are counted. */
  readonly placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>;
  /**
   * The uncommitted paths of each checkout that has any. The start gate reads
   * this fact; the `dirty` hold is only its published view.
   */
  readonly changes: ReadonlyMap<string, ReadonlyArray<string>>;
  /** What the pull request of each task at a pull-request land block reads. */
  readonly pullRequests: ReadonlyMap<string, PullRequestReading>;
}

/** What one tick would start, land, check, and hold for the operator's approval. */
export interface Plan {
  readonly dispatches: ReadonlyArray<PlannedDispatch>;
  readonly checks: ReadonlyArray<PlannedCheck>;
  readonly lands: ReadonlyArray<PlannedLanding>;
  readonly asks: ReadonlyArray<Ask>;
}

/**
 * A step the policy holds for one approval. Derived from each reading and
 * stored nowhere: each reading derives the steps that need approval.
 *
 * `rung` is the rung the decision turns on: the author's for a review, the
 * reviewer's for a landing. An author's rung is chosen at dispatch, so it is
 * absent here.
 */
export interface Ask {
  readonly task: Pick<Item, "id" | "title" | "project">;
  readonly step: Step;
  readonly rung: string | undefined;
}

/**
 * An agent the plan starts, at the agent block the task waits at, with the
 * permit each gate on its route gave. Two gates can hold grants on different
 * scopes, and each grant records its own admission.
 */
export interface PlannedDispatch {
  readonly role: AgentNode["role"];
  readonly task: Item;
  readonly permits: ReadonlyArray<Permit>;
  readonly block: AgentNode;
}

/**
 * An approved task the plan ends at its land or done block, with the permit
 * each gate on its route gave.
 */
export interface PlannedLanding {
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly permits: ReadonlyArray<Permit>;
  readonly block: LandNode | DoneNode;
  /** For a pull-request land block: what its PR reads, and whether the land step permits the merge. */
  readonly pullRequest: PullRequestLanding | undefined;
}

/** A pull-request landing's reading, and whether its land step permits the merge. */
export interface PullRequestLanding {
  readonly reading: PullRequestReading;
  readonly merge: boolean;
}

/** A check the plan runs on the task's branch tip, with the permit each gate on its route gave. */
export interface PlannedCheck {
  readonly task: Item;
  readonly permits: ReadonlyArray<Permit>;
  readonly block: CheckNode;
}

/** A task the tick hands to the operator, and the reason it gives them. */
export interface Park {
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly why: string;
}

/** The pipeline `project` runs, when this reading found one it can run. */
const runningPipeline = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  project: string,
): Pipeline | undefined => {
  const found = pipelines.get(project);
  return found?._tag === "Runs" ? found.pipeline : undefined;
};

/** Whether the lap's author named its block's claim exit (`authorClaim`), as the task's project draws it now. */
const claimsAlreadyDone = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): boolean => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline !== undefined && authorClaim(task, pipeline) !== undefined;
};

/**
 * Where the task's route has it work: a worktree of its own, the operator's
 * checkout on its branch, or the operator's checkout on the operator's branch.
 * Nothing when its project's pipeline is stopped or no source takes it.
 */
export const workspaceOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): Workspace | undefined => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? undefined : routeWorkspace(pipeline, factsOf(task, pipeline));
};

/**
 * Whether the task's route starts it in the operator's checkout, on its branch
 * or the operator's own. Only such a start is kept out by uncommitted changes.
 */
const intoCheckout = (pipelines: ReadonlyMap<string, ProjectPipeline>, task: Item): boolean => {
  const workspace = workspaceOf(pipelines, task);
  return workspace !== undefined && workspace !== "worktree";
};

/** The paths a dirty hold names before it says how many more it leaves out. */
const DIRTY_PATHS_SHOWN = 3;

/**
 * The `dirty` holds: a project whose checkout has uncommitted changes while a
 * task waits at an agent step that starts in that checkout. A project another
 * task holds (`busy`) gets none, because that hold already says why the work
 * waits, and the uncommitted edits are then that task's own.
 */
const dirtyHoldsOf = (
  changes: ReadonlyMap<string, ReadonlyArray<string>>,
  held: ReadonlyArray<Held>,
  placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>,
  pipelines: ReadonlyMap<string, ProjectPipeline>,
): ReadonlyArray<Held> =>
  [...changes].flatMap(([project, paths]): ReadonlyArray<Held> => {
    if (held.some((entry) => entry.project === project && entry.reason === "busy")) return [];
    const kept = placed.some(
      ({ task, placement }) =>
        task.project === project &&
        placement._tag === "At" &&
        placement.state === "waiting" &&
        placement.node.kind === "agent" &&
        intoCheckout(pipelines, task),
    );
    if (!kept) return [];
    const shown = paths.slice(0, DIRTY_PATHS_SHOWN).join(", ");
    const more = paths.length - DIRTY_PATHS_SHOWN;
    return [
      {
        project,
        reason: "dirty",
        detail: `uncommitted changes to ${shown}${more > 0 ? ` and ${more} more` : ""}; a start in the checkout waits for them`,
      },
    ];
  });

/**
 * The branch the task's route lands on, when its lands name one. Nothing when
 * they land on the checkout's branch, when its route has no branch, or when
 * its project's pipeline is stopped.
 */
export const targetOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  task: Item,
): string | undefined => {
  const pipeline = runningPipeline(pipelines, task.project);
  return pipeline === undefined ? undefined : routeTarget(pipeline, factsOf(task, pipeline));
};

/**
 * The `busy` holds of the direct tasks that hold their project's checkout
 * (rule 2 of docs/workspace-blocks.md), each as a hold that names it. A task on
 * a branch holds the checkout only while git has that branch out there, which
 * `Repository.isFree` reads as a hold of its own.
 */
export const occupancyOf = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  tasks: ReadonlyArray<Item>,
): ReadonlyArray<Held> =>
  tasks
    .filter((task) => occupies(pipelines, task))
    .map((task) => ({
      project: task.project,
      reason: "busy",
      detail: `${task.id} works in the checkout until it leaves the pipeline`,
      branch: labelFor(task.id),
    }));

/**
 * Whether a direct task holds its project's checkout. Its commits sit on the
 * operator's branch from its first author run there, which records the
 * checkout's HEAD as its `base`, and its reviewer reads from that base. A
 * direct task has no undo, so no other task starts or lands there until it
 * leaves the pipeline. An author run with no base did not work there.
 */
const occupies = (pipelines: ReadonlyMap<string, ProjectPipeline>, task: Item): boolean =>
  workspaceOf(pipelines, task) === "none" &&
  task.status !== "done" &&
  task.status !== "canceled" &&
  directBase(task) !== undefined;

/**
 * A finished branch whose fate is landing rather than the ordinary settle path,
 * whatever its pane is doing: the task is placed at a land or a done block.
 *
 * Placement at land or done means the author stopped writing and a review
 * passed — a pipeline reaches a land block only past a review, and a review
 * is passed only by an approval of the branch tip. So no task size or priority
 * routes around it.
 */
export const awaitingLanding = (pipeline: Pipeline, task: Item): boolean => {
  const placement = place(pipeline, factsOf(task, pipeline));
  return (
    task.status === "in_progress" &&
    placement._tag === "At" &&
    (placement.node.kind === "land" || placement.node.kind === "done")
  );
};

/** The agent of the task's open run finished its block, and settle has not yet closed its run. */
const endedAt = (pipeline: Pipeline, task: Item): boolean => {
  const placement = place(pipeline, factsOf(task, pipeline));
  return placement._tag === "At" && placement.node.kind === "agent" && placement.state === "ended";
};

/**
 * Whether an author that handed off has waited too long to be worth keeping.
 *
 * Its pane outlives the handoff so a reviewer can send one mechanical finding
 * back to the session that holds the context, but that is a second resident
 * model per task in review, and a review backlog would otherwise keep one for
 * every task in it. Past the window foreman closes the pane and the reviewer
 * loses the option.
 *
 * The handoff is the last thing written to the task, so the wait is derivable
 * from the store and foreman still counts nothing of its own.
 */
export const handoffExpired = (task: Item, cutoff: DateTime.Utc): boolean =>
  DateTime.isLessThan(DateTime.fromDateUnsafe(task.lastActivityAt), cutoff);

/**
 * A finished branch foreman may merge on this tick.
 *
 * Liveness belongs in the predicate rather than in a check beside it, because
 * the plan and settle must agree about the same task. An agent that has
 * handed its work back still has a turn to finish — a closing message, a last
 * task-store call — and landing ends by closing the workspace, which for a worktree
 * worker runs `worktree remove --force` and deletes the directory out from
 * under a running process. Status and verdict are both durable, so waiting one
 * tick costs nothing and loses nothing.
 */
export const readyToLand = (pipeline: Pipeline, task: Item, worker: Worker | undefined): boolean =>
  awaitingLanding(pipeline, task) && (worker === undefined || worker.state !== "working");

/**
 * Mid-pipeline work in a project that is no longer managed.
 *
 * Closing a project's last space (and letting its agents finish) drops it from
 * the managed set, so settle, fill and landing never see its claimed tasks.
 * The store still holds them. One row per such project, so the operator can
 * reopen a space and resume; nothing here dispatches or lands on its own.
 * Authorship is the filter: a hand claim or never-dispatched backlog of an
 * unmanaged project is not foreman's to surface.
 */
export interface Stranded {
  readonly project: string;
  /** Foreman's mid-pipeline tasks in this project, oldest activity first. Never empty. */
  readonly tasks: readonly [Item, ...Array<Item>];
}

/**
 * Group authored mid-pipeline tasks whose project is outside the managed set.
 *
 * Managed is open spaces plus checkouts that still run a foreman agent
 * (`projectSet`): a closed space that still has agents drains rather than
 * strands. Projects sort by name; tasks inside a project by `lastActivityAt`.
 */
export const strandedOf = (
  claimed: ReadonlyArray<Item>,
  managed: ReadonlySet<string>,
): ReadonlyArray<Stranded> => {
  // A project enters the map only with its first task, so every group is non-empty by construction.
  const byProject = new Map<string, [Item, ...Array<Item>]>();
  for (const task of claimed) {
    if (managed.has(task.project) || authoredBy(task) === undefined) continue;
    const found = byProject.get(task.project);
    if (found === undefined) byProject.set(task.project, [task]);
    else found.push(task);
  }
  return [...byProject]
    .map(([project, tasks]): Stranded => ({
      project,
      tasks: tasks.sort(
        (first, second) => first.lastActivityAt.getTime() - second.lastActivityAt.getTime(),
      ),
    }))
    .sort((first, second) => first.project.localeCompare(second.project));
};

/**
 * Whether a claimed task is the fleet's: foreman labelled its author, or one of
 * its workers holds it. Any other claim was made by hand or by another session:
 * it is work in progress that foreman cannot see, so it shows as working, and
 * `decisionsOf` never asks about it — nothing foreman could do would continue
 * the work on that session's own branch.
 */
export const isFleetWork = (claimed: Active): boolean =>
  claimed.worker !== undefined || authoredBy(claimed.task) !== undefined;

/**
 * What the dashboard must ask about.
 *
 * Three kinds, and each answers differently. A claimed task of the fleet's
 * with no worker in its workspace is an author that vanished and can be
 * retried; a
 * reviewing task with an open review run and an empty workspace is a reviewer
 * that vanished mid-verdict; a workspace whose task is neither claimed nor
 * under review is residue — the task is unclaimed, so nobody owns the
 * workspace — and the only answer is to close it.
 *
 * Residue is only asked about when foreman cannot prove it is spent, and a role
 * is that proof: dispatch opens a workspace, claims the task, and only then
 * spawns the agent that labels the pane, so a role on an unclaimed task's
 * workspace means the claim happened and was given up — settle sweeps those. A
 * workspace with no role is either a dispatch in flight, which resolves itself
 * within the tick, or one that died between opening and spawning, which nothing
 * else clears if the task is never offered again.
 */
export const decisionsOf = (
  claimed: ReadonlyArray<Active>,
  reviewing: ReadonlyArray<Active>,
  owned: ReadonlyArray<Owned>,
): ReadonlyArray<Active> => [
  // A hand-started worker that exited is its coordinator's to answer, not a
  // vanished worker foreman must decide about.
  ...claimed.filter(
    (claim) =>
      isFleetWork(claim) &&
      (claim.worker === undefined ||
        (claim.worker.owner === "foreman" && claim.worker.state === "gone")),
  ),
  ...reviewing.filter(
    ({ task, worker }) =>
      reviewedBy(task) !== undefined &&
      // A reviewer that named its exit did not vanish, it finished: the task
      // waits on the checkout being clean, not on an answer, and its pane is
      // gone precisely because there was nothing left for it to do.
      !reviewerNamed(task) &&
      (worker === undefined || worker.state === "gone"),
  ),
  ...owned.filter(({ task, worker }) => task.status !== "in_progress" && worker.roles.size === 0),
];

/**
 * A dispatch failure, remembered between ticks so a repeat can be told from a
 * first failure.
 *
 * Only the detail and the count: which error, and how many times it has
 * repeated. Two with the same detail is the point at which the task stops
 * being offered and becomes a decision.
 */
export interface DispatchFailure {
  readonly detail: string;
  readonly count: number;
}

/**
 * What one dispatch failure means, from the failures already tallied.
 *
 * The first failure is news and is logged. The second identical failure is a
 * decision: logged once with the count, and from there the task is held out of
 * the queue rather than re-attempted. A different failure resets the tally —
 * it is a new fact, not a repeat. Further identical failures are quiet, since
 * nothing has changed to report.
 */
export type FailureReport = "first" | "repeat" | "quiet";

export const nextFailure = (
  failures: ReadonlyMap<string, DispatchFailure>,
  task: string,
  detail: string,
): {
  readonly failures: Map<string, DispatchFailure>;
  readonly count: number;
  readonly report: FailureReport;
} => {
  const prior = failures.get(task);
  const same = prior !== undefined && prior.detail === detail;
  const count = same ? prior.count + 1 : 1;
  const report: FailureReport = !same ? "first" : count === 2 ? "repeat" : "quiet";
  return {
    failures: new Map(failures).set(task, { detail, count }),
    count,
    report,
  };
};

/**
 * The tasks whose dispatch has failed at least twice with the same error.
 *
 * These are held out of the queue and surfaced as decisions instead of being
 * re-attempted every tick.
 */
export const failedTasks = (
  failures: ReadonlyMap<string, DispatchFailure>,
): ReadonlyArray<readonly [string, DispatchFailure]> =>
  [...failures].filter(([, failure]) => failure.count >= 2);

/**
 * The statuses from which a task still reaches an agent on its own.
 *
 * `open` is the queue, which resumes the branch rather than reading it, and
 * orders by age already. `in_progress` is a claim — at any step of the drawing,
 * worked or vanished — and is reclaimed back to `open` when it goes stale.
 * Every one of them ends with the branch read.
 */
const REACHABLE: ReadonlySet<string> = new Set(["open", "in_progress"]);

/**
 * Whether a branch holds commits that nothing is ever going to pick up.
 *
 * Every other column is read from the task store, which stops mentioning a branch the
 * moment its task is closed, reclaimed or deleted — while the commits stay. So
 * this asks the branches, and two facts answer it.
 *
 * `merged` is the whole test for holding commits the checkout has not taken. An
 * untouched branch still points at the trunk commit it was cut from, so it is
 * reachable from `HEAD` and merged by definition; nothing empty survives here.
 *
 * The status is the whole test for whether anything will reach it. This is a
 * narrower question than "has anyone reviewed this", deliberately: a task in
 * the queue with commits behind it is not abandoned, it is next in line, and
 * the queue is already the bucket that works oldest first. Listing those would
 * name the ordinary case as an exception — and dispatching a reviewer at one
 * would read a diff its author is half way through.
 *
 * What is left is work that has fallen out of every mechanism foreman has: a
 * task marked done whose branch never landed, one canceled with commits still
 * on it, and one deleted outright, which has no status at all.
 */
export const isUnread = (branch: {
  readonly merged: boolean;
  readonly status: string | undefined;
}): boolean => !branch.merged && !REACHABLE.has(branch.status ?? "");

/**
 * How long an unread branch has been waiting, for the oldest-first order.
 *
 * A branch whose task is gone has no activity to read and sorts first: it is
 * the one nothing can recover on its own, so it is the one an operator should
 * see at the top rather than under everything foreman is already handling.
 */
export const waiting = (branch: { readonly activity: Date | undefined }): number =>
  branch.activity?.getTime() ?? 0;

/**
 * Whether foreman may put an unread branch back in front of a reviewer itself.
 *
 * `done` is the one status where it can. It says the task finished, so the
 * branch was work somebody meant to keep, and unmerged commits behind it mean
 * a landing that never completed — a state foreman's own pipeline produced and
 * can therefore correct without asking.
 *
 * `canceled` is not the same answer wearing a different word. Somebody decided
 * that work should not happen, and an automatic review would spend a rung
 * relitigating the decision; those branches are shown and left. A deleted task
 * has no id to dispatch against at all.
 */
export const recoverable = (branch: { readonly status: string | undefined }): boolean =>
  branch.status === "done";

/**
 * Shapes the dashboard's landed column out of every done task the task store returns.
 *
 * tasks list has no limit and no order foreman can rely on — it comes back
 * grouped by project in config order — so the window is applied here and the
 * survivors are put in landing order. `lastActivityAt` is when a done task
 * was last touched, which for a done task is when it landed.
 */
export const landedColumn = (
  landed: ReadonlyArray<Item>,
  now: DateTime.DateTime,
  windowDays: number,
): ReadonlyArray<Item> => {
  const cutoff = DateTime.subtract(now, { days: windowDays });
  return landed
    .filter((item) => DateTime.isGreaterThan(DateTime.fromDateUnsafe(item.lastActivityAt), cutoff))
    .sort((first, second) => second.lastActivityAt.getTime() - first.lastActivityAt.getTime());
};

/**
 * Splits work handed back for review by whether there is any work in it.
 *
 * Two proofs are needed, and the task store can only give one. The `by-*` label proves
 * foreman authored the branch; only a commit on that branch proves the author
 * produced something. An agent can hand off having written nothing, and then a
 * reviewer is paid to read an empty diff — or, on a task small enough to skip
 * review, an empty merge commit lands.
 *
 * `committed` holds the tasks whose branch carries commits of its own, which is
 * the same read that finds unread branches. Of its own, not merely of ones
 * the checkout lacks: a branch already merged — by foreman on an earlier tick,
 * or by hand — proves its author wrote something just as well, and reading that
 * as an empty branch sends finished work back to the queue.
 *
 * Two empty branches are worth a reviewer. One is the author's claim that the
 * trunk already does what the task asks — a finding about the codebase rather
 * than an absence of work, and the only ending that closes a task the backlog
 * has outlived. The other is a task labelled `research`, whose deliverable is a
 * report in the task log rather than commits. Both are claims, not verdicts:
 * the reviewer confirms the already-done one against the trunk and the research
 * one against its evidence, and an ordinary rejection sends a false one back.
 */
export const reviewable = (
  reviewing: ReadonlyArray<Active>,
  committed: ReadonlySet<string>,
  pipelines: ReadonlyMap<string, ProjectPipeline>,
): {
  readonly review: ReadonlyArray<Active>;
  readonly unbacked: ReadonlyArray<Active>;
} => {
  const authored = reviewing.filter(({ task }) => authoredBy(task) !== undefined);
  const readable = ({ task }: Active) =>
    committed.has(task.id) || claimsAlreadyDone(pipelines, task) || isResearch(task);
  return {
    review: authored.filter(readable),
    unbacked: authored.filter((active) => !readable(active)),
  };
};

/**
 * The workspaces this dispatcher owns, out of a roster that shows every dispatcher's.
 *
 * The fleet lists every task's workers whoever started them. Two foremen
 * against different configs are not competing for the same slots, so the
 * fleet's own label is the only ownership a worker carries. A foreman worker's
 * checkout is what the config's project set scopes, and the fleet reports it,
 * so this is settled before the store is asked anything.
 *
 * The checkout rather than the task's project, because the checkout is what
 * foreman acts on — worktree, branch, landing — and it is still there after
 * the task is deleted, which is when ownership most needs an answer. A
 * foreman workspace with no worktree at all has no checkout to be scoped by and
 * is therefore nobody's: foreman never opens one.
 *
 * A hand worker has no checkout label, so it is kept whatever its checkout;
 * the caller scopes it by its task's project instead.
 */
export const ours = (
  roster: ReadonlyArray<Worker>,
  checkouts: ReadonlySet<string>,
): ReadonlyArray<Worker> =>
  roster.filter(
    (worker) =>
      worker.owner === "hand" ||
      (worker.repository !== undefined && checkouts.has(worker.repository)),
  );

/**
 * The workspaces this dispatcher may act on, split out of a roster that shows
 * every dispatcher's.
 *
 * The caller has already scoped the roster to the checkouts the config names,
 * which is the ownership the world records. What is left here is the join to
 * the store: a workspace whose task the store denies is an orphan the caller
 * surfaces, and it must not eat a slot nothing will ever free.
 *
 * Both shapes come back from the same pass so they cannot disagree: `owned` is
 * what settle and the dashboard may touch, and `workers` is the roster shape
 * slots are counted from.
 */
export const scopeRoster = (
  roster: ReadonlyArray<Worker>,
  tasks: ReadonlyMap<string, Item>,
): {
  readonly owned: ReadonlyArray<Owned>;
  readonly workers: ReadonlyArray<Worker>;
} => {
  const owned: Array<Owned> = [];
  const kept = new Set<string>();
  for (const worker of roster) {
    const task = tasks.get(worker.task);
    if (!task) continue;
    kept.add(worker.task);
    const pane = worker.roles.get(reviewedBy(task) ? "review" : "author");
    owned.push({
      task,
      worker: { ...worker, state: pane?.state ?? "gone", since: pane?.since },
      kind: reviewedBy(task) ?? authoredBy(task),
    });
  }
  return { owned, workers: roster.filter((worker) => kept.has(worker.task)) };
};

/**
 * What a climb reads off a task: which rung it is on, and how to name it.
 *
 * Written structurally because both a queued task and a claimed one climb, and
 * they are different shapes — a queued task has no status yet.
 */
export interface Climbing {
  readonly id: string;
  readonly title: string;
  readonly labels: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<Run>;
  readonly charges: ReadonlyArray<Charge>;
  readonly parked: string | undefined;
}

/** History read above a stopped agent's screen when looking for a usage wall. */
const WALL_READ_LINES = 40;

/** The account a stopped author ran on, and the wall text its screen ended on. */
interface UsageWall {
  readonly provider: string;
  readonly text: string;
}

/** A rung, as the multiplexer needs it: which program, and which model inside it. */
const spawnAs = (rung: Seat, prompt: string, role: AgentRole): SpawnOptions => ({
  kind: rung.harness,
  model: rung.model,
  thinking: rung.thinking,
  prompt,
  role,
});

/** Everything the dashboard draws, and everything the loop decided from. */
export interface FleetState {
  /**
   * The projects this reading covers (`src/projects.ts`), with those whose
   * tracker did not answer, which are also held `unreachable`.
   */
  readonly projects: ReadonlyArray<Project>;
  /** Ready work in dispatch order. */
  readonly queue: ReadonlyArray<Item>;

  /**
   * Tasks parked at the operator's rung, above the last model in the ladder.
   *
   * They arrive by climbing off the top — nothing configured could finish them
   * — or by being pinned there by hand, which is what work that was never
   * specified needs: dispatching it once to discover that wastes a run. Either
   * way the answer is a person writing the decision into the task and then
   * removing the label.
   */
  readonly yours: ReadonlyArray<Item>;

  /**
   * Projects outside the managed set that still hold foreman's mid-pipeline
   * tasks. Closing a project's last space drops it from every other column;
   * these rows are the signal that work is waiting for a space to reopen.
   * One row per project; no actions — the fix is outside the screen.
   */
  readonly stranded: ReadonlyArray<Stranded>;

  readonly working: ReadonlyArray<Active>;
  readonly review: ReadonlyArray<Active>;
  readonly landed: ReadonlyArray<Item>;
  readonly decisions: ReadonlyArray<Active>;
  readonly committed: ReadonlySet<string>;
  readonly resumable: ReadonlySet<string>;

  /**
   * Branches holding commits the project never took, that no reviewer is
   * going to read on its own.
   */
  readonly unreviewed: ReadonlyArray<Unreviewed>;

  /**
   * Branches whose task is under review but that the trunk has moved past, so
   * a review of them could never be applied.
   *
   * The review pass holds these tasks out — the branch is why — and the
   * operator decides what to do with the work. So this column is where the
   * fleet says "about to spend a review that cannot land", before it happens.
   */
  readonly stale: ReadonlyArray<StaleRow>;

  /**
   * Workspaces in a project foreman manages whose tasks are absent from the store.
   *
   * A task can be deleted while its workspace is open, and after that nothing
   * in the pipeline mentions the workspace: no column shows it, no slot counts
   * it, and no tick will ever dispatch into it — so left alone it stays open
   * forever holding a worktree. Asked about rather than swept, because the
   * worktree may still hold uncommitted work and no task remains to record
   * what it was.
   */
  readonly orphans: ReadonlyArray<Worker>;

  /**
   * Projects whose checkout is not free to work against, and why.
   *
   * The operator is working there, or the checkout has no branch a landing
   * could move. Their tasks stay in the queue until the checkout is free
   * again. Naming them and the reason is the point: a queue that stops moving
   * for a cause nobody can see reads as a broken dispatcher.
   */
  readonly held: ReadonlyArray<Held>;

  /**
   * What each account behind the ladder has left of its allowance.
   *
   * Read from the providers themselves every tick, like everything else, and
   * held nowhere: an allowance is the world's fact, not foreman's. A provider
   * foreman could not reach is carried with `unreadable` set rather than
   * reported as spent, so the dashboard can say why it is absent while the
   * gate — and the empty `allowances` — treat it as neither spent nor a wall.
   *
   * On the state rather than derived in the view because it is what the gate
   * decided from: a fleet that stops dispatching must be able to show the same
   * numbers it stopped on.
   */
  readonly providers: ReadonlyArray<Provider>;
  /** The operator's policy as this reading found it. */
  readonly policy: Policy;
  /** The fleet's workspaces of known tasks: the roster slots are counted from. */
  readonly workers: ReadonlyArray<Worker>;
  /** Why the policy file could not be read, which is why the fleet is paused. */
  readonly policyError: string | undefined;
  /** Each project's pipeline as this reading found it; a stopped one says why. */
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  /**
   * Where each queued, claimed and reviewing task stands in its project's
   * pipeline: what the plan decided from. A task in a stopped project is
   * `Outside`.
   */
  readonly placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>;
  /** The epics being driven over the queued and claimed tasks, each with its direct children. */
  readonly epics: ReadonlyArray<EpicProgress>;
  /** Each grant's scope, mapped to the unfinished tasks it reaches. */
  readonly scopes: Scopes;
  /** Steps the policy holds for one approval; see `Ask`. */
  readonly asks: ReadonlyArray<Ask>;
  /** The GitHub repo of each project whose checkout is on GitHub, whatever its tracker. */
  readonly repos: ReadonlyMap<string, string>;
  /** The web page of each queued and claimed task whose tracker has one. */
  readonly urls: ReadonlyMap<string, string>;
  /** What the pull request of each task at a pull-request land block reads. */
  readonly pullRequests: ReadonlyMap<string, PullRequestReading>;
  /** The tasks whose pull request the plan merges this reading: every land gate permits it. */
  readonly merging: ReadonlySet<string>;

  /**
   * When this reading of the world was taken.
   *
   * The only thing foreman knows about its own progress. A tick reads the
   * world, publishes it, and only then acts on it — and acting can take
   * minutes, because landing runs the project's verification command. Nothing
   * else records that foreman is mid-verify rather than wedged, so the age of
   * this timestamp is that signal: it counts up while a tick works and resets
   * when the next one reads. Seconds mean a moving fleet, minutes mean a tick
   * inside something long. `undefined` before the first read completes.
   */
  readonly observedAt: DateTime.Utc | undefined;

  /**
   * Bytes of RAM the kernel still has for new work (`MemAvailable`), or
   * `undefined` when `/proc` could not be read. Shown beside the reading's age;
   * never a dispatch gate — the operator decides whether to open another slot.
   */
  readonly availableMemory: number | undefined;

  /**
   * Resident set attributed to each live worker's worktree, keyed by task id.
   * Children under the worktree count too. Empty when nothing is attributed.
   */
  readonly workerMemory: ReadonlyMap<string, number>;
}

/**
 * A branch carrying commits nobody has been sent to read.
 *
 * `title` and `status` are absent when the task itself is gone — the branch
 * the task store has stopped tracking, which is why git is asked rather than records. Such
 * a branch can be shown but not recovered: every workspace, prompt and merge
 * in foreman is addressed by task id, so there is nothing left to dispatch
 * against.
 */
export interface Unreviewed {
  readonly project: string;
  readonly branch: string;
  readonly task: string;
  readonly title: string | undefined;
  readonly status: string | undefined;
  /** When its task last moved, which is the order these are recovered in. */
  readonly activity: Date | undefined;
}

/**
 * A branch the trunk has overtaken, under a task that is still in review.
 *
 * The task rides whole because the operator acts on it — releasing it is what
 * sends the work back to the queue instead of paying for a review that could
 * never land. `paths` and `modifyDelete` are the fact `Branch.stale` carries,
 * so the row can say what a rebase would have to face.
 */
export interface StaleRow {
  readonly project: string;
  readonly branch: string;
  readonly task: Item;
  readonly paths: ReadonlyArray<string>;
  readonly modifyDelete: boolean;
}

/**
 * A project held out of the queue, with the reason it is held.
 *
 * `reason` is what the dashboard gates actions on — only a `dirty` hold has
 * uncommitted work for an onboarding agent to salvage. `detail` is what the
 * operator reads; it comes from the same probe the landing verdict reads, so
 * the two never disagree about why a checkout is busy. An `unreachable` hold is
 * the project's tracker, not its checkout: the tracker did not answer this
 * reading, and the project takes no step until it does.
 */
export interface Held {
  readonly project: string;
  /** `ladder`: the registry's ladder cannot dispatch, so every open project is held. */
  readonly reason: ProjectHoldReason;
  readonly detail: string;
  /** For a `busy` hold, the task branch the checkout has out; that task is not held. */
  readonly branch?: string;
}

/**
 * One account behind the ladder, as the dashboard reads it.
 *
 * `Usage` is the probe's answer — what the provider says it has left. On top
 * of it the dispatcher adds the two things the probe never says: which rungs
 * draw on this account (read off the same ladder the gate reads), and why the
 * account could not be read at all when it could not. An unreadable account
 * carries empty `allowances`, so the gate's `exhausted` probe reads it as
 * neither spent nor a wall.
 */
export interface Provider extends Usage {
  /** The rungs this account stops when spent (`rungsOn`). */
  readonly rungs: ReadonlyArray<string>;
  /** The reviewers this account stops when spent (`seatsOn`). */
  readonly reviewers: ReadonlyArray<string>;
  readonly unreadable: string | undefined;
}

/**
 * What starting a task's author by hand did: the rung it started on, or why it
 * started nothing. Every reason is a fact of the reading, so the same command
 * may start the author once the operator or an allowance reset changes it.
 */
export type Authored =
  | { readonly _tag: "Started"; readonly rung: string }
  /** The project's pipeline is stopped, or the task's route has no author block. */
  | { readonly _tag: "NoAuthorBlock"; readonly project: string }
  /** The named rung is not one foreman can dispatch. */
  | { readonly _tag: "UnknownRung"; readonly rung: string; readonly rungs: ReadonlyArray<string> }
  /** No seat of the block can take the task now: `seat` says why. */
  | {
      readonly _tag: "NoSeat";
      readonly seat: Exclude<BlockSeat["_tag"], "Dispatch">;
      readonly model: string;
    }
  /** The task's project is no open space's checkout. */
  | { readonly _tag: "Unmanaged"; readonly project: string };

/** Why an author was not started, as one line. */
export const notAuthored = (authored: Exclude<Authored, { readonly _tag: "Started" }>): string =>
  Match.valueTags(authored, {
    NoAuthorBlock: ({ project }) =>
      `${project}'s pipeline is stopped, or the task's route has no author block`,
    UnknownRung: ({ rung, rungs }) => `no dispatchable rung ${rung}; rungs: ${rungs.join(", ")}`,
    NoSeat: ({ seat, model }) => noSeat("author", model, seat),
    Unmanaged: ({ project }) => `${project} is not an open project`,
  });

/** Why an agent block found no seat for a task. */
const noSeat = (
  role: AgentRole,
  model: string,
  seat: Exclude<BlockSeat["_tag"], "Dispatch">,
): string =>
  seat === "Waiting"
    ? `no account with room for ${model}`
    : `no ${role === "author" ? "rung" : "reviewer"} of ${model} is left that has not failed it`;

/** A task and the workspace running it, if the multiplexer still has one. */
export interface Active {
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly kind: string | undefined;
  /**
   * What makes this row a decision when the task's status cannot say: a
   * dispatch that failed twice alike, or a last exit the drawing lost. Absent
   * for the other kinds.
   */
  readonly cause?: DecisionCause;
}

/** Why a task is a decision, with the detail the operator reads on its row. */
export type DecisionCause =
  | { readonly _tag: "DispatchFailed"; readonly detail: string }
  | { readonly _tag: "ExitGone"; readonly detail: string }
  | { readonly _tag: "LandingReturned"; readonly detail: string };

export interface InterventionTarget {
  readonly task: Item | Item;
  readonly worker: Worker | undefined;
}

export interface Owned {
  readonly task: Item;
  readonly worker: Worker;
  readonly kind: string | undefined;
}

/**
 * Everything derived from one observation, for every consumer of it.
 *
 * An observation is what the sources said; this is what foreman makes of it.
 * Nothing here is read back from anywhere — a field that would need another
 * question asked belongs in the reading, not in what the reading implies.
 */
interface Interpretation extends FleetState {
  readonly owned: ReadonlyArray<Owned>;

  /**
   * Tasks whose next agent would run on an account with nothing left.
   *
   * Not part of `FleetState`: the dashboard shows the accounts themselves,
   * which is what an operator can act on, while this is the same reading
   * folded onto the tasks fill would otherwise have started.
   */
  readonly outOfQuota: ReadonlySet<string>;

  /**
   * Tasks handed back for review whose branch holds no commits.
   *
   * Not part of `FleetState`: settle returns each of these to the queue on the
   * same tick that finds it, so it is a step's input rather than anything the
   * dashboard could draw.
   */
  readonly unbacked: ReadonlyArray<Active>;

  /** The approved branches the plan lands; settle runs them. */
  readonly lands: ReadonlyArray<PlannedLanding>;

  /** The checks the plan runs on branch tips; settle runs them. */
  readonly checks: ReadonlyArray<PlannedCheck>;

  /** The merged branches no live task still points at, for the sweep. */
  readonly prunable: ReadonlyArray<{
    readonly project: string;
    readonly directory: string;
    readonly branch: string;
    readonly task: string;
  }>;
}

/** The state before the first reading: nothing read, under the default policy. */
export const EMPTY_FLEET: FleetState = {
  projects: [],
  queue: [],
  yours: [],
  stranded: [],
  working: [],
  review: [],
  landed: [],
  decisions: [],
  committed: new Set(),
  resumable: new Set(),
  unreviewed: [],
  stale: [],
  orphans: [],
  held: [],
  providers: [],
  policy: DEFAULT_POLICY,
  workers: [],
  policyError: undefined,
  pipelines: new Map(),
  placed: [],
  epics: [],
  scopes: new Map(),
  asks: [],
  repos: new Map(),
  urls: new Map(),
  pullRequests: new Map(),
  merging: new Set(),
  observedAt: undefined,
  availableMemory: undefined,
  workerMemory: new Map(),
};

/**
 * Where a task's new workspace goes on its route: a worktree of its own, the
 * operator's checkout put on the task's branch, or nothing for a task that
 * works on the operator's own branch, which attaches to the checkout as it is.
 */
export const newWorkspace = (
  workspace: Workspace | undefined,
  project: Pick<Project, "name" | "directory">,
  task: string,
): string | undefined =>
  workspace === "none"
    ? undefined
    : workspace === "branch"
      ? project.directory
      : directoryFor(project.name, task);

/** The token in the environment variable `name`, for an approving review; none when it is unset or empty. */
const reviewToken = (name: string | undefined): string | undefined =>
  name === undefined ? undefined : process.env[name] || undefined;
