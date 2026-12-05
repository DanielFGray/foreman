import { Effect, FileSystem, Path, Queue, Stream, SubscriptionRef } from "effect";
import { admit, type Permit, type Policy } from "../policy.ts";
import { policyPath, readPolicy, updatePolicy } from "../policy-file.ts";
import { pipelinesPath } from "../pipeline-file.ts";
import { DispatcherState } from "./state.ts";

/**
 * The policy file and the commands that act on it.
 *
 * A write that fails is logged and dropped: the file is the operator's, and
 * the worst a lost write costs is one grant admitting a task it already
 * admitted, or expiring a pass late.
 *
 * The watcher publishes the policy's current contents outside the tick,
 * because a tick can take seconds and the operator's click should show in the
 * reading before it ends.
 */
export const makePolicyModule = Effect.gen(function* () {
  const state = yield* DispatcherState;
  const platform = state.platform;

  const nudge = Queue.offer(state.wake, undefined).pipe(Effect.asVoid);

  /** Runs an operator's command, then lets the loop see what it changed. */
  const commanded = <A, E, R>(command: Effect.Effect<A, E, R>) =>
    command.pipe(Effect.tap(() => nudge));

  /** Rewrites the policy file, logging and dropping a failed write. */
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
    const before = yield* SubscriptionRef.get(state.fleet);
    if (text(before.policy, before.policyError) === text(policy, error)) return false;
    yield* SubscriptionRef.update(state.fleet, (current) => ({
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
   * watched, not the files, because writes use atomic rename.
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

  return { nudge, commanded, writePolicy, publishPolicy, watchPolicy, admitted };
});
