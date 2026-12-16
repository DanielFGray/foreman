import { afterEach, beforeEach, describe, expect, test } from "@effect/vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql";
import { recentHeavyRuns, recordHeavyRun } from "./heavy-records.ts";
import { heavyRow } from "./heavy.ts";
import { reuseGreen } from "./heavy-reuse.ts";
import { Repository } from "./repository.ts";
import { scratchStore } from "./scratch-store.ts";

// A scratch repository and a scratch store: nothing of the operator's is touched.
let repo: string;
let scratch: ReturnType<typeof scratchStore>;

const sh = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args]);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "foreman-reuse-"));
  sh("init", "-q");
  sh(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  writeFileSync(join(repo, "a.txt"), "one");
  scratch = scratchStore();
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  scratch.cleanup();
});

const argv = ["scripts/verify"];

const inRepo = <A, E>(effect: Effect.Effect<A, E, Repository | SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.mergeAll(Repository.Default, scratch.layer))));

const treeOf = (directory: string) =>
  inRepo(Repository.use((repository) => repository.treeOf(directory)));

/** What `foreman heavy` records after it ran `argv` in `directory` and it exited `exitCode`. */
const ran = (exitCode: number, directory = repo) =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const facts = yield* repository.heavyFacts(directory);
    yield* recordHeavyRun(
      heavyRow({
        startedAt: new Date(),
        endedAt: new Date(),
        waitedMs: 0,
        exitCode,
        peakBytes: null,
        cwd: directory,
        project: facts.project,
        task: null,
        argv,
        label: null,
        tree: (yield* repository.treeOf(directory)) ?? null,
        prefix: facts.prefix,
      }),
    );
  });

const reuse = (command = argv, directory = repo) =>
  inRepo(reuseGreen({ argv: command, cwd: directory, label: null }));

describe("reusing a green heavy run", () => {
  test("a green run is reused, and the reuse is recorded but is no run", async () => {
    await inRepo(ran(0));
    expect(await reuse()).toBeDefined();
    const runs = await Effect.runPromise(recentHeavyRuns().pipe(Effect.provide(scratch.layer)));
    expect(runs).toHaveLength(1);
  });

  test("a spelling with ./ is the same command", async () => {
    await inRepo(ran(0));
    expect(await reuse(["./scripts/verify"])).toBeDefined();
  });

  test("a red run is not reused", async () => {
    await inRepo(ran(1));
    expect(await reuse()).toBeUndefined();
  });

  test("a red run after a green one on the tree is not reused", async () => {
    await inRepo(ran(0));
    await inRepo(ran(1));
    expect(await reuse()).toBeUndefined();
  });

  test("an edit, tracked or not, changes the tree", async () => {
    await inRepo(ran(0));
    writeFileSync(join(repo, "b.txt"), "untracked");
    expect(await reuse()).toBeUndefined();
  });

  test("another command on the same tree is not reused", async () => {
    await inRepo(ran(0));
    expect(await reuse(["bun", "test"])).toBeUndefined();
  });

  test("two directories of one tree do not share a green run", async () => {
    mkdirSync(join(repo, "packages/a"), { recursive: true });
    mkdirSync(join(repo, "packages/b"), { recursive: true });
    await inRepo(ran(0, join(repo, "packages/a")));
    expect(await reuse(argv, join(repo, "packages/a"))).toBeDefined();
    expect(await reuse(argv, join(repo, "packages/b"))).toBeUndefined();
    expect(await reuse(argv, repo)).toBeUndefined();
  });

  test("a row without a prefix never matches", async () => {
    await inRepo(
      Effect.gen(function* () {
        const repository = yield* Repository;
        const facts = yield* repository.heavyFacts(repo);
        yield* recordHeavyRun(
          heavyRow({
            startedAt: new Date(),
            endedAt: new Date(),
            waitedMs: 0,
            exitCode: 0,
            peakBytes: null,
            cwd: repo,
            project: facts.project,
            task: null,
            argv,
            label: null,
            tree: (yield* repository.treeOf(repo)) ?? null,
            prefix: null,
          }),
        );
      }),
    );
    expect(await reuse()).toBeUndefined();
  });

  test("reading the tree leaves the checkout's index alone", async () => {
    const before = sh("status", "--porcelain").stdout.toString();
    expect(await treeOf(repo)).toMatch(/^[0-9a-f]{40,}$/);
    expect(sh("status", "--porcelain").stdout.toString()).toBe(before);
  });
});
