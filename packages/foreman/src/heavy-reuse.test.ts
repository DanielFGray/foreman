import { expect, layer } from "@effect/vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { join } from "node:path";
import { Effect, FileSystem, Layer } from "effect";
import { recentHeavyRuns, recordHeavyRun } from "./heavy-records.ts";
import { heavyRow } from "./heavy.ts";
import { reuseGreen } from "./heavy-reuse.ts";
import { Repository } from "./repository.ts";
import { ScratchStore } from "./scratch-store.ts";
import { git } from "./git-fixture.ts";

/** A repository with one empty commit and an uncommitted a.txt, removed when the test ends. */
const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const repo = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-reuse-" });
  yield* git(repo, "init", "-q");
  yield* git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  yield* fs.writeFileString(join(repo, "a.txt"), "one");
  return repo;
});

/**
 * Built per test: each test reads back only the heavy runs it recorded, so
 * each has a store of its own.
 */
const services = Layer.mergeAll(Repository.Default, ScratchStore.connected, BunServices.layer);

const argv = ["scripts/verify"];

const treeOf = (directory: string) => Repository.use((repository) => repository.treeOf(directory));

/** What `foreman heavy` records after it ran `argv` in `directory` and it exited `exitCode`. */
const ran = (repo: string, exitCode: number, directory = repo) =>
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

const reuse = (repo: string, command = argv, directory = repo) =>
  reuseGreen({ argv: command, cwd: directory, label: null });

layer(services, { buildPerTest: true, excludeTestServices: true })(
  "reusing a green heavy run",
  (it) => {
    it.effect("a green run is reused, and the reuse is recorded but is no run", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 0);
        expect(yield* reuse(repo)).toBeDefined();
        const runs = yield* recentHeavyRuns();
        expect(runs).toHaveLength(1);
      }),
    );

    it.effect("a spelling with ./ is the same command", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 0);
        expect(yield* reuse(repo, ["./scripts/verify"])).toBeDefined();
      }),
    );

    it.effect("a red run is not reused", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 1);
        expect(yield* reuse(repo)).toBeUndefined();
      }),
    );

    it.effect("a red run after a green one on the tree is not reused", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 0);
        yield* ran(repo, 1);
        expect(yield* reuse(repo)).toBeUndefined();
      }),
    );

    it.effect("an edit, tracked or not, changes the tree", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 0);
        writeFileSync(join(repo, "b.txt"), "untracked");
        expect(yield* reuse(repo)).toBeUndefined();
      }),
    );

    it.effect("another command on the same tree is not reused", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* ran(repo, 0);
        expect(yield* reuse(repo, ["bun", "test"])).toBeUndefined();
      }),
    );

    it.effect("two directories of one tree do not share a green run", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        mkdirSync(join(repo, "packages/a"), { recursive: true });
        mkdirSync(join(repo, "packages/b"), { recursive: true });
        yield* ran(repo, 0, join(repo, "packages/a"));
        expect(yield* reuse(repo, argv, join(repo, "packages/a"))).toBeDefined();
        expect(yield* reuse(repo, argv, join(repo, "packages/b"))).toBeUndefined();
        expect(yield* reuse(repo, argv, repo)).toBeUndefined();
      }),
    );

    it.effect("a row without a prefix never matches", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        yield* Effect.gen(function* () {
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
        });
        expect(yield* reuse(repo)).toBeUndefined();
      }),
    );

    it.effect("reading the tree leaves the checkout's index alone", () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepository;
        const before = yield* git(repo, "status", "--porcelain");
        expect(yield* treeOf(repo)).toMatch(/^[0-9a-f]{40,}$/);
        expect(yield* git(repo, "status", "--porcelain")).toBe(before);
      }),
    );
  },
);
