import { Context, Effect, FileSystem, Option, Path, Queue, Ref, SubscriptionRef } from "effect";
import { checkoutRepos } from "../github-tracker.ts";
import { Fleet } from "../fleet.ts";
import { Paths } from "../paths.ts";
import { readPolicy } from "../policy-file.ts";
import { type DispatchFailure, nextFailure } from "./fleet-state.ts";
import { EMPTY_FLEET, type FleetState } from "./model.ts";

/**
 * The one piece of state the dispatcher keeps in its own process.
 *
 * The world records the work, so everything a tick decides is read back from
 * it. Three things are not in the world because foreman made them: how a
 * dispatch attempt failed, the wake queue that ends a poll early, and the
 * published reading itself. They are a service so each dispatcher module reaches them
 * through Context, the same way it reaches `Fleet` or `Records`.
 */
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
  /** Whether the accounts have been read at all yet. */
  readonly everProbed: Ref.Ref<boolean>;
  /** The queue that wakes the loop after a command. */
  readonly wake: Queue.Queue<void>;
  /** Why `gh` is not signed in, asked once when `run` starts. */
  readonly signedOut: Ref.Ref<Option.Option<string>>;
  /** The blind-seat warning last logged. */
  readonly lastBlind: Ref.Ref<string | undefined>;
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
  const everProbed = yield* Ref.make(false);
  const wake = yield* Queue.sliding<void>(1);
  const signedOut = yield* Ref.make(Option.none<string>());
  const lastBlind = yield* Ref.make<string | undefined>(undefined);
  return {
    fleet: fleetState,
    dispatchFailures,
    landingHolds,
    everProbed,
    wake,
    signedOut,
    lastBlind,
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
                `dispatching ${task} failed ${count} times: ${detail} — stopped retrying; retry once the cause is cleared`,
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

type Repos = Effect.Success<ReturnType<typeof checkoutRepos>>;
