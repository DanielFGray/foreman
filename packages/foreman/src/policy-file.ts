/**
 * The policy file: read and rewrite what the operator intends the fleet to do.
 *
 * Schemas and pure rules live in `policy.ts`. This module is the one place that
 * touches the file, through `paths` and `shared-file`, so a browser bundle of
 * the pure rules never pulls Bun's file system.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import { PolicyError } from "./errors.ts";
import { Fleet, type CallerRole } from "./fleet.ts";
import { policyPath } from "./paths.ts";
import { DEFAULT_POLICY, Policy, type Policy as PolicyType } from "./policy.ts";
import { rewrite } from "./shared-file.ts";

export { policyPath };

/**
 * The policy as the file states it.
 *
 * A missing file is the default, which takes no step. A file that does not
 * decode is paused, with the reason, because a policy foreman cannot read is
 * not permission for anything, and the operator has to see why the fleet
 * stopped.
 */
export const readPolicy = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(text)) return { policy: DEFAULT_POLICY, error: undefined, text: undefined };
    return yield* S.decodeEffect(S.fromJsonString(Policy), { onExcessProperty: "error" })(
      text.value,
    ).pipe(
      Effect.map((policy) => ({ policy, error: undefined, text: text.value })),
      Effect.catch((error) =>
        Effect.succeed({
          policy: { ...DEFAULT_POLICY, mode: "paused" as const },
          error: `${path} does not decode, so the fleet is paused: ${error.message}`,
          text: text.value,
        }),
      ),
    );
  });

/**
 * Rewrites the policy through `change`, the one way anything writes it.
 *
 * Losing the race `rewrite` describes loses one write: a dropped scope the
 * dispatcher drops again next tick, or an operator's change that the next
 * reading shows did not happen.
 *
 * Every write to the file goes through one of the two writers below, and each
 * names the roles it admits, so the check cannot be skipped. Which party may
 * write what is the table in `docs/design/policy-scopes.md`, "Writes".
 *
 * A worker's checkout runs code that may encode the policy in a schema the live
 * file does not yet use, and any write, even a no-op change, would migrate the
 * live file with it. The checkup runs from the checkout the fleet itself runs
 * from, so it does not carry that risk, and only the queue is granted to it.
 */
export const updatePolicy = (path: string, change: (policy: PolicyType) => PolicyType) =>
  guardedWrite(path, change, ["operator"]);

/** A write to the work queue: the operator's, or the checkup's. */
export const updateQueue = (path: string, change: (policy: PolicyType) => PolicyType) =>
  guardedWrite(path, change, ["operator", "checkup"]);

const guardedWrite = (
  path: string,
  change: (policy: PolicyType) => PolicyType,
  admitted: ReadonlyArray<CallerRole>,
) =>
  Effect.gen(function* () {
    const fleet = yield* Fleet;
    const role = yield* fleet.callerRole.pipe(
      Effect.mapError((error) => new PolicyError({ detail: error.detail })),
    );
    if (!admitted.includes(role)) {
      return yield* new PolicyError({
        detail:
          role === "worker"
            ? `a fleet worker never writes ${path}: the policy is the operator's. Point FOREMAN_POLICY at a scratch file for a test, or ask the operator.`
            : `the checkup writes only the work queue: ${path} is the operator's for this write`,
      });
    }
    return yield* rewritePolicy(path, change);
  });

const rewritePolicy = (path: string, change: (policy: PolicyType) => PolicyType) =>
  rewrite(
    path,
    Policy,
    (path) =>
      readPolicy(path).pipe(
        Effect.map(({ policy, error, text }) => ({ value: policy, error, text })),
      ),
    change,
  ).pipe(
    Effect.catchTag("RewriteError", (error) =>
      Effect.fail(new PolicyError({ detail: error.detail })),
    ),
  );
