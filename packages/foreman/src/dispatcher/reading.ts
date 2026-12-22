import { DateTime, Effect, Fiber, Option, Ref, SubscriptionRef } from "effect";
import { Registry } from "../registry.ts";
import { activeBreak, breakOf, Quota } from "../quota.ts";
import { accountsWithHolds, holdsOn, readWallHolds, withFreshHolds } from "../wall-hold.ts";
import { accountsOf, ladderProblem, rungsOn, seatsOn } from "../ladder.ts";
import { type Seats } from "../reviewers.ts";
import { spendsName } from "../account.ts";
import { Logins } from "../logins.ts";
import { Settings } from "../config.ts";
import { Records, type Item } from "../records.ts";
import { authoredBy } from "../lap.ts";
import { Paths } from "../paths.ts";
import { Fleet } from "../fleet.ts";
import {
  type DispatchFailure,
  failedTasks,
  failureDecisions,
  isUnread,
  landedColumn,
  waiting,
} from "./fleet-state.ts";
import { Machine } from "../machine.ts";
import { readQueue, runtimeDir } from "../heavy-queue.ts";
import { modeOf } from "../policy.ts";
import { Refused, RegistryError } from "../errors.ts";
import { type Held, type Interpretation, type Provider, type Unreviewed } from "./model.ts";
import { DispatcherState, makeFailures } from "./state.ts";
import { makePolicyModule } from "./policy.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { makeWorld, type Observation } from "./world.ts";
import { dispatchFrom } from "./dispatch-plan.ts";
import { makeDecisionAnswers } from "./decision-answers.ts";
import type { Idleness } from "./idle.ts";

/** The tick's ladder and reviewers, or why they cannot dispatch. */
export type SeatsReading =
  | { readonly _tag: "Usable"; readonly seats: Seats }
  | { readonly _tag: "Unusable"; readonly reason: string };

/**
 * The readings a tick takes, over the state it publishes.
 *
 * `read` asks the world and publishes the wide reading the dashboard draws;
 * `readDispatch` takes the narrow one fill decides from. Both are here so the
 * two readings cannot disagree about what the same world said.
 */
