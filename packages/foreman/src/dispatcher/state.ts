import {
  Context,
  Effect,
  type Exit,
  FiberHandle,
  FiberMap,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  SubscriptionRef,
} from "effect";
import type { RepositoryError } from "../errors.ts";
import type { Landing } from "../repository.ts";
import { checkoutRepos } from "../github-tracker.ts";
import { Fleet } from "../fleet.ts";
import { Paths } from "../paths.ts";
import { readPolicy } from "../policy-file.ts";
import {
  type DispatchFailure,
  dispatchFailureDetail,
  FAILURE_CLEARED_LINE,
  FAILURE_LINE,
  failureInLog,
  nextFailure,
} from "./fleet-state.ts";
import { Tracker } from "../tracker.ts";
import { EMPTY_FLEET, type FleetState } from "./model.ts";

/**
 * Dispatcher-local observations and services. The world records the work,
 * but only this dispatcher knows why its last dispatch or landing failed.
 */
/**
 * A landing target seen failing its verification on its own. `tip` is the
 * commit it failed at: the redness is a fact about that commit, so a landing
 * that only waits on it need not run again until the target moves. `output`
 * is the end of what the target's run printed.
 */
export interface RedTarget {
  readonly tip: string;
  readonly output: string;
}

/**
 * What a project's proving fiber concluded for one task: the commit it
 * proved and the verdict, or the repository failure that stopped it. The tick
 * takes it out on the landing's next attempt.
 */
export interface Proved {
  readonly commit: string;
  readonly exit: Exit.Exit<Landing, RepositoryError>;
}

/**
 * The proving fibers. At most one runs per project, which makes the key the
 * project's name; a finished proof waits in `results`, by task id, until
 * the tick reads it.
 */
export interface Proofs {
  readonly fibers: FiberMap.FiberMap<string>;
  readonly results: Ref.Ref<ReadonlyMap<string, Proved>>;
}

export interface DispatcherStateShape {
  /** The dashboard state, replaced as a whole on every tick. */
  readonly fleet: SubscriptionRef.SubscriptionRef<FleetState>;
  /**
   * Why each task at a landing did not land on its last attempt, by task id.
   * A landing that is refused or held writes nothing to the world, so without
   * this the reading would show only a task waiting. Each reading keeps an
   * entry only for a task its plan lands.
   */
  readonly landingHolds: Ref.Ref<ReadonlyMap<string, string>>;
  /**
   * Each project's landing target that fails its verification on its own, by
   * project. The landing writes it on a `Red` verdict, and takes it out when
   * a verification shows the target green: a landing that passes, or one
   * that broke a target that passed.
   */
  readonly targetRed: Ref.Ref<ReadonlyMap<string, RedTarget>>;
  /**
   * When the fleet's current idleness began, as this process first saw it.
   * Cleared by the first reading that is not idle. A restart begins a new
   * grace period with the first idle reading.
   */
  readonly idleSince: Ref.Ref<Date | undefined>;
  /**
   * Each project whose last push to its `forge` failed, by project, with the
   * reason. A landing that pushes clears it. A failed push never undoes the
   * merge, so this is the only record that the forge is behind the target.
   */
  readonly forgeStalled: Ref.Ref<ReadonlyMap<string, string>>;
  /** Each project's proving fiber and the results it handed back. */
  readonly proofs: Proofs;
  /** The running check of open questions against recorded decisions, at most one. */
  readonly checking: FiberHandle.FiberHandle<void>;
  /** Whether the accounts have been read at all yet. */
  readonly everProbed: Ref.Ref<boolean>;
  /** The queue that wakes the loop after a command. */
  readonly wake: Queue.Queue<void>;
  /** Why `gh` is not signed in, asked once when `run` starts. */
  readonly signedOut: Ref.Ref<Option.Option<string>>;
  /** The GitHub repo of each project, cached per checkout. */
  readonly repoOf: Repos["repoOf"];
  /** The GitHub repo of a checkout, cached. */
  readonly repoAt: Repos["repoAt"];
  /** The policy file's file system, taken once and handed to every write. */
  readonly platform: Context.Context<FileSystem.FileSystem | Path.Path | Fleet>;
}

