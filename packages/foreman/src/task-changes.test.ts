import { describe, expect, layer, test } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { git } from "./git-fixture.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { Repository } from "./repository.ts";
import type { Item } from "./records.ts";
import { authorRun } from "./task-fixture.ts";
import { changesOfTask, filesOf, summaryOfFiles } from "./task-changes.ts";

const write = (cwd: string, file: string, text: string) =>
  Effect.sync(() => {
    mkdirSync(join(cwd, file, ".."), { recursive: true });
    writeFileSync(join(cwd, file), text);
  });

/** A scratch checkout on `main` holding one committed file, removed when the test ends. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-changes-" });
  const checkout = join(root, "checkout");
  yield* fs.makeDirectory(checkout);
  yield* git(checkout, "init", "-q", "-b", "main");
  yield* git(checkout, "config", "user.email", "foreman@test");
  yield* git(checkout, "config", "user.name", "foreman");
  yield* write(checkout, "base.txt", "one\ntwo\n");
  yield* git(checkout, "add", ".");
  yield* git(checkout, "commit", "-qm", "initial");
  return { root, checkout };
});

const task = (id: string, over: Partial<Item> = {}): Item => ({
  id,
  title: "t",
  status: "in_progress",
  project: "p",
  type: "task",
  priority: 2,
  labels: [],
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(),
  closedAt: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
  ...over,
});

const read = (item: Item, checkout: string, pipeline = EXAMPLE_PIPELINES.worktree) =>
  changesOfTask(item, checkout, pipeline).pipe(Effect.provide(Repository.Default));

/** Commits `a.txt` (two lines) in `dir`, then edits it and adds a new file without committing. */
const work = (dir: string) =>
  Effect.gen(function* () {
    yield* write(dir, "a.txt", "x\ny\n");
    yield* git(dir, "add", ".");
    yield* git(dir, "commit", "-qm", "work");
    yield* write(dir, "base.txt", "one\ntwo\nthree\n");
    yield* write(dir, "new/fresh.txt", "a\nb\nc\n");
  });

layer(BunServices.layer, { excludeTestServices: true })("a task's changes", (it) => {
  it.effect("a worktree task: committed work, an uncommitted edit and an untracked file", () =>
    Effect.gen(function* () {
      const { root, checkout } = yield* scratch;
      yield* git(checkout, "branch", "--track", "foreman/ts-w", "main");
      const worktree = join(root, "wt");
      yield* git(checkout, "worktree", "add", worktree, "foreman/ts-w");
      yield* work(worktree);
      const indexBefore = statSync(join(root, "checkout/.git/worktrees/wt/index")).mtimeMs;

      const changes = yield* read(task("ts-w"), checkout);

      expect(changes.workspace).toBe("worktree");
      expect(changes.directory).toBe(worktree);
      expect(changes.files).toEqual([
        { path: "a.txt", added: 2, removed: 0, state: "committed" },
        { path: "base.txt", added: 1, removed: 0, state: "uncommitted" },
        { path: "new/fresh.txt", added: 3, removed: 0, state: "uncommitted" },
      ]);
      expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
      // A read leaves the index as it was.
      expect(statSync(join(root, "checkout/.git/worktrees/wt/index")).mtimeMs).toBe(indexBefore);
    }),
  );

  it.effect("a branch-only task: the checkout has the branch out", () =>
    Effect.gen(function* () {
      const { checkout } = yield* scratch;
      yield* git(checkout, "checkout", "-q", "-b", "foreman/ts-b");
      yield* git(checkout, "branch", "--set-upstream-to=main");
      yield* work(checkout);

      const changes = yield* read(task("ts-b"), checkout, EXAMPLE_PIPELINES.checkout);

      expect(changes.workspace).toBe("branch");
      expect(changes.directory).toBe(checkout);
      expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
    }),
  );

  it.effect("a branch that no checkout has out shows its committed work only", () =>
    Effect.gen(function* () {
      const { root, checkout } = yield* scratch;
      yield* git(checkout, "branch", "--track", "foreman/ts-o", "main");
      const worktree = join(root, "wt");
      yield* git(checkout, "worktree", "add", worktree, "foreman/ts-o");
      yield* work(worktree);
      yield* git(worktree, "add", ".");
      yield* git(worktree, "commit", "-qm", "all");
      yield* git(checkout, "worktree", "remove", "--force", worktree);

      const changes = yield* read(task("ts-o"), checkout);

      expect(changes.directory).toBeNull();
      expect(changes.files.map((file) => [file.path, file.state])).toEqual([
        ["a.txt", "committed"],
        ["base.txt", "committed"],
        ["new/fresh.txt", "committed"],
      ]);
    }),
  );

  it.effect("a direct task reads the checkout from its first author run's base", () =>
    Effect.gen(function* () {
      const { checkout } = yield* scratch;
      const base = yield* git(checkout, "rev-parse", "HEAD");
      yield* work(checkout);
      const direct = task("ts-d", { runs: [authorRun("rung", { base })] });

      const changes = yield* read(direct, checkout, EXAMPLE_PIPELINES.direct);

      expect(changes.workspace).toBe("direct");
      expect(changes.base).toBe(base);
      expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
    }),
  );

  it.effect("a task with no branch and no direct base has nothing to show", () =>
    Effect.gen(function* () {
      const { checkout } = yield* scratch;
      const changes = yield* read(task("ts-none"), checkout);
      expect(changes.workspace).toBeNull();
      expect(changes.summary).toEqual({ files: 0, added: 0, removed: 0, uncommitted: 0 });
    }),
  );

  it.effect("a file's diff comes from the base, and a new file against nothing", () =>
    Effect.gen(function* () {
      const { checkout } = yield* scratch;
      const base = yield* git(checkout, "rev-parse", "HEAD");
      yield* work(checkout);
      const diff = (file: string, untracked: boolean) =>
        Repository.use((repository) =>
          repository.fileDiff(checkout, base, file, undefined, untracked),
        ).pipe(Effect.provide(Repository.Default));

      expect(yield* diff("base.txt", false)).toContain("+three");
      expect(yield* diff("new/fresh.txt", true)).toContain("+c");
    }),
  );
});

describe("filesOf", () => {
  test("a binary file counts as a file and adds no lines", () => {
    const files = filesOf({
      numstat: "-\t-\timg.png\0",
      uncommitted: [],
      untracked: [{ path: "blob.bin", added: null }],
    });
    expect(summaryOfFiles(files)).toEqual({ files: 2, added: 0, removed: 0, uncommitted: 1 });
  });
});