export const makeReading = Effect.gen(function* () {
  const settings = yield* Settings;
  const paths = yield* Paths;
  const records = yield* Records;
  const machine = yield* Machine;
  const fleet = yield* Fleet;
  const quota = yield* Quota;
  const registry = yield* Registry;
  const logins = yield* Logins;
  const dispatcherState = yield* DispatcherState;
  const state = dispatcherState.fleet;
  const repoAt = dispatcherState.repoAt;
  const everProbed = dispatcherState.everProbed;
  const landingHolds = dispatcherState.landingHolds;
  const targetRed = dispatcherState.targetRed;
  const forgeStalled = dispatcherState.forgeStalled;
  const { publishPolicy } = yield* makePolicyModule;
  const { observe } = yield* makeWorld;
  const { readFailures } = yield* makeFailures;
  const decisionAnswers = yield* makeDecisionAnswers;

  /** The tasks that can fail a dispatch, and their tally from the task logs. */
  const failuresOf = (observation: Observation) =>
    readFailures(
      [...observation.queue, ...observation.claimed, ...observation.reviewing].map(
        (task) => task.id,
      ),
    );
  const { eachProject, holdingUncommittedWork } = yield* makeWorkspaces;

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
      const wanted = yield* probeWanted;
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

      // Read once: the tick's fill decides from this same tally.
      const failures = yield* failuresOf(observation);
      const interpreted = yield* interpret(observation, providers, failures);
      const held =
        reading._tag === "Usable" ? interpreted : withLadderHold(interpreted, reading.reason);
      const idle = yield* idleAfterGrace(
        interpreted.idleness,
        DateTime.toDate(yield* DateTime.now),
      );
      const current = { ...held, idle };
      yield* SubscriptionRef.set(state, current);
      // The file may have changed after this reading took its copy, and then
      // this set overwrote the watcher's newer copy, so publish the file again.
      yield* publishPolicy;
      return { current, providers, failures };
    });

  /**
   * The idleness once it has lasted `idleGrace`. The start is remembered
   * until a reading is not idle; a reason that changes while idle keeps it.
   */
  const idleAfterGrace = (why: Idleness | undefined, now: Date) =>
    Ref.modify(dispatcherState.idleSince, (since) => {
      if (why === undefined) return [undefined, undefined] as const;
      const began = since ?? now;
      const lasted = now.getTime() - began.getTime() >= settings.idleGrace * 60_000;
      return [lasted ? { why, since: began } : undefined, began] as const;
    });

  /**
   * Whether this tick reads the accounts: unless the fleet is paused, and once
   * at the start so the first reading has them. A draining fleet still needs
   * them for the work under way. The policy is the previous reading's, so a
   * pause takes one poll to stop the probes.
   */
  const probeWanted = Effect.gen(function* () {
    const previousPolicy = (yield* SubscriptionRef.get(state)).policy;
    return modeOf(previousPolicy) !== "paused" || !(yield* Ref.get(everProbed));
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
  const readSeats = Effect.gen(function* () {
    // The logins are read with the allowances, once per tick that reads them:
    // a login changes on the order of days, so a tick that does not probe
    // keeps the accounts the last probing tick derived.
    if (yield* probeWanted) yield* logins.expire;
    return yield* seatsNow;
  }).pipe(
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
   * An account foreman could not read, its login included, is carried to the
   * dashboard but never counted as spent: an unreachable usage endpoint is
   * foreman's own network trouble, and stopping the fleet on it would be the
   * opposite of what the gate is for. Its rungs stay dispatchable, unless a
   * usage wall the account's agents hit holds it (`holds` on its row).
   */
  const readProviders = (seats: Seats) =>
    Effect.gen(function* () {
      const now = DateTime.toDate(yield* DateTime.now);
      const previous = yield* SubscriptionRef.get(state);
      const previousByAccount = new Map(
        previous.providers.map((provider) => [provider.account, provider]),
      );
      const holds = yield* readWallHolds(records.closedSince, settings.wallHold, seats, now);
      return yield* Effect.forEach(
        accountsWithHolds(accountsOf(seats.ladder, seats.reviewers), holds),
        (spends) => {
          const provider = spendsName(spends);
          const rungs = rungsOn(seats.ladder, provider);
          const reviewers = seatsOn(seats.reviewers, provider);
          return quota.usage(spends).pipe(
            Effect.map((usage): Provider => ({
              onBreak: breakOf(usage, now, settings.paceOf(provider)),
              account: provider,
              spends,
              plan: usage.plan,
              allowances: usage.allowances,
              rungs,
              reviewers,
              unreadable: undefined,
              holds: holdsOn(holds, provider),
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
                  account: provider,
                  spends,
                  plan: undefined,
                  allowances: [],
                  rungs,
                  reviewers,
                  unreadable: error.detail,
                  onBreak: activeBreak(previousByAccount.get(provider)?.onBreak, now),
                  holds: holdsOn(holds, provider),
                }),
              ),
            ),
          );
        },
        { concurrency: "unbounded" },
      );
    });

  /** What fill decides from: one reading, narrowed to what a dispatch turns on. */
  const readDispatch = (
    providers: ReadonlyArray<Provider>,
    seats: Seats,
    failures: ReadonlyMap<string, DispatchFailure>,
  ) =>
    Effect.gen(function* () {
      const observation = yield* observe(seats);
      const failed = failedTasks(failures);
      // Settle may have ended a run on a usage wall since the readings were
      // taken, which holds its account for the tasks fill is about to start.
      const held = withFreshHolds(
        providers,
        yield* readWallHolds(
          records.closedSince,
          settings.wallHold,
          seats,
          DateTime.toDate(yield* DateTime.now),
        ),
      );
      // The dispatch steps pick a seat from the published state, so the fresh
      // holds are published too.
      yield* SubscriptionRef.update(state, (current) => ({ ...current, providers: held }));
      // Read once per tick, for fill alone: which rung of a level is next
      // in turn turns no gate, so the wide reading has no use for it.
      const lastStarts = yield* records.lastStarts;
      return {
        ...dispatchFrom(observation, held, failed, yield* Ref.get(landingHolds)),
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
  const interpret = (
    observation: Observation,
    providers: ReadonlyArray<Provider>,
    failures: ReadonlyMap<string, DispatchFailure>,
  ) =>
    Effect.gen(function* () {
      const failed = failedTasks(failures);
      const current = dispatchFrom(observation, providers, failed, yield* Ref.get(landingHolds));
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
      const holdingWork = yield* Effect.forEach(
        [...Map.groupBy([...workCandidates.values()], (task) => task.project)],
        ([projectName, tasks]) => {
          const project = projects.find((candidate) => candidate.name === projectName);
          return project === undefined
            ? Effect.succeed([] as ReadonlyArray<string>)
            : holdingUncommittedWork(tasks, project);
        },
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
      const failedItems = yield* Effect.forEach(failed, ([task]) =>
        records.show(task).pipe(
          Effect.map((item) => [task, item] as const),
          // The task may have been closed or deleted since it failed.
          Effect.orElseSucceed(() => undefined),
        ),
      ).pipe(
        Effect.map(
          (rows) =>
            new Map(rows.filter((row): row is readonly [string, Item] => row !== undefined)),
        ),
      );
      const failedDecisions = failureDecisions(failed, failedItems);
      const answered = yield* decisionAnswers.rows(observation.projects, current.policy);

      // The GitHub repo of each project whose checkout is on GitHub, whatever
      // its tracker: the same read the pull-request landing makes, cached per
      // checkout once it answers. A checkout with no GitHub remote has none.
      // The reading holds each checkout, so it asks by checkout (`repoAt`).
      const repos = new Map(
        yield* Effect.forEach(observation.everyProject, (project) =>
          repoAt(project.directory).pipe(
            Effect.map((repo) => [[project.name, repo] as const]),
            Effect.orElseSucceed(() => []),
          ),
        ).pipe(Effect.map((entries) => entries.flat())),
      );

      // Free RAM and what each terminal, task and project holds: a hint for
      // the operator, never a gate. A multiplexer that does not answer leaves
      // the reading without it, because every process outside a terminal
      // would otherwise read as a leftover.
      const terminals = yield* fleet.terminals.pipe(Effect.option);
      const availableMemory = yield* machine.available;
      // The runs that hold a heavy slot: their trees are leftovers no one should end.
      // Only the holders matter here, so the recorded runs (a store read) are left out.
      const heavyRuns = readQueue(runtimeDir(), current.policy.heavy.slots, []).running.map(
        (holder) => holder.pid,
      );
      const power = Option.isNone(terminals)
        ? Option.none()
        : yield* machine.power(
            terminals.value,
            { projects: current.projects, checkouts: paths.checkouts, worktrees: paths.worktrees },
            heavyRuns,
          );

      return {
        ...current,
        resumable,
        // A hold says why a landing the plan takes did not happen, so a task
        // that left the landing (a new commit, closed by hand, the gate turned
        // off) takes its hold with it, and an approval later starts clean.
        landingHolds: yield* Ref.updateAndGet(landingHolds, (holds) => {
          const landing = new Set(current.lands.map(({ task }) => task.id));
          return new Map([...holds].filter(([task]) => landing.has(task)));
        }),
        targetRed: new Map(
          [...(yield* Ref.get(targetRed))].map(([project, red]) => [project, red.output]),
        ),
        forgeStalled: yield* Ref.get(forgeStalled),
        unreviewed,
        // Newest landing first: the column is history, and the task store returns it
        // grouped by project in config order rather than by when work landed.
        landed: landedColumn(landed, now, settings.landedWindow),
        decisions: [...current.decisions, ...failedDecisions, ...answered],
        repos,
        availableMemory: Option.getOrUndefined(availableMemory),
        power: Option.getOrUndefined(power),
        observedAt: now,
        // The grace is counted in `read`, which holds the idleness's start.
        idle: undefined,
      } satisfies Interpretation;
    });

  return { seatsNow, read, readProviders, readSeats, readWorld, readDispatch, withLadderHold };
});
