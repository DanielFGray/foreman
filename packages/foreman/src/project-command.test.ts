import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, type FileSystem, Layer, Option, type Path } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectAdd, projectList } from "./project-command.ts";
import { Repository } from "./repository.ts";

const folder = realpathSync(mkdtempSync(join(tmpdir(), "foreman-project-")));
const policyFile = join(folder, "policy.json");
process.env["FOREMAN_POLICY"] = policyFile;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
beforeEach(() => writeFileSync(policyFile, "{}"));

const git = (directory: string, ...args: string[]) =>
  Bun.spawnSync(["git", "-C", directory, ...args]);

/** A git checkout, with an `origin` when `remote` is given. */
const checkout = (name: string, remote?: string) => {
  const directory = join(folder, name);
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "-q");
  if (remote !== undefined) git(directory, "remote", "add", "origin", remote);
  return directory;
};

const run = <A, E>(effect: Effect.Effect<A, E, Repository | FileSystem.FileSystem | Path.Path>) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Layer.mergeAll(Repository.Default, BunServices.layer))),
  );

const add = (path: string, over: { name?: string; tracker?: "tasks" | "github" | "linear" } = {}) =>
  projectAdd({
    path,
    name: Option.fromNullishOr(over.name),
    tracker: Option.fromNullishOr(over.tracker),
  });

const policyOnDisk = () => JSON.parse(readFileSync(policyFile, "utf8"));

describe("foreman project add", () => {
  test("registers a checkout under its folder name, taking github from its remote", async () => {
    const path = checkout("app", "git@github.com:owner/app.git");

    const registered = await run(add(path));

    expect(registered).toEqual({ name: "app", checkout: path, tracker: "github", removing: false });
    expect(policyOnDisk().projects.app).toEqual({ checkout: path, tracker: "github" });
  });

  test("refuses, naming the choices, when there is no remote and no --tracker", async () => {
    const path = checkout("local");

    await expect(run(add(path))).rejects.toThrow("--tracker tasks|github|linear");
    expect(policyOnDisk().projects).toBeUndefined();
  });

  test("--tracker sets the tracker without a remote", async () => {
    const path = checkout("local");

    expect((await run(add(path, { tracker: "tasks" }))).tracker).toBe("tasks");
  });

  test("a linear project needs its team first", async () => {
    const path = checkout("lin");

    await expect(run(add(path, { tracker: "linear" }))).rejects.toThrow("team and project");
  });

  test("refuses a folder that is not a git checkout", async () => {
    const path = join(folder, "plain");
    mkdirSync(path);

    await expect(run(add(path, { tracker: "tasks" }))).rejects.toThrow("not a git checkout");
  });

  test("refuses a name already registered at another checkout", async () => {
    const first = checkout("one", "git@github.com:o/one.git");
    const second = checkout("two", "git@github.com:o/two.git");
    await run(add(first, { name: "shared" }));

    await expect(run(add(second, { name: "shared" }))).rejects.toThrow("already registered at");
  });

  test("refuses a checkout already registered as another name", async () => {
    const path = checkout("one", "git@github.com:o/one.git");
    await run(add(path));

    await expect(run(add(path, { name: "other" }))).rejects.toThrow("already registered as one");
  });

  test("registering a removed project again keeps the tracker it kept", async () => {
    const path = checkout("keep");
    writeFileSync(policyFile, JSON.stringify({ projects: { keep: { tracker: "github" } } }));

    expect((await run(add(path))).tracker).toBe("github");
  });
});

describe("foreman project list", () => {
  test("lists the registered projects by name, and only those", async () => {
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

    expect(await run(projectList)).toEqual([
      { name: "alpha", checkout: "/work/alpha", tracker: "github", removing: true },
      { name: "zeta", checkout: "/work/zeta", tracker: "tasks", removing: false },
    ]);
  });
});
