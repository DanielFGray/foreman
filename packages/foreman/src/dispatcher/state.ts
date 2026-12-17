import {
  Context,
  Effect,
  type Exit,
  FiberMap,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  SubscriptionRef,
} from "effect";
import type { HeavyError, RepositoryError } from "../errors.ts";
import type { Landing } from "../repository.ts";
import { checkoutRepos } from "../github-tracker.ts";
import { Fleet } from "../fleet.ts";
import { Paths } from "../paths.ts";
import { readPolicy } from "../policy-file.ts";
import { type DispatchFailure, nextFailure } from "./fleet-state.ts";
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
  readonly exit: Exit.Exit<Landing, RepositoryError | HeavyError>;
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
  /** How a dispatch attempt failed, remembered across ticks. */
  readonly dispatchFailures: Ref.Ref<ReadonlyMap<string, DispatchFailure>>;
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
  const dispatchFailures = yield* Ref.make<ReadonlyMap<string, DispatchFailure>>(new Map());
  const landingHolds = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const targetRed = yield* Ref.make<ReadonlyMap<string, RedTarget>>(new Map());
  const idleSince = yield* Ref.make<Date | undefined>(undefined);
  const forgeStalled = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const proofs: Proofs = {
    fibers: yield* FiberMap.make<string>(),
    results: yield* Ref.make<ReadonlyMap<string, Proved>>(new Map()),
  };
  const everProbed = yield* Ref.make(false);
  const wake = yield* Queue.sliding<void>(1);
  const signedOut = yield* Ref.make(Option.none<string>());
  return {
    fleet: fleetState,
    dispatchFailures,
    landingHolds,
    targetRed,
    idleSince,
    forgeStalled,
    proofs,
    everProbed,
    wake,
    signedOut,
    repoOf,
    repoAt,
    platform,
  } satisfies DispatcherStateShape;
});

/**
 * The dispatch-failure tally and the two writes that move it.
 *
 * A dispatch failure is observed by trying, and the trying is what must stop:
 * the worktree that made `open` fail will still exist next tick, so a retry
 * learns nothing. Two identical failures move the task to a decision instead
 * of a third attempt.
 */
export const makeFailures = Effect.gen(function* () {
  const state = yield* DispatcherState;

  /**
   * Records a failure against its task, and says so once per failure rather
   * than once per tick. A different failure resets the tally.
   */
  const recordFailure = (task: string, error: unknown) =>
    Ref.modify(state.dispatchFailures, (current) => {
      const detail = String(error);
      const { failures: next, count, report } = nextFailure(current, task, detail);
      const log =
        report === "first"
          ? Effect.logWarning(`dispatching ${task} failed: ${detail}`)
          : report === "repeat"
            ? Effect.logWarning(
                `dispatching ${task} failed ${count} times: ${dispatchFailureDetail(detail)}`,
              )
            : Effect.void;
      return [log, next] as const;
    }).pipe(Effect.flatten);

  /** Forgets a task's dispatch failures, so a retry starts the tally over. */
  const clearFailure = (task: string) =>
    Ref.update(state.dispatchFailures, (current) => {
      if (!current.has(task)) return current;
      const next = new Map(current);
      next.delete(task);
      return next;
    });

  return { recordFailure, clearFailure };
});

/** A one-shot command has no access to the running dispatcher's tally. */
export const dispatchFailureDetail = (detail: string) =>
  `${detail} — dispatch stopped. After fixing the cause, restart the dispatcher to clear all dispatch failures (systemd: systemctl --user restart foreman.service).`;

type Repos = Effect.Success<ReturnType<typeof checkoutRepos>>;
