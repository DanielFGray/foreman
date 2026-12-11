import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { recentHeavyRuns, recordHeavyRun } from "./heavy-records.ts";
import { heavyRow } from "./heavy.ts";
import { gitFacts, reuseGreen, treeOf } from "./heavy-reuse.ts";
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

/** What `foreman heavy` records after it ran `argv` in the repository and it exited `exitCode`. */
const ran = (exitCode: number) =>
  recordHeavyRun(
    heavyRow({
      startedAt: new Date(),
      endedAt: new Date(),
      waitedMs: 0,
      exitCode,
      peakBytes: null,
      cwd: repo,
      project: gitFacts(repo).project,
      task: null,
      argv,
      label: null,
      tree: treeOf(repo) ?? null,
    }),
  );

const reuse = (command = argv) =>
  Effect.runPromise(
    reuseGreen({ argv: command, cwd: repo, label: null }).pipe(Effect.provide(scratch.layer)),
  );

describe("reusing a green heavy run", () => {
  test("a green run is reused, and the reuse is recorded but is no run", async () => {
    await Effect.runPromise(ran(0).pipe(Effect.provide(scratch.layer)));
    expect(await reuse()).toBeDefined();
    const runs = await Effect.runPromise(recentHeavyRuns().pipe(Effect.provide(scratch.layer)));
    expect(runs).toHaveLength(1);
  });

  test("a spelling with ./ is the same command", async () => {
    await Effect.runPromise(ran(0).pipe(Effect.provide(scratch.layer)));
    expect(await reuse(["./scripts/verify"])).toBeDefined();
  });

  test("a red run is not reused", async () => {
    await Effect.runPromise(ran(1).pipe(Effect.provide(scratch.layer)));
    expect(await reuse()).toBeUndefined();
  });

  test("a red run after a green one on the tree is not reused", async () => {
    await Effect.runPromise(ran(0).pipe(Effect.provide(scratch.layer)));
    await Effect.runPromise(ran(1).pipe(Effect.provide(scratch.layer)));
    expect(await reuse()).toBeUndefined();
  });

  test("an edit, tracked or not, changes the tree", async () => {
    await Effect.runPromise(ran(0).pipe(Effect.provide(scratch.layer)));
    writeFileSync(join(repo, "b.txt"), "untracked");
    expect(await reuse()).toBeUndefined();
  });

  test("another command on the same tree is not reused", async () => {
    await Effect.runPromise(ran(0).pipe(Effect.provide(scratch.layer)));
    expect(await reuse(["bun", "test"])).toBeUndefined();
  });

  test("reading the tree leaves the checkout's index alone", () => {
    const before = sh("status", "--porcelain").stdout.toString();
    expect(treeOf(repo)).toMatch(/^[0-9a-f]{40,}$/);
    expect(sh("status", "--porcelain").stdout.toString()).toBe(before);
  });
});