export class DispatcherState extends Context.Service<DispatcherState, DispatcherStateShape>()(
  "DispatcherState",
) {}

/** Builds the state the dispatcher layer provides to its modules. */
export const makeDispatcherState = Effect.gen(function* () {
  const paths = yield* Paths;
  // Fleet rides along because the dispatcher's own policy writes pass `updatePolicy`'s caller check.
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path | Fleet>();
  const { repoOf, repoAt } = yield* checkoutRepos(
    readPolicy(paths.policy).pipe(
      Effect.provideContext(platform),
      Effect.map(({ policy }) => policy),
    ),
  );
  const fleetState = yield* SubscriptionRef.make<FleetState>(EMPTY_FLEET);
  const landingHolds = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const targetRed = yield* Ref.make<ReadonlyMap<string, RedTarget>>(new Map());
  const idleSince = yield* Ref.make<Date | undefined>(undefined);
  const forgeStalled = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const proofs: Proofs = {
    fibers: yield* FiberMap.make<string>(),
    results: yield* Ref.make<ReadonlyMap<string, Proved>>(new Map()),
  };
  const everProbed = yield* Ref.make(false);
  const checking = yield* FiberHandle.make<void>();
  const wake = yield* Queue.sliding<void>(1);
  const signedOut = yield* Ref.make(Option.none<string>());
  return {
    fleet: fleetState,
    landingHolds,
    targetRed,
    idleSince,
    forgeStalled,
    proofs,
    checking,
    everProbed,
    wake,
    signedOut,
    repoOf,
    repoAt,
    platform,
  } satisfies DispatcherStateShape;
});

/**
 * The dispatch-failure tally, kept in each task's log, and the writes and read
 * that move it.
 *
 * A dispatch failure is observed by trying, and the trying is what must stop:
 * the worktree that made `open` fail will still exist next tick, so a retry
 * learns nothing. Two identical failures move the task to a decision instead
 * of a third attempt. The tally is in the world, so serve, a one-shot `retry`
 * and the dashboard's action all see and clear the same one.
 */
export const makeFailures = Effect.gen(function* () {
  const tracker = yield* Tracker;

  const tallyOf = (task: string) =>
    tracker.recentLogs(task).pipe(Effect.map((logs) => failureInLog(logs)));

  /**
   * Writes a failure to its task's log, and says so when the failure is news
   * or holds the task, rather than once per try.
   */
  const recordFailure = (task: string, error: unknown) =>
    Effect.gen(function* () {
      const detail = String(error);
      const prior = yield* tallyOf(task);
      const { failure, report } = nextFailure(prior, detail);
      yield* tracker.log(task, `${FAILURE_LINE}${detail}`);
      if (report === "first") yield* Effect.logWarning(`dispatching ${task} failed: ${detail}`);
      else if (report === "held")
        yield* Effect.logWarning(
          `dispatching ${task} failed ${failure.tries} times: ${dispatchFailureDetail(detail)}`,
        );
    }).pipe(
      Effect.catch((error) => Effect.logWarning(`recording ${task}'s failure failed: ${error}`)),
    );

  /** Ends a task's failure tally, so a retry starts over. */
  const clearFailure = (task: string) =>
    Effect.gen(function* () {
      if ((yield* tallyOf(task)) !== undefined) yield* tracker.log(task, FAILURE_CLEARED_LINE);
    });

  /** The tally of each of these tasks that has one; a log that cannot be read says none. */
  const readFailures = (tasks: ReadonlyArray<string>) =>
    Effect.forEach(
      tasks,
      (task) =>
        tallyOf(task).pipe(
          Effect.map((tally) => [task, tally] as const),
          Effect.orElseSucceed(() => [task, undefined] as const),
        ),
      { concurrency: 8 },
    ).pipe(
      Effect.map(
        (read) =>
          new Map(
            read.flatMap(([task, tally]): ReadonlyArray<readonly [string, DispatchFailure]> =>
              tally === undefined ? [] : [[task, tally]],
            ),
          ) as ReadonlyMap<string, DispatchFailure>,
      ),
    );

  return { recordFailure, clearFailure, readFailures };
});

type Repos = Effect.Success<ReturnType<typeof checkoutRepos>>;
