import { afterAll, describe, expect, test } from "@effect/vitest";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { Repository } from "./repository.ts";
import type { Item } from "./records.ts";
import { authorRun } from "./task-fixture.ts";
import { changesOfTask, filesOf, summaryOfFiles } from "./task-changes.ts";

const roots: Array<string> = [];
afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

const git = async (cwd: string, ...args: Array<string>) => {
  const result = await Bun.$`git -C ${cwd} ${args}`.quiet().nothrow();
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const write = async (cwd: string, file: string, text: string) => {
  await mkdir(join(cwd, file, ".."), { recursive: true });
  await writeFile(join(cwd, file), text);
};

/** A scratch checkout on `main` holding one committed file. */
const scratch = async () => {
  const root = await mkdtemp(join(tmpdir(), "foreman-changes-"));
  roots.push(root);
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  await git(checkout, "init", "-q", "-b", "main");
  await git(checkout, "config", "user.email", "foreman@test");
  await git(checkout, "config", "user.name", "foreman");
  await write(checkout, "base.txt", "one\ntwo\n");
  await git(checkout, "add", ".");
  await git(checkout, "commit", "-qm", "initial");
  return { root, checkout };
};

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
  Effect.runPromise(
    changesOfTask(item, checkout, pipeline).pipe(Effect.provide(Repository.Default)),
  );

/** Commits `a.txt` (two lines) in `dir`, then edits it and adds a new file without committing. */
const work = async (dir: string) => {
  await write(dir, "a.txt", "x\ny\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "work");
  await write(dir, "base.txt", "one\ntwo\nthree\n");
  await write(dir, "new/fresh.txt", "a\nb\nc\n");
};

describe("a task's changes", () => {
  test("a worktree task: committed work, an uncommitted edit and an untracked file", async () => {
    const { root, checkout } = await scratch();
    await git(checkout, "branch", "--track", "foreman/ts-w", "main");
    const worktree = join(root, "wt");
    await git(checkout, "worktree", "add", worktree, "foreman/ts-w");
    await work(worktree);
    const indexBefore = (await stat(join(root, "checkout/.git/worktrees/wt/index"))).mtimeMs;

    const changes = await read(task("ts-w"), checkout);

    expect(changes.workspace).toBe("worktree");
    expect(changes.directory).toBe(worktree);
    expect(changes.files).toEqual([
      { path: "a.txt", added: 2, removed: 0, state: "committed" },
      { path: "base.txt", added: 1, removed: 0, state: "uncommitted" },
      { path: "new/fresh.txt", added: 3, removed: 0, state: "uncommitted" },
    ]);
    expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
    // A read leaves the index as it was.
    expect((await stat(join(root, "checkout/.git/worktrees/wt/index"))).mtimeMs).toBe(indexBefore);
  });

  test("a branch-only task: the checkout has the branch out", async () => {
    const { checkout } = await scratch();
    await git(checkout, "checkout", "-q", "-b", "foreman/ts-b");
    await git(checkout, "branch", "--set-upstream-to=main");
    await work(checkout);

    const changes = await read(task("ts-b"), checkout, EXAMPLE_PIPELINES.checkout);

    expect(changes.workspace).toBe("branch");
    expect(changes.directory).toBe(checkout);
    expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
  });

  test("a branch that no checkout has out shows its committed work only", async () => {
    const { root, checkout } = await scratch();
    await git(checkout, "branch", "--track", "foreman/ts-o", "main");
    const worktree = join(root, "wt");
    await git(checkout, "worktree", "add", worktree, "foreman/ts-o");
    await work(worktree);
    await git(worktree, "add", ".");
    await git(worktree, "commit", "-qm", "all");
    await git(checkout, "worktree", "remove", "--force", worktree);

    const changes = await read(task("ts-o"), checkout);

    expect(changes.directory).toBeNull();
    expect(changes.files.map((file) => [file.path, file.state])).toEqual([
      ["a.txt", "committed"],
      ["base.txt", "committed"],
      ["new/fresh.txt", "committed"],
    ]);
  });

  test("a direct task reads the checkout from its first author run's base", async () => {
    const { checkout } = await scratch();
    const base = await git(checkout, "rev-parse", "HEAD");
    await work(checkout);
    const direct = task("ts-d", { runs: [authorRun("rung", { base })] });

    const changes = await read(direct, checkout, EXAMPLE_PIPELINES.direct);

    expect(changes.workspace).toBe("direct");
    expect(changes.base).toBe(base);
    expect(changes.summary).toEqual({ files: 3, added: 6, removed: 0, uncommitted: 2 });
  });

  test("a task with no branch and no direct base has nothing to show", async () => {
    const { checkout } = await scratch();
    const changes = await read(task("ts-none"), checkout);
    expect(changes.workspace).toBeNull();
    expect(changes.summary).toEqual({ files: 0, added: 0, removed: 0, uncommitted: 0 });
  });

  test("a file's diff comes from the base, and a new file against nothing", async () => {
    const { checkout } = await scratch();
    const base = await git(checkout, "rev-parse", "HEAD");
    await work(checkout);
    const diff = (file: string, untracked: boolean) =>
      Effect.runPromise(
        Repository.use((repository) =>
          repository.fileDiff(checkout, base, file, undefined, untracked),
        ).pipe(Effect.provide(Repository.Default)),
      );

    expect(await diff("base.txt", false)).toContain("+three");
    expect(await diff("new/fresh.txt", true)).toContain("+c");
  });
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
