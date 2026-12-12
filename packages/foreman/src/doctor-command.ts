import { Command, Flag } from "effect/cli";
import { Logins } from "./logins.ts";
import { BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Layer } from "effect";
import { store } from "tasks";
import { Settings, settingsLayer } from "./config.ts";
import { Fleet } from "./fleet.ts";
import { HcFleet } from "./hc.ts";
import { Paths } from "./paths.ts";
import { modeOf } from "./policy.ts";
import { readPolicy } from "./policy-file.ts";
import { readPipelines } from "./pipeline-file.ts";
import { projectSet } from "./projects.ts";
import { Registry, readLadder, readReviewers } from "./registry.ts";
import { Repository } from "./repository.ts";
import {
  type DoctorReading,
  doctorChecks,
  doctorLines,
  doctorPasses,
  isUnread,
  type Unread,
} from "./doctor.ts";

/**
 * `foreman doctor`: one line per precondition for the first dispatch, ok or the
 * problem and the command that fixes it. Reads only; the exit status is
 * non-zero when any check fails.
 */

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

/** A read that failed becomes a reading saying why, so one failure fails one check. */
const attempt = <A, E extends { readonly message: string }, R>(read: Effect.Effect<A, E, R>) =>
  read.pipe(
    Effect.catch((error) => Effect.succeed<Unread>({ unread: error.message })),
    Effect.catchDefect((defect) => Effect.succeed<Unread>({ unread: String(defect) })),
  );

/** Everything the checks need, read once. */
const gather = Effect.gen(function* () {
  const paths = yield* Paths;
  const fs = yield* FileSystem.FileSystem;

  const present = yield* Effect.promise(() => Bun.file(paths.configFile).exists());
  const settings = yield* Settings.pipe(Effect.provide(settingsLayer), Effect.result);
  const config = {
    file: paths.configFile,
    present,
    ...(settings._tag === "Failure" ? { error: settings.failure.message } : {}),
  };

  const hc = yield* attempt((yield* Fleet).terminals.pipe(Effect.as(true as const)));
  const rungs = yield* attempt(readLadder);
  const reviewers = yield* attempt(readReviewers.pipe(Effect.map((list) => list.length)));

  const pipelines = yield* readPipelines(paths.pipelines);
  const policy = yield* readPolicy(paths.policy);
  const projects =
    policy.error !== undefined
      ? { unread: `the policy file: ${policy.error}` }
      : pipelines.error !== undefined
        ? { unread: `the pipelines file: ${pipelines.error}` }
        : yield* Effect.forEach(projectSet(policy.policy), ({ name, directory }) =>
            fs.exists(directory).pipe(
              Effect.orElseSucceed(() => false),
              Effect.map((present) => ({
                name,
                directory,
                present,
                drawn: pipelines.value.pipelines[name] !== undefined,
              })),
            ),
          );
  const reading: DoctorReading = {
    config,
    hc,
    rungs,
    reviewers,
    projects,
    policy: { mode: modeOf(policy.policy), error: policy.error },
  };
  return reading;
});

/** The checks now: the one gather `foreman doctor` prints and the UI contract's `Doctor` pushes. */
export const doctorNow = gather.pipe(Effect.map(doctorChecks));

export const doctorCommand = Command.make("doctor", { json }, ({ json }) =>
  Effect.gen(function* () {
    const checks = yield* doctorNow;
    if (json) yield* Console.log(JSON.stringify(checks, null, 2));
    else for (const line of doctorLines(checks)) yield* Console.log(line);
    if (!doctorPasses(checks)) process.exitCode = 1;
  }),
).pipe(
  Command.withDescription(
    "Check what stops the first dispatch, and print the command that fixes each problem; exits non-zero on any failure",
  ),
  Command.provide(
    Layer.mergeAll(HcFleet, Repository.Default, Registry.layerSql).pipe(
      Layer.provideMerge(Paths.layer),
      Layer.provideMerge(BunServices.layer),
      Layer.provide(store),
      Layer.provide(Logins.layer),
    ),
  ),
);
