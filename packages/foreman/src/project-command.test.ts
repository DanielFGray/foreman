import { afterAll, beforeEach, describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, type FileSystem, Layer, Option, type Path, SubscriptionRef } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher } from "./dispatcher/index.ts";
import { NoTracker, WorkUnderWay } from "./errors.ts";
import { projectAdd, projectList, projectRemove } from "./project-command.ts";
import { Fleet } from "./fleet.ts";
import { callerFleet } from "./fleet-fixture.ts";
import { Repository } from "./repository.ts";
import { git } from "./git-fixture.ts";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "foreman-project-")));
const policyFile = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = policyFile;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => writeFileSync(policyFile, "{}"));

/**
 * A new git checkout named `name`, with an `origin` when `remote` is given.
 * Each sits in a folder of its own, so two tests may use one name.
 */
const checkout = (name: string, remote?: string) =>
  Effect.gen(function* () {
    const directory = join(mkdtempSync(join(folder, "checkout-")), name);
    mkdirSync(directory);
    yield* git(directory, "init", "-q");
    if (remote !== undefined) yield* git(directory, "remote", "add", "origin", remote);
    return directory;
  }).pipe(Effect.provide(BunServices.layer));

const run = <A, E>(
  effect: Effect.Effect<A, E, Repository | FileSystem.FileSystem | Path.Path | Fleet>,
) =>
  effect.pipe(
    Effect.provide(Layer.mergeAll(Repository.Default, BunServices.layer, callerFleet("operator"))),
  );

const add = (path: string, over: { name?: string; tracker?: "tasks" | "github" | "linear" } = {}) =>
  projectAdd({
    path,
    name: Option.fromNullishOr(over.name),
    tracker: Option.fromNullishOr(over.tracker),
  });

const policyOnDisk = () => JSON.parse(readFileSync(policyFile, "utf8"));

describe("foreman project add", () => {
  it.live("registers a checkout under its folder name, taking github from its remote", () =>
    Effect.gen(function* () {
      const path = yield* checkout("app", "git@github.com:owner/app.git");

      const registered = yield* run(add(path));

      expect(registered).toEqual({
        name: "app",
        checkout: path,
        tracker: "github",
        removing: false,
      });
      expect(policyOnDisk().projects.app).toEqual({ checkout: path, tracker: "github" });
    }),
  );

  it.live("refuses, naming the choices, when there is no remote and no --tracker", () =>
    Effect.gen(function* () {
      const path = yield* checkout("local");

      expect((yield* Effect.flip(run(add(path)))).message).toMatch("--tracker tasks|github|linear");
      expect(policyOnDisk().projects).toBeUndefined();
    }),
  );

  it.live("--tracker sets the tracker without a remote", () =>
    Effect.gen(function* () {
      const path = yield* checkout("local");

      expect((yield* run(add(path, { tracker: "tasks" }))).tracker).toBe("tasks");
    }),
  );

  it.live("a linear project needs its team first", () =>
    Effect.gen(function* () {
      const path = yield* checkout("lin");

      expect((yield* Effect.flip(run(add(path, { tracker: "linear" })))).message).toMatch(
        "team and project",
      );
    }),
  );

  it.live("refuses a folder that is not a git checkout", () =>
    Effect.gen(function* () {
      const path = join(folder, "plain");
      mkdirSync(path);

      expect((yield* Effect.flip(run(add(path, { tracker: "tasks" })))).message).toMatch(
        "not a git checkout",
      );
    }),
  );

  it.live("refuses a name already registered at another checkout", () =>
    Effect.gen(function* () {
      const first = yield* checkout("one", "git@github.com:o/one.git");
      const second = yield* checkout("two", "git@github.com:o/two.git");
      yield* run(add(first, { name: "shared" }));

      expect((yield* Effect.flip(run(add(second, { name: "shared" })))).message).toMatch(
        "already registered at",
      );
    }),
  );

  it.live("refuses a checkout already registered as another name", () =>
    Effect.gen(function* () {
      const path = yield* checkout("one", "git@github.com:o/one.git");
      yield* run(add(path));

      expect((yield* Effect.flip(run(add(path, { name: "other" })))).message).toMatch(
        "already registered as one",
      );
    }),
  );

  it.live("registering a removed project again keeps the tracker it kept", () =>
    Effect.gen(function* () {
      const path = yield* checkout("keep");
      writeFileSync(policyFile, JSON.stringify({ projects: { keep: { tracker: "github" } } }));

      expect((yield* run(add(path))).tracker).toBe("github");
    }),
  );
});

describe("foreman project list", () => {
  it.live("lists the registered projects by name, and only those", () =>
    Effect.gen(function* () {
      writeFileSync(
        policyFile,
        JSON.stringify({
          projects: {
            zeta: { checkout: "/work/zeta", tracker: "tasks" },
            alpha: { checkout: "/work/alpha", tracker: "github", removing: true },
            settings: { tracker: "github" },
          },
        }),
      );

      expect(yield* run(projectList)).toEqual([
        { name: "alpha", checkout: "/work/alpha", tracker: "github", removing: true },
        { name: "zeta", checkout: "/work/zeta", tracker: "tasks", removing: false },
      ]);
    }),
  );
});

describe("typed refusals", () => {
  it.live("add without a tracker fails NoTracker, carrying the project name", () =>
    Effect.gen(function* () {
      const path = yield* checkout("bare");
      const error = yield* Effect.flip(run(add(path)));
      expect(error).toBeInstanceOf(NoTracker);
      expect(error).toMatchObject({ project: "bare" });
      expect(error.message).toContain("--tracker tasks|github|linear");
    }),
  );

  it.live("remove with a worker in the checkout fails WorkUnderWay with what is there", () =>
    Effect.gen(function* () {
      const stub = Layer.effect(
        Dispatcher,
        Effect.gen(function* () {
          const state = yield* SubscriptionRef.make({
            policy: { projects: { app: { checkout: "/work/app" } } },
            working: [],
            review: [],
            decisions: [],
            workers: [{ repository: "/work/app", directory: "/work/app" }],
          });
          return { read: Effect.void, state } as never;
        }),
      );
      const error = yield* projectRemove({ name: "app", mode: "refuse" }).pipe(
        Effect.provide(Layer.mergeAll(stub, BunServices.layer, callerFleet("operator"))),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(WorkUnderWay);
      expect(error).toMatchObject({ project: "app", tasks: [], directories: ["/work/app"] });
      expect(error.message).toContain("--drain");
    }),
  );
});
