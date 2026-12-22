import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Context, Effect, FileSystem, Layer, Schema as S } from "effect";
import { git } from "./git-fixture.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { DEFAULT_POLICY, Policy, registerProject } from "./policy.ts";

/** What a scratch world gives the code that runs in it. */
export interface ScratchWorldShape {
  readonly project: string;
  /** The task store's file. */
  readonly tasksDb: string;
  readonly checkout: string;
  /** Rewrites the policy file from the default, with the project registered, as `change` leaves it. */
  readonly writePolicy: (change: (policy: Policy) => Policy) => void;
}

/**
 * A world of its own for code that runs foreman's real services: a task
 * store, operator files and one registered project with a git checkout, all
 * in a temporary folder. Making it points every path foreman reads
 * (`TASKS_DB`, `FOREMAN_POLICY`, `FOREMAN_STATE`, the XDG folders, `HOME`) at
 * the folder, so nothing of the operator's is read or written; closing its
 * scope restores the environment and removes the folder.
 *
 * Foreman reads those paths when a service is built or called, so build the
 * services after the world.
 *
 * The project draws the worktree example, so its tasks have a pipeline to
 * be placed in.
 */
export const scratchWorld = (project = "demo") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-world-" });
    const checkout = join(directory, "checkout");
    mkdirSync(checkout);
    yield* git(checkout, "init", "-q", "-b", "main");
    // An identity of its own: a tool may make a world outside the test world.
    yield* git(
      checkout,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "start",
    );

    const policyFile = join(directory, "policy.json");
    const tasksDb = join(directory, "tasks.db");
    const pipelinesFile = join(directory, "pipelines.json");
    const environment: Record<string, string> = {
      HOME: directory,
      TASKS_DB: tasksDb,
      FOREMAN_POLICY: policyFile,
      FOREMAN_PIPELINES: pipelinesFile,
      FOREMAN_DRAFTS: join(directory, "pipelines.draft.json"),
      FOREMAN_COMMANDS: join(directory, "commands.json"),
      FOREMAN_CONFIG: join(directory, "config.jsonc"),
      FOREMAN_STATE: join(directory, "state.json"),
      FOREMAN_FLOOR_LAYOUT: join(directory, "floor-layout.json"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_STATE_HOME: join(directory, "state"),
      XDG_DATA_HOME: join(directory, "data"),
      FOREMAN_WORKTREES: join(directory, "worktrees"),
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = Object.fromEntries(
          Object.keys(environment).map((name) => [name, process.env[name]]),
        );
        Object.assign(process.env, environment);
        return before;
      }),
      (before) =>
        Effect.sync(() => {
          for (const [name, value] of Object.entries(before)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
          }
        }),
    );

    const writePolicy = (change: (policy: Policy) => Policy) =>
      writeFileSync(
        policyFile,
        S.encodeSync(S.fromJsonString(Policy))(
          change(registerProject(DEFAULT_POLICY, project, checkout, undefined)),
        ),
      );
    writeFileSync(
      pipelinesFile,
      JSON.stringify({ pipelines: { [project]: EXAMPLE_PIPELINES.worktree } }),
    );
    writePolicy((policy) => policy);

    return { project, tasksDb, checkout, writePolicy };
  }).pipe(Effect.orDie, Effect.provide(BunServices.layer));

/** A scratch world for a suite: built with the suite layer, removed when the suite ends. */
export class ScratchWorld extends Context.Service<ScratchWorld, ScratchWorldShape>()(
  "foreman/ScratchWorld",
) {
  static readonly layer = (project = "demo") => Layer.effect(this, scratchWorld(project));

  /** A new scratch world, with the layer `make` builds over it. */
  static readonly with = <A, E, R>(
    project: string,
    make: (world: ScratchWorldShape) => Layer.Layer<A, E, R>,
  ) =>
    Layer.unwrap(Effect.map(ScratchWorld, make)).pipe(
      Layer.provideMerge(ScratchWorld.layer(project)),
    );
}
