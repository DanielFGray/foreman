import { afterAll, expect, layer } from "@effect/vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, FileSystem, Layer } from "effect";
import { git, gitWith } from "./git-fixture.ts";
import {
  gitAnswer,
  noTarget,
  Repository,
  type How,
  type LandingBranch,
  type Reuse,
  type Verifying,
} from "./repository.ts";
import { until } from "./test-wait.ts";

const isFree = (directory: string) => Repository.use((repository) => repository.isFree(directory));
/** The clean answer every assertion below that expects a free checkout. */
const clean = { _tag: "Clean" } as const;

const detached = {
  _tag: "Held",
  reason: "noBranch",
  detail: "no checked-out branch (detached HEAD)",
} as const;

const holdsWork = (directory: string, branch: string) =>
  Repository.use((repository) => repository.holdsWork(directory, branch));

// Nested under a directory that does not exist, because the real ground lives
// at $XDG_DATA_HOME/foreman/verify/<project> and nothing makes that first.
const groundFor = (directory: string) => `${directory}.grounds/verify`;

/**
 * Lands one branch, as a batch of one, and answers its verdict. The branch's
 * name stands for its task.
 */
const landOne = (
  repository: Repository["Service"],
  directory: string,
  branch: string,
  commit: string,
  verify: string | undefined,
  proving: string,
  message: string,
  how: How,
  reuse?: Reuse,
  red?: string,
  inspected?: { readonly target: string; readonly base: string },
  verifying?: Verifying,
) =>
  commitGate(directory, branch, verify)
    .pipe(
      Effect.andThen(
        repository.mergeBatch(
          directory,
          [{ task: branch, branch, commit, message, how }],
          proving,
          reuse,
          red,
          inspected,
          verifying,
        ),
      ),
    )
    .pipe(
      Effect.flatMap((landings) => {
        const landing = landings.get(branch);
        return landing === undefined
          ? Effect.die(`no verdict for ${branch}`)
          : Effect.succeed(landing);
      }),
    );

const merge = (
  directory: string,
  branch: string,
  verify?: string,
  message = `Merge ${branch}`,
  red?: string,
) =>
  Repository.use((repository) =>
    landOne(
      repository,
      directory,
      branch,
      branch,
      verify,
      groundFor(directory),
      message,
      "merge",
      undefined,
      red,
    ),
  );

/**
 * A checkout on `main` with one branch per `[task, file]`, each cut from the
 * base and adding its file, and the `LandingBranch` for each.
 */
const batchRepo = (prefix: string, specs: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const here = yield* checkoutIn(prefix);
    yield* git(here, "init", "-q", "-b", "main");
    yield* git(here, "config", "branch.autoSetupMerge", "always");
    writeFileSync(join(here, "base.txt"), "base\n");
    yield* git(here, "add", "base.txt");
    yield* git(here, "commit", "-qm", "base");
    const branches: Array<LandingBranch> = [];
    for (const [task, file] of specs) {
      yield* git(here, "checkout", "-qb", `foreman/${task}`);
      writeFileSync(join(here, file), `${task}\n`);
      yield* git(here, "add", file);
      yield* git(here, "commit", "-qm", task);
      branches.push({
        task,
        branch: `foreman/${task}`,
        commit: yield* git(here, "rev-parse", "HEAD"),
        message: `Merge foreman/${task}: ${task}`,
        how: "merge",
      });
      yield* git(here, "checkout", "-q", "main");
    }
    return { here, branches };
  });

const mergeBatch = (here: string, branches: ReadonlyArray<LandingBranch>, verify: string) =>
  commitGate(here, branches[0]!.branch, verify).pipe(
    Effect.andThen(
      Repository.use((repository) => repository.mergeBatch(here, branches, groundFor(here))),
    ),
  );

/**
 * Gives the branch `branch` lands on a `scripts/verify` that runs `command`,
 * the way a project keeps its gate: committed on the target, so the target and
 * the merged commit both own it. A test that compares tips calls it first, so
 * the gate commit is part of the state it captures.
 */
const commitGate = (directory: string, branch: string, command: string | undefined) =>
  Effect.gen(function* () {
    if (command === undefined) return;
    const target = yield* git(directory, "rev-parse", "--abbrev-ref", `${branch}@{upstream}`).pipe(
      Effect.catch(() => git(directory, "symbolic-ref", "--short", "HEAD")),
    );
    const body = `#!/bin/sh\n${command}\n`;
    const have = yield* gitAnswer(directory, ["show", `${target}:scripts/verify`]);
    if (have.exitCode === 0 && have.stdout === body) return;
    const here = yield* git(directory, "symbolic-ref", "--short", "-q", "HEAD").pipe(
      Effect.orElseSucceed(() => ""),
    );
    if (here === target) {
      mkdirSync(join(directory, "scripts"), { recursive: true });
      writeFileSync(join(directory, "scripts", "verify"), body, { mode: 0o755 });
      yield* git(directory, "add", "scripts/verify");
      yield* git(directory, "commit", "-qm", "gate", "--", "scripts/verify");
      return;
    }
    // The target is not checked out here: commit on it without touching the tree.
    const index = join(directory, "..", "gate-index");
    const env = { GIT_INDEX_FILE: index };
    const file = join(directory, "..", "gate-body");
    writeFileSync(file, body);
    const blob = yield* git(directory, "hash-object", "-w", file);
    rmSync(file, { force: true });
    yield* gitWith(directory, env, "read-tree", target);
    yield* gitWith(
      directory,
      env,
      "update-index",
      "--add",
      "--cacheinfo",
      `100755,${blob},scripts/verify`,
    );
    const tree = yield* gitWith(directory, env, "write-tree");
    const commit = yield* git(directory, "commit-tree", tree, "-p", target, "-m", "gate");
    yield* git(directory, "update-ref", `refs/heads/${target}`, commit);
    rmSync(index, { force: true });
  });

const setup = (directory: string) => Repository.use((repository) => repository.setup(directory));

const branches = (directory: string) =>
  Repository.use((repository) => repository.branches(directory));

const remove = (directory: string, branch: string) =>
  Repository.use((repository) => repository.remove(directory, branch));

const services = Layer.mergeAll(Repository.Default, BunServices.layer);

/** A folder of a test's own, removed when the test ends. */
const scratch = (prefix: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));

/** An empty checkout folder inside a scratch folder, which also holds its proving ground. */
const checkoutIn = (prefix: string) =>
  Effect.map(scratch(prefix), (root) => {
    const here = join(root, "checkout");
    mkdirSync(here);
    return here;
  });

/**
 * The checkout the first suite's tests share, in order: each test leaves it on
 * its starting branch for the next. Its proving ground sits beside it.
 */
const directory = mkdtempSync(join(tmpdir(), "foreman-repository-"));
afterAll(() =>
  [directory, `${directory}.grounds`].forEach((path) =>
    rmSync(path, { recursive: true, force: true }),
  ),
);

const sharedCheckout = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* git(directory, "init", "-q");
    // Every branch foreman cuts records its target as its upstream; so does every branch here.
    yield* git(directory, "config", "branch.autoSetupMerge", "always");
    writeFileSync(join(directory, "tracked.txt"), "committed\n");
    yield* git(directory, "add", "tracked.txt");
    yield* git(directory, "commit", "-qm", "initial");
  }),
).pipe(Layer.provideMerge(services));

layer(sharedCheckout, { excludeTestServices: true })("Repository", (it) => {
  it.effect("lands three branches after one verification of their combined tree", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-green-", [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
        ["ts-three", "three.txt"],
      ]);
      const seen = join(here, "..", "seen");
      const result = yield* mergeBatch(
        here,
        branches,
        `echo "$(ls one.txt two.txt three.txt 2>/dev/null | tr '\\n' ' ')" >> '${seen}'`,
      );

      expect([...result.values()].map(({ _tag }) => _tag)).toEqual(["Merged", "Merged", "Merged"]);
      // One run, and it saw all three files (ls sorts them): the tree it judged was the combined one.
      expect(readFileSync(seen, "utf8")).toBe("one.txt three.txt two.txt \n");
      // One merge commit per task, each on top of the last.
      const merges = (yield* git(here, "log", "--first-parent", "--merges", "--format=%H", "main"))
        .split("\n")
        .reverse();
      expect(merges).toHaveLength(3);
      expect(branches.map(({ task }) => (result.get(task) as { commit: string }).commit)).toEqual(
        merges,
      );
      expect(result.get("ts-two")).toMatchObject({ base: merges[0] });
      // Recovery reads each task's own landing, not the batch's tip.
      for (const [index, branch] of branches.entries()) {
        const arrival = yield* Repository.use((repository) =>
          repository.arrival(here, branch.branch, branch.commit),
        );
        expect(arrival?.commit).toBe(merges[index]);
      }
    }),
  );

  it.effect("returns the branch that broke a red batch and lands the others", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-red-", [
        ["ts-one", "one.txt"],
        ["ts-breaking", "broken.txt"],
        ["ts-three", "three.txt"],
      ]);
      const counter = join(here, "..", "runs");
      const result = yield* mergeBatch(
        here,
        branches,
        `printf x >> '${counter}'; test ! -f broken.txt || { echo "broken branch output" >&2; false; }`,
      );

      expect(result.get("ts-one")).toMatchObject({ _tag: "Merged", verified: true });
      expect(result.get("ts-breaking")).toMatchObject({
        _tag: "Broke",
        output: expect.stringContaining("broken branch output"),
      });
      expect(result.get("ts-three")).toMatchObject({ _tag: "Merged", verified: true });
      expect(existsSync(join(here, "one.txt"))).toBe(true);
      expect(existsSync(join(here, "broken.txt"))).toBe(false);
      expect(existsSync(join(here, "three.txt"))).toBe(true);
      // The whole batch fails twice and the target passes once. Then the first
      // branch passes, the first two fail twice, and the two sound ones pass.
      expect(readFileSync(counter, "utf8")).toHaveLength(7);
    }),
  );

  it.effect("returns every branch that breaks a red batch and lands the rest", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-two-red-", [
        ["ts-good", "good.txt"],
        ["ts-bad-one", "bad1.txt"],
        ["ts-bad-two", "bad2.txt"],
      ]);
      const verify =
        'for f in bad1.txt bad2.txt; do test ! -f $f || { echo "$f breaks"; exit 1; }; done';
      const result = yield* mergeBatch(here, branches, verify);

      expect(result.get("ts-good")).toMatchObject({ _tag: "Merged", verified: true });
      expect(result.get("ts-bad-one")).toMatchObject({
        _tag: "Broke",
        output: expect.stringContaining("bad1.txt breaks"),
      });
      expect(result.get("ts-bad-two")).toMatchObject({
        _tag: "Broke",
        output: expect.stringContaining("bad2.txt breaks"),
      });
      expect(existsSync(join(here, "good.txt"))).toBe(true);
      expect(existsSync(join(here, "bad1.txt"))).toBe(false);
      expect(existsSync(join(here, "bad2.txt"))).toBe(false);
      // The target moved to the merge that was proved, so the sound branch is in.
      expect((yield* mergeBatch(here, branches, verify)).get("ts-good")).toEqual({
        _tag: "Present",
      });
    }),
  );

  // A run that does not answer says nothing about the other branches, so only
  // the branch whose merge brought it waits.
  it.effect("holds alone the branch whose merge leaves verify without an answer", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-unanswered-", [
        ["ts-good", "good.txt"],
        ["ts-hangs", "hangs.txt"],
        ["ts-breaking", "broken.txt"],
      ]);
      const result = yield* mergeBatch(
        here,
        branches,
        'test ! -f hangs.txt || exit 124; test ! -f broken.txt || { echo "broken output"; false; }',
      );

      expect(result.get("ts-good")).toMatchObject({ _tag: "Merged", verified: true });
      expect(result.get("ts-hangs")).toMatchObject({ _tag: "Held" });
      expect(result.get("ts-breaking")).toMatchObject({
        _tag: "Broke",
        output: expect.stringContaining("broken output"),
      });
      expect(existsSync(join(here, "good.txt"))).toBe(true);
      expect(existsSync(join(here, "hangs.txt"))).toBe(false);
    }),
  );

  // As landing one at a time would: the first of two branches that only fail
  // together lands, and the second meets a target it breaks.
  it.effect("charges a red interaction to the branch that turns the passing ones red", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-interaction-", [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
        ["ts-three", "three.txt"],
      ]);
      const result = yield* mergeBatch(
        here,
        branches,
        'test ! -f one.txt || test ! -f two.txt || { echo "one and two together"; false; }',
      );

      expect(result.get("ts-one")).toMatchObject({ _tag: "Merged", verified: true });
      expect(result.get("ts-two")).toMatchObject({
        _tag: "Broke",
        output: expect.stringContaining("one and two together"),
      });
      expect(result.get("ts-three")).toMatchObject({ _tag: "Merged", verified: true });
      expect(existsSync(join(here, "one.txt"))).toBe(true);
      expect(existsSync(join(here, "two.txt"))).toBe(false);
      expect(existsSync(join(here, "three.txt"))).toBe(true);
    }),
  );

  it.effect("merges the approved commit, not whatever the branch has moved to", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-approved-", [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
      ]);
      yield* git(here, "checkout", "-q", "foreman/ts-two");
      writeFileSync(join(here, "unapproved.txt"), "late\n");
      yield* git(here, "add", "unapproved.txt");
      yield* git(here, "commit", "-qm", "after approval");
      yield* git(here, "checkout", "-q", "main");

      const result = yield* mergeBatch(here, branches, "true");

      expect(result.get("ts-two")).toMatchObject({ _tag: "Merged" });
      expect(existsSync(join(here, "two.txt"))).toBe(true);
      expect(existsSync(join(here, "unapproved.txt"))).toBe(false);
    }),
  );

  it.effect("holds a batch while the checkout has a detached HEAD", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-detached-", [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
      ]);
      yield* git(here, "checkout", "-q", "--detach");
      yield* commitGate(here, branches[0]!.branch, "true");
      const before = yield* git(here, "rev-parse", "main");

      const result = yield* mergeBatch(here, branches, "true");

      expect([...result.values()].map(({ _tag }) => _tag)).toEqual(["Held", "Held"]);
      expect(yield* git(here, "rev-parse", "main")).toBe(before);
    }),
  );

  it.effect("holds only the branches that write a path the operator is editing", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-editing-", [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
      ]);
      writeFileSync(join(here, "two.txt"), "operator\n");

      const result = yield* mergeBatch(here, branches, "true");

      expect(result.get("ts-one")).toMatchObject({ _tag: "Merged" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Held", reason: "dirty" });
      expect(readFileSync(join(here, "two.txt"), "utf8")).toBe("operator\n");
    }),
  );

  it.effect("rejects only the branch that conflicts with the target", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-conflict-", [
        ["ts-one", "one.txt"],
        ["ts-two", "shared.txt"],
      ]);
      // The target gains a file that ts-two also adds, with other content.
      writeFileSync(join(here, "shared.txt"), "target\n");
      yield* git(here, "add", "shared.txt");
      yield* git(here, "commit", "-qm", "target shared");

      const result = yield* mergeBatch(here, branches, "true");

      expect(result.get("ts-one")).toMatchObject({ _tag: "Merged" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Rejected" });
    }),
  );

  it.effect("holds, not rejects, a branch that conflicts with an earlier one in the batch", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo("foreman-batch-peers-", [
        ["ts-one", "same.txt"],
        ["ts-two", "same.txt"],
      ]);

      const result = yield* mergeBatch(here, branches, "true");

      expect(result.get("ts-one")).toMatchObject({ _tag: "Merged" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Held" });
    }),
  );

  /**
   * ts-one's approved commit takes ts-two in, so ts-two's work lands only
   * through ts-one: the batch's tree contains it before its own merge.
   * ts-three lands after both, so the batch's tip is not ts-one's merge.
   */
  const carriedBatch = (prefix: string) =>
    Effect.gen(function* () {
      const { here, branches } = yield* batchRepo(prefix, [
        ["ts-one", "one.txt"],
        ["ts-two", "two.txt"],
        ["ts-three", "three.txt"],
      ]);
      yield* git(here, "checkout", "-q", "foreman/ts-one");
      yield* git(here, "merge", "-q", "--no-edit", "foreman/ts-two");
      const approved = [
        { ...branches[0]!, commit: yield* git(here, "rev-parse", "HEAD") },
        ...branches.slice(1),
      ];
      yield* git(here, "checkout", "-q", "main");
      return { here, branches: approved };
    });

  it.effect("lands a branch an earlier one carries with the merge that carried it", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* carriedBatch("foreman-batch-contained-");

      const result = yield* mergeBatch(here, branches, "true");

      const carrier = result.get("ts-one");
      expect(carrier).toMatchObject({ _tag: "Merged" });
      expect(result.get("ts-two")).toEqual(carrier);
      expect(existsSync(join(here, "two.txt"))).toBe(true);
      // Recovery names the same move the verdict did.
      const arrival = yield* Repository.use((repository) =>
        repository.arrival(here, branches[1]!.branch, branches[1]!.commit),
      );
      expect(arrival).toEqual({
        commit: (carrier as { commit: string }).commit,
        base: (carrier as { base: string }).base,
      });
    }),
  );

  it.effect("holds a carried branch with its carrier when the target refuses the batch", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* carriedBatch("foreman-batch-contained-refused-");
      // An untracked file in the operator's way makes the fast-forward refuse.
      const result = yield* mergeBatch(here, branches, `touch ${join(here, "one.txt")}`);

      expect(result.get("ts-one")).toMatchObject({ _tag: "Held" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Held" });
      expect(existsSync(join(here, "two.txt"))).toBe(false);
    }),
  );

  it.effect("holds a carried branch with its carrier when the target moves during the proof", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* carriedBatch("foreman-batch-contained-moved-");
      const result = yield* mergeBatch(
        here,
        branches,
        `git -C ${here} commit -q --allow-empty -m moved`,
      );

      expect(result.get("ts-one")).toMatchObject({ _tag: "Held" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Held" });
      expect(existsSync(join(here, "two.txt"))).toBe(false);
    }),
  );

  it.effect("merges a carried branch on its own when its carrier breaks verify", () =>
    Effect.gen(function* () {
      const { here, branches } = yield* carriedBatch("foreman-batch-contained-broken-");
      const result = yield* mergeBatch(here, branches, "test ! -f one.txt");

      expect(result.get("ts-one")).toMatchObject({ _tag: "Broke" });
      expect(result.get("ts-two")).toMatchObject({ _tag: "Merged", verified: true });
      expect(existsSync(join(here, "one.txt"))).toBe(false);
      expect(existsSync(join(here, "two.txt"))).toBe(true);
    }),
  );

  it.effect("leaves a git checkout free while the operator edits in it", () =>
    Effect.gen(function* () {
      // Tasks branch from the committed tip, so an edit in progress holds only
      // the landings that would write the same file.
      writeFileSync(join(directory, "scratch.md"), "notes\n");
      writeFileSync(join(directory, "tracked.txt"), "being edited\n");
      expect(yield* isFree(directory)).toEqual(clean);

      yield* git(directory, "checkout", "--", "tracked.txt");
    }),
  );

  it.effect("reads the target's protected paths and always protects the policy file", () =>
    Effect.gen(function* () {
      const target = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "protection-target");
      writeFileSync(join(directory, "protected-paths"), "tracked.*\n");
      yield* git(directory, "add", "protected-paths");
      yield* git(directory, "commit", "-qm", "protect tracked paths");
      yield* git(directory, "checkout", "-qb", "protection-task");

      writeFileSync(join(directory, "other.txt"), "ordinary edit\n");
      yield* git(directory, "add", "other.txt");
      yield* git(directory, "commit", "-qm", "ordinary edit");
      const inspect = (tip: string) =>
        Repository.use((repository) =>
          repository.protectedPatch(directory, "protection-task", tip),
        );
      expect((yield* inspect("protection-task")).patch).toBe("");

      writeFileSync(join(directory, "tracked.txt"), "protected edit\n");
      rmSync(join(directory, "protected-paths"));
      yield* git(directory, "add", "-A", "--", "protected-paths", "tracked.txt");
      yield* git(directory, "commit", "-qm", "edit protected paths and delete policy");
      const snapshot = yield* inspect("protection-task");
      expect(snapshot.target).toBe("protection-target");
      expect(snapshot.patch).toContain("+protected edit");
      expect(snapshot.patch).toContain("-tracked.*");
      expect(snapshot.patch).not.toContain("ordinary edit");

      // The shared checkout has an origin only for this read.
      const pullRequest = yield* Effect.scoped(
        Effect.gen(function* () {
          const remote = yield* scratch("foreman-protection-remote-");
          yield* git(directory, "clone", "-q", "--bare", directory, remote);
          yield* Effect.acquireRelease(git(directory, "remote", "add", "origin", remote), () =>
            Effect.ignore(git(directory, "remote", "remove", "origin")),
          );
          yield* git(directory, "branch", "-f", "protection-target", target);
          return yield* Repository.use((repository) =>
            repository.protectedPatch(directory, "protection-task", "protection-task", {
              base: "protection-target",
            }),
          );
        }),
      );
      expect(pullRequest).toEqual(snapshot);

      yield* git(directory, "checkout", "-qb", "first-protection-task", target);
      writeFileSync(join(directory, "protected-paths"), "other.txt\n");
      yield* git(directory, "add", "protected-paths");
      yield* git(directory, "commit", "-qm", "first policy");
      const first = yield* Repository.use((repository) =>
        repository.protectedPatch(directory, "first-protection-task", "first-protection-task"),
      );
      expect(first.patch).toContain("+other.txt");
      yield* git(directory, "checkout", "-q", target);
    }),
  );

  it.effect("does not refresh the index while checking cleanliness", () =>
    Effect.gen(function* () {
      const tracked = join(directory, "tracked.txt");
      const index = join(directory, ".git", "index");

      // A newer worktree timestamp makes plain `git status` refresh the index.
      utimesSync(tracked, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
      const before = statSync(index).ino;

      expect(yield* isFree(directory)).toEqual(clean);
      expect(statSync(index).ino).toBe(before);
    }),
  );

  it.effect("holds a landing only on the paths the operator is editing", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      const before = yield* git(directory, "rev-parse", "HEAD");
      yield* git(directory, "checkout", "-qb", "reviewed");
      writeFileSync(join(directory, "reviewed.txt"), "approved\n");
      writeFileSync(join(directory, "tracked.txt"), "branch edit\n");
      yield* git(directory, "add", "reviewed.txt", "tracked.txt");
      yield* git(directory, "commit", "-qm", "reviewed work");
      yield* git(directory, "checkout", "-q", base);

      // A leading space in porcelain output (" M") is part of the entry, so a
      // trimmed read would misname the path and miss the collision.
      writeFileSync(join(directory, "tracked.txt"), "operator edit\n");
      expect(yield* merge(directory, "reviewed")).toEqual({
        _tag: "Held",
        reason: "dirty",
        detail: "uncommitted changes to tracked.txt, which reviewed also changes",
      });
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);

      // An untracked file in the branch's way collides the same way.
      yield* git(directory, "checkout", "--", "tracked.txt");
      writeFileSync(join(directory, "reviewed.txt"), "operator's own\n");
      expect(yield* merge(directory, "reviewed")).toMatchObject({ _tag: "Held", reason: "dirty" });
      rmSync(join(directory, "reviewed.txt"));

      // An edit elsewhere is the operator's business, and it survives the landing.
      writeFileSync(join(directory, "scratch.md"), "still editing\n");
      expect(yield* merge(directory, "reviewed")).toMatchObject({
        _tag: "Merged",
        verified: false,
      });
      expect(readFileSync(join(directory, "reviewed.txt"), "utf8")).toBe("approved\n");
      expect(readFileSync(join(directory, "scratch.md"), "utf8")).toBe("still editing\n");
    }),
  );

  it.effect("never touches the checkout for a merge that turns the project red", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* commitGate(directory, "breaks", "test ! -f broken.txt");
      const before = yield* git(directory, "rev-parse", "HEAD");

      yield* git(directory, "checkout", "-qb", "breaks");
      writeFileSync(join(directory, "broken.txt"), "boom\n");
      yield* git(directory, "add", "broken.txt");
      yield* git(directory, "commit", "-qm", "breaks the build");
      yield* git(directory, "checkout", "-q", base);

      // Green until the branch's file exists, red once it does — so the same
      // command answers differently either side of the merge, which is the whole
      // signal the gate reads. It is answered in the proving ground, so the
      // checkout below is untouched rather than restored.
      expect(yield* merge(directory, "breaks", "test ! -f broken.txt")).toMatchObject({
        _tag: "Broke",
      });
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);
      expect(existsSync(join(directory, "broken.txt"))).toBe(false);
      expect(yield* isFree(directory)).toEqual(clean);
    }),
  );

  // The operator shares this checkout, and a suite spawning its own processes
  // in it is what strands the index.lock the landing then trips over. So the
  // command must observe the proving ground, never the directory it lands in.
  it.effect("runs verify somewhere other than the checkout it lands in", () =>
    Effect.gen(function* () {
      const seen = join(tmpdir(), `foreman-where-${process.pid}.txt`);
      const base = yield* git(directory, "branch", "--show-current");

      yield* git(directory, "checkout", "-qb", "elsewhere");
      writeFileSync(join(directory, "elsewhere.txt"), "work\n");
      yield* git(directory, "add", "elsewhere.txt");
      yield* git(directory, "commit", "-qm", "elsewhere");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "elsewhere", `pwd > ${seen}`)).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      expect(readFileSync(seen, "utf8").trim()).not.toBe(directory);
      rmSync(seen, { force: true });
    }),
  );

  it.effect("lands a branch that keeps the checkout green, and says it verified", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "harmless");
      writeFileSync(join(directory, "harmless.txt"), "fine\n");
      yield* git(directory, "add", "harmless.txt");
      yield* git(directory, "commit", "-qm", "harmless work");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "harmless", "true")).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      expect(readFileSync(join(directory, "harmless.txt"), "utf8")).toBe("fine\n");
    }),
  );

  it.effect(
    "a reuse stands for verify: a branch whose merged tree passed lands without running it",
    () =>
      Effect.gen(function* () {
        const ran = join(tmpdir(), `foreman-reuse-ran-${process.pid}.txt`);
        const base = yield* git(directory, "branch", "--show-current");
        yield* git(directory, "checkout", "-qb", "already-proved");
        writeFileSync(join(directory, "already-proved.txt"), "fine\n");
        yield* git(directory, "add", "already-proved.txt");
        yield* git(directory, "commit", "-qm", "already proved");
        yield* git(directory, "checkout", "-q", base);

        const seen: Array<string> = [];
        const landed = yield* Repository.use((repository) =>
          landOne(
            repository,
            directory,
            "already-proved",
            "already-proved",
            `touch ${ran}; false`,
            groundFor(directory),
            "Merge already-proved",
            "merge",
            (proving) =>
              Effect.sync(() => {
                seen.push(proving);
                return true;
              }),
          ),
        );
        expect(landed).toMatchObject({ _tag: "Merged", verified: true });
        expect(seen).toEqual([groundFor(directory)]);
        expect(existsSync(ran)).toBe(false);
      }),
  );

  it.effect(
    "holds a landing into a checkout that is red on its own, and carries what the target printed",
    () =>
      Effect.gen(function* () {
        const base = yield* git(directory, "branch", "--show-current");
        yield* git(directory, "checkout", "-qb", "innocent");
        writeFileSync(join(directory, "innocent.txt"), "fine\n");
        yield* git(directory, "add", "innocent.txt");
        yield* git(directory, "commit", "-qm", "innocent work");
        yield* git(directory, "checkout", "-q", base);
        yield* commitGate(directory, "innocent", "false");
        const before = yield* git(directory, "rev-parse", "HEAD");

        // A branch cannot be blamed for damage that predates it, but a red target
        // no longer licenses a merge: the verdict is `Red`, not `Broke`, the
        // checkout is untouched, and the tip it was proved against comes back so
        // the landing can wait on it.
        expect(yield* merge(directory, "innocent", "false")).toEqual({
          _tag: "Red",
          base: before,
          target: "",
          merged: "",
        });
        expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);
      }),
  );

  // The end of the output is what a task quotes as the failure, so stderr
  // written before the failing line must not land after it.
  it.effect("carries the verification's output in the order it was written", () =>
    Effect.gen(function* () {
      yield* git(directory, "checkout", "-qb", "ordered");
      writeFileSync(join(directory, "ordered.txt"), "fine\n");
      yield* git(directory, "add", "ordered.txt");
      yield* git(directory, "commit", "-qm", "ordered work");
      yield* git(directory, "checkout", "-q", "-");

      const verify = "echo early warning >&2; sleep 0.2; echo the failing step; false";
      expect(yield* merge(directory, "ordered", verify)).toMatchObject({
        _tag: "Red",
        target: "early warning\nthe failing step",
      });
    }),
  );

  // A red target holds the landing, and the hold releases itself: once the
  // target reads green again, the same branch re-merges and lands.
  it.effect("a landing held by a red target lands once the target is green again", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      // The target is red: it carries a file the verify command rejects.
      writeFileSync(join(directory, "target"), "boom\n");
      yield* git(directory, "add", "target");
      yield* git(directory, "commit", "-qm", "the target fails by itself");

      yield* git(directory, "checkout", "-qb", "waiting");
      writeFileSync(join(directory, "waiting.txt"), "fine\n");
      yield* git(directory, "add", "waiting.txt");
      yield* git(directory, "commit", "-qm", "waits for green");
      yield* git(directory, "checkout", "-q", base);

      const verify = "test ! -f target";
      expect(yield* merge(directory, "waiting", verify)).toMatchObject({ _tag: "Red" });

      // The target becomes green, and the same branch now merges and lands.
      rmSync(join(directory, "target"));
      yield* git(directory, "commit", "-qam", "the target is green again");

      expect(yield* merge(directory, "waiting", verify)).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      expect(readFileSync(join(directory, "waiting.txt"), "utf8")).toBe("fine\n");
    }),
  );

  // A timeout and a command that cannot run produce no verdict. Reading one as
  // "already failing" is what let a broken branch land; reading it as green
  // would be worse. The landing holds instead, and the next tick asks again.
  it.effect("holds a landing whose verification did not answer", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "unanswered");
      writeFileSync(join(directory, "unanswered.txt"), "fine\n");
      yield* git(directory, "add", "unanswered.txt");
      yield* git(directory, "commit", "-qm", "no verdict");
      yield* git(directory, "checkout", "-q", base);

      for (const command of ["exit 124", "exit 127", "kill -9 $$"]) {
        yield* commitGate(directory, "unanswered", command);
        const before = yield* git(directory, "rev-parse", "HEAD");
        const landed = yield* merge(directory, "unanswered", command);
        expect(landed).toMatchObject({ _tag: "Held" });
        expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);
      }
    }),
  );

  // A run that answers and a run that does not leave the question open: one
  // failure is not a reproducible one, and an open question holds rather than
  // blames.
  it.effect("holds when one run fails and the next does not answer", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-mixed-${process.pid}`);
      rmSync(counter, { force: true });
      const command = `if test -f ${counter}; then exit 1; else touch ${counter}; exit 124; fi`;

      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "mixed");
      writeFileSync(join(directory, "mixed.txt"), "fine\n");
      yield* git(directory, "add", "mixed.txt");
      yield* git(directory, "commit", "-qm", "one of each");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "mixed", command)).toMatchObject({ _tag: "Held" });
      rmSync(counter, { force: true });
    }),
  );

  // A target that is red on its own refuses every merge that leaves it red,
  // whether or not the branch adds a failure of its own: a red base hides new
  // breakage. The verdict carries both outputs, so a fix task can be shown
  // what is still failing. A branch that removes the redness lands through it.
  it.effect("a red target refuses a merge that stays red, and lands one that turns it green", () =>
    Effect.gen(function* () {
      const red = (...files: Array<string>) =>
        [
          "red=0",
          ...files.map((file) => `[ -f ${file} ] && { echo "broken: ${file}"; red=1; }`),
          "exit $red",
        ].join("\n");

      const base = yield* git(directory, "branch", "--show-current");
      // The target fails by itself, on the branch every landing compares against.
      writeFileSync(join(directory, "target"), "boom\n");
      yield* git(directory, "add", "target");
      yield* git(directory, "commit", "-qm", "the target fails by itself");

      // No failure of its own: the target's redness holds the landing, and the
      // target's output rides the hold so the landing can surface it.
      yield* git(directory, "checkout", "-qb", "rests-on-red");
      writeFileSync(join(directory, "rests.txt"), "fine\n");
      yield* git(directory, "add", "rests.txt");
      yield* git(directory, "commit", "-qm", "rests on the red");
      yield* git(directory, "checkout", "-q", base);
      yield* commitGate(directory, "rests-on-red", red("target"));
      const redTip = yield* git(directory, "rev-parse", "HEAD");
      expect(yield* merge(directory, "rests-on-red", red("target"))).toEqual({
        _tag: "Red",
        base: redTip,
        target: "broken: target",
        merged: "broken: target",
      });

      // Its own failure on top: still held, not refused — a red base hides the
      // branch's own breakage, so the landing does not guess which failure is new.
      yield* git(directory, "checkout", "-qb", "red-on-red");
      writeFileSync(join(directory, "branch"), "boom\n");
      yield* git(directory, "add", "branch");
      yield* git(directory, "commit", "-qm", "adds its own failure");
      yield* git(directory, "checkout", "-q", base);
      yield* commitGate(directory, "red-on-red", red("target", "branch"));
      const before = yield* git(directory, "rev-parse", "HEAD");
      expect(yield* merge(directory, "red-on-red", red("target", "branch"))).toEqual({
        _tag: "Red",
        base: before,
        target: "broken: target",
        merged: "broken: target\nbroken: branch",
      });
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);

      // A branch that removes the target's failure is green once merged: it lands.
      yield* git(directory, "checkout", "-qb", "makes-green");
      yield* git(directory, "rm", "-q", "target");
      yield* git(directory, "commit", "-qm", "the target is green again");
      yield* git(directory, "checkout", "-q", base);
      expect(yield* merge(directory, "makes-green", red("target"))).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
    }),
  );

  // A red record holds every landing of the project without a run, so the
  // base is named red only on two failures, as the tree's failure is. A base
  // that fails once and then passes works, and the branch that broke the
  // merged tree is returned, not held.
  it.effect("does not name a base red on one failure", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-base-once-${process.pid}.count`);
      rmSync(counter, { force: true });
      const verify = `test -f breaks && exit 1; test -f ${counter} && exit 0; touch ${counter}; exit 1`;

      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "breaks-it");
      writeFileSync(join(directory, "breaks"), "boom\n");
      yield* git(directory, "add", "breaks");
      yield* git(directory, "commit", "-qm", "breaks the suite");
      yield* git(directory, "checkout", "-q", base);
      yield* commitGate(directory, "breaks-it", verify);
      const before = yield* git(directory, "rev-parse", "HEAD");

      expect(yield* merge(directory, "breaks-it", verify)).toMatchObject({ _tag: "Broke" });
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);
      rmSync(counter, { force: true });
    }),
  );

  // A red target is a fact about one commit. Named as red, a target still at
  // that commit is not proved again, which is four suite runs saved; a branch
  // it already contains still completes, and a target that moves is proved.
  it.effect("does not prove a merge onto a target still at the tip named red", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-still-red-${process.pid}.count`);
      rmSync(counter, { force: true });
      const verify = `printf x >> ${counter}; test ! -f stillred`;
      const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0);
      const tip = () => git(directory, "rev-parse", "HEAD");

      const base = yield* git(directory, "branch", "--show-current");
      writeFileSync(join(directory, "stillred"), "boom\n");
      yield* git(directory, "add", "stillred");
      yield* git(directory, "commit", "-qm", "the target fails by itself");
      yield* git(directory, "checkout", "-qb", "waits-red");
      writeFileSync(join(directory, "waits-red.txt"), "fine\n");
      yield* git(directory, "add", "waits-red.txt");
      yield* git(directory, "commit", "-qm", "waits on the red");
      yield* git(directory, "checkout", "-q", base);
      yield* git(directory, "branch", "contained-red", base);
      yield* commitGate(directory, "waits-red", verify);
      const redTip = yield* tip();

      expect(yield* merge(directory, "waits-red", verify)).toMatchObject({
        _tag: "Red",
        base: redTip,
      });
      // Twice on the merged tree, twice on the base: a red base is seen twice.
      expect(runs()).toBe(4);

      expect(yield* merge(directory, "waits-red", verify, undefined, redTip)).toEqual({
        _tag: "StillRed",
        base: redTip,
      });
      expect(yield* merge(directory, "contained-red", verify, undefined, redTip)).toEqual({
        _tag: "Present",
      });
      expect(runs()).toBe(4);

      // The target moves, still red: the landing is proved again.
      writeFileSync(join(directory, "moved.txt"), "moved\n");
      yield* git(directory, "add", "moved.txt");
      yield* git(directory, "commit", "-qm", "the target moves");
      expect(yield* merge(directory, "waits-red", verify, undefined, redTip)).toMatchObject({
        _tag: "Red",
        base: yield* tip(),
      });
      expect(runs()).toBe(8);

      yield* git(directory, "rm", "-q", "stillred");
      yield* git(directory, "commit", "-qm", "the target is green again");
      rmSync(counter, { force: true });
    }),
  );

  // The baseline is what the whole fleet waits out: the tick is one fiber, so
  // a verification run is a run during which nothing else is dispatched,
  // settled or landed. A merge that passes has already answered the only
  // question the baseline exists to answer, so it is never asked.
  it.effect("pays for the baseline only when the merged checkout is red", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-verify-${process.pid}.count`);
      const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0);
      const count = (command: string) => `printf x >> ${counter}; ${command}`;

      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "counted");
      writeFileSync(join(directory, "counted.txt"), "fine\n");
      yield* git(directory, "add", "counted.txt");
      yield* git(directory, "commit", "-qm", "counted work");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "counted", count("true"))).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      expect(runs()).toBe(1);

      yield* git(directory, "checkout", "-qb", "counted-breaks");
      writeFileSync(join(directory, "counted-broken.txt"), "boom\n");
      yield* git(directory, "add", "counted-broken.txt");
      yield* git(directory, "commit", "-qm", "breaks the build");
      yield* git(directory, "checkout", "-q", base);

      // Red after the merge and green before it: the failure is confirmed once
      // before it becomes the branch's accusation, and the baseline is only ever
      // spent on a confirmed failure.
      expect(
        yield* merge(directory, "counted-breaks", count("test ! -f counted-broken.txt")),
      ).toMatchObject({ _tag: "Broke" });
      expect(runs()).toBe(4);

      rmSync(counter, { force: true });
    }),
  );

  // A suite that fails and then passes on the same tree found nothing, but it
  // is not a green run either: the landing holds rather than reading the flake
  // as a pass or a break, and the flake itself is left to the flake work.
  it.effect("holds a branch whose verification failed once and then passed", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-flake-${process.pid}.count`);
      const runs = () => (existsSync(counter) ? readFileSync(counter, "utf8").length : 0);
      const flaky = `printf x >> ${counter}; test $(wc -c < ${counter}) -gt 1`;

      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "flaky");
      writeFileSync(join(directory, "flaky.txt"), "fine\n");
      yield* git(directory, "add", "flaky.txt");
      yield* git(directory, "commit", "-qm", "flaky work");
      yield* git(directory, "checkout", "-q", base);
      yield* commitGate(directory, "flaky", flaky);
      const before = yield* git(directory, "rev-parse", "HEAD");

      expect(yield* merge(directory, "flaky", flaky)).toMatchObject({ _tag: "Held" });
      expect(runs()).toBe(2);
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);

      rmSync(counter, { force: true });
    }),
  );

  // A run that produces no verdict and then passes is not a flake: the
  // non-verdict said nothing about the tree, so the pass is the answer.
  it.effect("lands a branch whose verification did not answer once and then passed", () =>
    Effect.gen(function* () {
      const counter = join(tmpdir(), `foreman-unknown-once-${process.pid}.count`);
      rmSync(counter, { force: true });
      const command = `if test -f ${counter}; then exit 0; else touch ${counter}; exit 124; fi`;

      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "answered-second");
      writeFileSync(join(directory, "answered-second.txt"), "fine\n");
      yield* git(directory, "add", "answered-second.txt");
      yield* git(directory, "commit", "-qm", "answers on the second run");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "answered-second", command)).toMatchObject({
        _tag: "Merged",
        verified: true,
      });

      rmSync(counter, { force: true });
    }),
  );

  // A landing is several steps, and only the merge is atomic. Interrupt it
  // after the merge — a stranded index.lock is enough — and the commits are in
  // while the task still reads as awaiting one, so every later tick lands the
  // same branch again. Re-merging is a no-op, but re-verifying is not: it is a
  // full suite run the whole fleet waits out, forever, for a task that is done.
  it.effect("completes a branch the checkout already has, without merging or verifying", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "twice");
      writeFileSync(join(directory, "twice.txt"), "once\n");
      yield* git(directory, "add", "twice.txt");
      yield* git(directory, "commit", "-qm", "work landed once");
      yield* git(directory, "checkout", "-q", base);

      expect(yield* merge(directory, "twice", "true")).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      const sentinel = join(tmpdir(), `foreman-present-${process.pid}`);
      yield* commitGate(directory, "twice", `touch ${sentinel}`);
      const landed = yield* git(directory, "rev-parse", "HEAD");

      expect(yield* merge(directory, "twice", `touch ${sentinel}`)).toEqual({ _tag: "Present" });
      expect(existsSync(sentinel)).toBe(false);
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(landed);

      // Asked ahead of the clean gate, because a checkout that already has the
      // commits is not going to be written to. Holding here would strand the
      // task for as long as the operator kept editing.
      writeFileSync(join(directory, "tracked.txt"), "operator edit\n");
      expect(yield* merge(directory, "twice", "true")).toEqual({ _tag: "Present" });
      yield* git(directory, "checkout", "--", "tracked.txt");
    }),
  );

  // The host process can restart at any point of a landing. The proof runs in
  // foreman's own ground, so a landing cut off there has touched nothing of the
  // operator's, and the next landing must start the proof over.
  it.effect("lands on the next try after a landing is cut off during verify", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "cut-off");
      writeFileSync(join(directory, "cut-off.txt"), "fine\n");
      yield* git(directory, "add", "cut-off.txt");
      yield* git(directory, "commit", "-qm", "cut-off work");
      yield* git(directory, "checkout", "-q", base);
      const verifying = join(tmpdir(), `foreman-verifying-${process.pid}`);
      yield* commitGate(directory, "cut-off", `touch ${verifying} && sleep 30`);
      const before = yield* git(directory, "rev-parse", "HEAD");

      // The landing is cut off once its verify command is running.
      const landing = yield* Effect.forkChild(
        Repository.use((repository) =>
          landOne(
            repository,
            directory,
            "cut-off",
            "cut-off",
            `touch ${verifying} && sleep 30`,
            groundFor(directory),
            "Merge cut-off",
            "merge",
          ),
        ),
      );
      yield* until(() => existsSync(verifying), "the verify command to start");
      yield* Fiber.interrupt(landing);
      rmSync(verifying, { force: true });
      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(before);

      expect(yield* merge(directory, "cut-off", "true")).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
      expect(readFileSync(join(directory, "cut-off.txt"), "utf8")).toBe("fine\n");
    }),
  );

  // A git killed mid-command leaves its index.lock, and every later git in that
  // worktree refuses to start. The ground is foreman's own, so foreman makes
  // it again rather than holding every landing until someone looks.
  it.effect("makes the ground again when a killed git left its lock there", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "locked-ground");
      writeFileSync(join(directory, "locked-ground.txt"), "fine\n");
      yield* git(directory, "add", "locked-ground.txt");
      yield* git(directory, "commit", "-qm", "locked-ground work");
      yield* git(directory, "checkout", "-q", base);

      // The landings above made the ground. Its .git file names the folder
      // where git keeps that worktree's index, and so its lock.
      const pointer = readFileSync(join(groundFor(directory), ".git"), "utf8");
      const admin = pointer.replace(/^gitdir: /, "").trim();
      writeFileSync(join(admin, "index.lock"), "");

      expect(yield* merge(directory, "locked-ground", "true")).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
    }),
  );

  // The fast-forward is the one write to the operator's checkout. A lock there
  // may be the operator's own git at work, so foreman never removes it: the
  // landing holds, says why, and lands once the lock is gone.
  it.effect("holds a landing on a lock in the checkout, and lands once it is gone", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "locked-checkout");
      writeFileSync(join(directory, "locked-checkout.txt"), "fine\n");
      yield* git(directory, "add", "locked-checkout.txt");
      yield* git(directory, "commit", "-qm", "locked-checkout work");
      yield* git(directory, "checkout", "-q", base);

      const lock = join(directory, ".git", "index.lock");
      writeFileSync(lock, "");
      expect(yield* merge(directory, "locked-checkout", "true")).toMatchObject({
        _tag: "Held",
        detail: expect.stringContaining("index.lock"),
      });

      rmSync(lock);
      expect(yield* merge(directory, "locked-checkout", "true")).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
    }),
  );

  // A landing interrupted after its merge answers `Present` the next time, so
  // the move it made is read back from the target's reflog: the same commit
  // and base `Merged` named, which a check after the land runs on and diffs
  // from.
  it.effect("reads the move that brought a landed branch in from the target's reflog", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      const rev = (ref: string) => git(directory, "rev-parse", ref);
      yield* git(directory, "checkout", "-qb", "foreman/ts-arrive");
      writeFileSync(join(directory, "arrive.txt"), "work\n");
      yield* git(directory, "add", "arrive.txt");
      yield* git(directory, "commit", "-qm", "work that arrives");
      const approved = yield* rev("HEAD");
      yield* git(directory, "checkout", "-q", base);

      const landed = yield* merge(directory, "foreman/ts-arrive");
      expect(landed).toMatchObject({ _tag: "Merged" });
      expect(yield* merge(directory, "foreman/ts-arrive")).toEqual({ _tag: "Present" });
      // The target moving on afterwards does not hide the move.
      writeFileSync(join(directory, "later.txt"), "later\n");
      yield* git(directory, "add", "later.txt");
      yield* git(directory, "commit", "-qm", "later work on the target");

      const arrival = (commit: string) =>
        Repository.use((repository) => repository.arrival(directory, "foreman/ts-arrive", commit));
      expect(yield* arrival(approved)).toEqual(
        landed._tag === "Merged" ? { commit: landed.commit, base: landed.base } : undefined,
      );
      expect(yield* arrival(approved)).toBeDefined();
      // A commit the target held before its reflog began has no move on record.
      expect(yield* arrival(yield* git(directory, "rev-list", "--max-parents=0", base))).toBe(
        undefined,
      );
      yield* git(directory, "branch", "-D", "foreman/ts-arrive");
    }),
  );

  it.effect("tells an untouched branch from one whose work already landed", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");

      // Three foreman branches, one of each kind the tick has to tell apart.
      yield* git(directory, "checkout", "-qb", "foreman/ts-aaaaaa");
      writeFileSync(join(directory, "stranded.txt"), "abandoned\n");
      yield* git(directory, "add", "stranded.txt");
      yield* git(directory, "commit", "-qm", "work nobody landed");

      yield* git(directory, "checkout", "-qb", "foreman/ts-bbbbbb", base);

      yield* git(directory, "checkout", "-qb", "foreman/ts-cccccc", base);
      writeFileSync(join(directory, "landed.txt"), "reviewed\n");
      yield* git(directory, "add", "landed.txt");
      yield* git(directory, "commit", "-qm", "work that got merged");

      yield* git(directory, "checkout", "-q", base);
      // Somebody's own topic branch is never foreman's to read or delete.
      yield* git(directory, "branch", "mine");
      expect(yield* merge(directory, "foreman/ts-cccccc")).toMatchObject({ _tag: "Merged" });

      // The merge commit is what `git log` shows an operator, so it must name
      // the task rather than the detached HEAD the proof was made on.
      yield* git(directory, "branch", "foreman/ts-subject", base);
      yield* git(directory, "checkout", "-q", "foreman/ts-subject");
      writeFileSync(join(directory, "subject.txt"), "work\n");
      yield* git(directory, "add", "subject.txt");
      yield* git(directory, "commit", "-qm", "work for the subject");
      yield* git(directory, "checkout", "-q", base);
      yield* commitGate(directory, "foreman/ts-subject", "true");
      const before = yield* git(directory, "rev-parse", "HEAD");
      const message = "Merge foreman/ts-subject: name the landing merge commit";
      const landed = yield* merge(directory, "foreman/ts-subject", "true", message);
      expect(landed).toMatchObject({ _tag: "Merged", verified: true });
      expect(yield* git(directory, "log", "-1", "--format=%s")).toBe(message);
      // The landing names the commit the target now stands at, the merge commit,
      // and the commit it stood at before, which a check after the land diffs from.
      expect(landed._tag === "Merged" && landed.commit).toBe(
        yield* git(directory, "rev-parse", "HEAD"),
      );
      expect(landed._tag === "Merged" && landed.base).toBe(before);
      // Left behind, the branch would join the listing the next assertions make.
      yield* git(directory, "branch", "-D", "foreman/ts-subject");

      // A merged branch still contains work: merged status alone does not mark
      // it empty. Classifying it as empty would return finished work to the queue.
      expect(yield* branches(directory)).toEqual([
        {
          branch: "foreman/ts-aaaaaa",
          merged: false,
          empty: false,
          stale: undefined,
          tip: expect.stringMatching(/^[0-9a-f]{40}$/),
        },
        {
          branch: "foreman/ts-bbbbbb",
          merged: true,
          empty: true,
          stale: undefined,
          tip: expect.stringMatching(/^[0-9a-f]{40}$/),
        },
        {
          branch: "foreman/ts-cccccc",
          merged: true,
          empty: false,
          stale: undefined,
          tip: expect.stringMatching(/^[0-9a-f]{40}$/),
        },
      ]);
    }),
  );

  it.effect("says which unmerged branches the trunk has overtaken", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");

      // Two files the branches will diverge over: one the trunk deletes, one it
      // edits too.
      writeFileSync(join(directory, "touched.txt"), "as committed\n");
      writeFileSync(join(directory, "shared.txt"), "as committed\n");
      yield* git(directory, "add", "touched.txt", "shared.txt");
      yield* git(directory, "commit", "-qm", "files the branches will diverge over");

      // One branch patches a file the trunk will delete; the other edits a file
      // the trunk will edit too.
      yield* git(directory, "checkout", "-qb", "foreman/ts-stale-del", base);
      writeFileSync(join(directory, "touched.txt"), "branch patches\n");
      yield* git(directory, "commit", "-qam", "branch patches a file");

      yield* git(directory, "checkout", "-qb", "foreman/ts-stale-con", base);
      writeFileSync(join(directory, "shared.txt"), "branch version\n");
      yield* git(directory, "commit", "-qam", "branch edits a file");

      // The trunk moves: it deletes the file the first branch patches, and
      // edits the file the second branch edits, into a different shape.
      yield* git(directory, "checkout", "-q", base);
      yield* git(directory, "rm", "-q", "touched.txt");
      writeFileSync(join(directory, "shared.txt"), "trunk version\n");
      yield* git(directory, "commit", "-qam", "trunk deletes and edits");

      const found = yield* branches(directory);
      const byName = (name: string) => found.find((entry) => entry.branch === name);

      // A branch patching what the trunk deleted is a modify/delete conflict,
      // which is a different problem from a content conflict: the trunk's own
      // refactor decided the file was gone.
      expect(byName("foreman/ts-stale-del")).toEqual({
        branch: "foreman/ts-stale-del",
        merged: false,
        empty: false,
        stale: { paths: ["touched.txt"], modifyDelete: true },
        tip: expect.stringMatching(/^[0-9a-f]{40}$/),
      });
      expect(byName("foreman/ts-stale-con")).toEqual({
        branch: "foreman/ts-stale-con",
        merged: false,
        empty: false,
        stale: { paths: ["shared.txt"], modifyDelete: false },
        tip: expect.stringMatching(/^[0-9a-f]{40}$/),
      });
      // A branch the trunk has not moved past still merges, and so reads as
      // not stale rather than as anything worse.
      expect(byName("foreman/ts-aaaaaa")?.stale).toBeUndefined();
    }),
  );

  it.effect("reads a branch's tip as the commit id git names", () =>
    Effect.gen(function* () {
      const expected = yield* git(directory, "rev-parse", "foreman/ts-aaaaaa");

      expect(
        yield* Repository.use((repository) => repository.tip(directory, "foreman/ts-aaaaaa")),
      ).toBe(expected);
      expect(
        yield* Repository.use((repository) => repository.tip(directory, "foreman/ts-nowhere")),
      ).toBeUndefined();
    }),
  );

  it.effect(
    "copies a submitted commit to its task branch, and moves it once no worktree has it out",
    () =>
      Effect.gen(function* () {
        const here = yield* checkoutIn("foreman-submit-");
        const worktree = join(here, "..", "review");
        const task = "foreman/ts-submitted";
        const commitOn = (name: string) =>
          Effect.gen(function* () {
            writeFileSync(join(here, name), `${name}\n`);
            yield* git(here, "add", name);
            yield* git(here, "commit", "-qm", name);
            return yield* git(here, "rev-parse", "HEAD");
          });
        const submitBranch = (commit: string, replace: boolean) =>
          Repository.use((repository) =>
            repository.submitBranch(here, task, commit, "main", replace),
          );
        yield* git(here, "init", "-q", "-b", "main");
        yield* commitOn("start");
        yield* git(here, "switch", "-qc", "patch");
        const first = yield* commitOn("first");
        yield* git(here, "switch", "-q", "main");

        yield* submitBranch(first, false);
        expect(yield* git(here, "rev-parse", task)).toBe(first);
        expect(yield* git(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("main");
        expect(yield* git(here, "rev-parse", "patch")).toBe(first);

        yield* git(here, "worktree", "add", "-q", worktree, task);
        yield* git(here, "switch", "-q", "patch");
        const second = yield* commitOn("second");
        yield* git(here, "switch", "-q", "main");
        const refused = yield* Effect.flip(submitBranch(second, true));
        expect(refused.detail).toContain("used by worktree");
        expect(yield* git(here, "rev-parse", task)).toBe(first);

        yield* Repository.use((repository) => repository.removeWorktree(here, worktree));
        yield* submitBranch(second, true);
        expect(yield* git(here, "rev-parse", task)).toBe(second);
        expect(yield* git(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("main");
      }),
  );

  // A caller about to remove a worktree reads this answer; "no work" for a
  // status git could not read would let it delete the work.
  it.effect("fails, instead of answering no work, when a worktree's status cannot be read", () =>
    Effect.gen(function* () {
      const here = yield* checkoutIn("foreman-unreadable-");
      const worktree = join(here, "..", "review");
      const task = "foreman/ts-unreadable";
      yield* git(here, "init", "-q", "-b", "main");
      yield* git(here, "commit", "-q", "--allow-empty", "-m", "start");
      yield* git(here, "worktree", "add", "-q", "-b", task, worktree);
      writeFileSync(join(worktree, "untracked.txt"), "work\n");
      const gitDir = yield* git(worktree, "rev-parse", "--absolute-git-dir");
      writeFileSync(join(gitDir, "index"), "not an index");

      const answer = yield* Effect.result(holdsWork(worktree, task));

      expect(answer._tag).toBe("Failure");
      expect(existsSync(join(worktree, "untracked.txt"))).toBe(true);
    }),
  );

  // A check judges one commit of a branch that has not landed, so it must see
  // that commit's tree and leave the operator's checkout as it was.
  it.effect("checks a branch's commit in the proving ground, against where it was cut", () =>
    Effect.gen(function* () {
      const head = yield* git(directory, "rev-parse", "HEAD");
      const check = (commit: string, command: string) =>
        Repository.use((repository) =>
          repository.check(directory, commit, head, command, groundFor(directory)),
        );
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "checked");
      writeFileSync(join(directory, "checked.txt"), "work\n");
      yield* git(directory, "add", "checked.txt");
      yield* git(directory, "commit", "-qm", "checked work");
      const tip = yield* git(directory, "rev-parse", "HEAD");
      yield* git(directory, "checkout", "-q", base);
      const seen = join(tmpdir(), `foreman-check-${process.pid}.txt`);

      expect(yield* check(tip, `pwd > ${seen}; test -f checked.txt`)).toEqual({
        _tag: "Passed",
        verified: true,
      });
      expect(readFileSync(seen, "utf8").trim()).not.toBe(directory);
      expect(yield* check(tip, "test ! -f checked.txt")).toMatchObject({ _tag: "Failed" });
      // Red where the branch was cut as well: the branch is not the cause.
      expect(yield* check(tip, "false")).toEqual({ _tag: "Passed", verified: false });

      expect(yield* git(directory, "rev-parse", "HEAD")).toBe(head);
      expect(existsSync(join(directory, "checked.txt"))).toBe(false);
      rmSync(seen, { force: true });
    }),
  );

  // A check that runs inside the heavy queue's slot must tell a heavy call
  // inside it so, or a gate that calls its test suite would wait on itself.
  it.effect("a check run with a launch gets its environment and its wrapped argv", () =>
    Effect.gen(function* () {
      const head = yield* git(directory, "rev-parse", "HEAD");
      const wrapped: Array<ReadonlyArray<string>> = [];
      const launch = {
        env: { FOREMAN_HEAVY_HELD: "1" },
        wrap: (argv: ReadonlyArray<string>) => {
          wrapped.push(argv);
          return argv;
        },
      };
      const result = yield* Repository.use((repository) =>
        repository.check(
          directory,
          head,
          head,
          'test "$FOREMAN_HEAVY_HELD" = 1',
          groundFor(directory),
          launch,
        ),
      );
      expect(result).toEqual({ _tag: "Passed", verified: true });
      expect(wrapped).toEqual([["sh", "-c", 'test "$FOREMAN_HEAVY_HELD" = 1']]);
    }),
  );

  it.effect("deletes a merged branch and refuses one holding the only copy", () =>
    Effect.gen(function* () {
      expect(yield* remove(directory, "foreman/ts-bbbbbb")).toBe(true);
      expect(yield* remove(directory, "foreman/ts-cccccc")).toBe(true);
      // git itself is the guard: --delete refuses commits the checkout lacks.
      expect(yield* remove(directory, "foreman/ts-aaaaaa")).toBe(false);

      const remaining = (yield* gitAnswer(directory, ["branch", "--format=%(refname:short)"]))
        .stdout;
      expect(remaining).toContain("foreman/ts-aaaaaa");
      expect(remaining).toContain("mine");
      expect(remaining).not.toContain("foreman/ts-bbbbbb");
    }),
  );

  it.effect("aborts a conflicting merge", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      yield* git(directory, "checkout", "-qb", "conflicting");
      writeFileSync(join(directory, "tracked.txt"), "branch change\n");
      yield* git(directory, "commit", "-qam", "branch conflict");
      yield* git(directory, "checkout", "-q", base);
      writeFileSync(join(directory, "tracked.txt"), "target change\n");
      yield* git(directory, "commit", "-qam", "target conflict");

      expect(yield* merge(directory, "conflicting")).toMatchObject({ _tag: "Rejected" });
      expect(yield* isFree(directory)).toEqual(clean);
      expect(
        (yield* gitAnswer(directory, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).exitCode,
      ).not.toBe(0);
    }),
  );

  // Its own checkout: this is the opposite question to the one every test above
  // asks, and it must not read the untracked files they leave lying around.
  it.effect("counts an untracked file in a worktree as work worth keeping", () =>
    Effect.gen(function* () {
      const worktree = yield* scratch("foreman-worktree-");
      yield* git(worktree, "init", "-q");
      writeFileSync(join(worktree, "tracked.txt"), "committed\n");
      yield* git(worktree, "add", "tracked.txt");
      yield* git(worktree, "commit", "-qm", "initial");
      const branch = yield* git(worktree, "symbolic-ref", "--short", "HEAD");

      expect(yield* holdsWork(worktree, branch)).toBe(false);

      // A new file is the most common thing an author makes and the one git says
      // least about. isFree deliberately ignores it; here it is the whole point.
      writeFileSync(join(worktree, "new-test.ts"), "expect(1).toBe(1)\n");
      expect(yield* holdsWork(worktree, branch)).toBe(true);
      expect(yield* isFree(worktree)).toEqual(clean);

      rmSync(join(worktree, "new-test.ts"));
      writeFileSync(join(worktree, "tracked.txt"), "half an edit\n");
      expect(yield* holdsWork(worktree, branch)).toBe(true);
      // A main checkout off the task's branch holds the operator's edits, not the task's.
      expect(yield* holdsWork(worktree, "foreman/ts-elsewhere")).toBe(false);
    }),
  );

  // The branch to land on is the one HEAD names. A detached HEAD names none,
  // and git merges into it anyway: the commits land, the operator's branch
  // stays behind, and the sweep then deletes the only ref that reached them.
  it.effect("holds a checkout whose HEAD is not on a branch", () =>
    Effect.gen(function* () {
      const base = yield* git(directory, "branch", "--show-current");
      expect(yield* isFree(directory)).toEqual(clean);

      yield* git(directory, "checkout", "-q", "--detach", "HEAD");
      expect(yield* isFree(directory)).toEqual(detached);

      yield* git(directory, "checkout", "-q", base);
      expect(yield* isFree(directory)).toEqual(clean);
    }),
  );
});

// A branch can declare what the tree needs installed, such as a new package
// and its dependencies. Verification judges the merged tree, so the setup
// script has to run on that tree, not only on the base it was proved against.
// The operator's checkout takes the same files after apply. Serve installs it
// before restarting; landing verification remains in the proving ground.
layer(services, { excludeTestServices: true })(
  "Repository landing a branch that changes what setup installs",
  (it) => {
    it.effect("verifies the merged tree with the merged tree's setup", () =>
      Effect.gen(function* () {
        const here = yield* checkoutIn("foreman-merged-setup-");
        yield* git(here, "init", "-q", "-b", "trunk");
        yield* git(here, "config", "branch.autoSetupMerge", "always");
        mkdirSync(join(here, "scripts"), { recursive: true });
        // Stands in for `bun install`: it installs what the tree declares.
        writeFileSync(
          join(here, "scripts", "worktree-setup"),
          "#!/bin/sh\nif [ -f needs.txt ]; then cp needs.txt installed.txt; fi\n",
          { mode: 0o755 },
        );
        yield* git(here, "add", "scripts");
        yield* git(here, "commit", "-qm", "initial");

        yield* git(here, "checkout", "-qb", "adds-a-package");
        writeFileSync(join(here, "needs.txt"), "package\n");
        yield* git(here, "add", "needs.txt");
        yield* git(here, "commit", "-qm", "adds a package");
        yield* git(here, "checkout", "-q", "trunk");

        const verify = "test ! -f needs.txt || cmp -s needs.txt installed.txt";
        expect(yield* merge(here, "adds-a-package", verify)).toMatchObject({
          _tag: "Merged",
          verified: true,
        });
      }),
    );
  },
);

// The setup script is how a project says what a bare worktree is missing.
// Foreman runs it and reports; it never guesses the command, because the
// project is what knows how to build itself.
const fresh = mkdtempSync(join(tmpdir(), "foreman-setup-"));
afterAll(() => rmSync(fresh, { recursive: true, force: true }));

layer(services, { excludeTestServices: true })("Repository.setup", (it) => {
  const script = join(fresh, "scripts", "worktree-setup");
  const write = (body: string) => writeFileSync(script, body, { mode: 0o755 });

  it.effect("says nothing when the project keeps no script", () =>
    Effect.gen(function* () {
      expect(yield* setup(fresh)).toBeUndefined();
    }),
  );

  it.effect("runs the script from the worktree it is setting up", () =>
    Effect.gen(function* () {
      mkdirSync(join(fresh, "scripts"), { recursive: true });
      write("#!/bin/sh\npwd > ran.txt\n");

      expect(yield* setup(fresh)).toMatchObject({ passed: true });
      expect(readFileSync(join(fresh, "ran.txt"), "utf8").trim()).toBe(fresh);
    }),
  );

  // A worktree that cannot build is not the task's fault, so the output has to
  // survive: it is the only evidence of why the dispatch did not happen.
  it.effect("reports a failing script with its output", () =>
    Effect.gen(function* () {
      write("#!/bin/sh\necho 'no zig toolchain' >&2\nexit 1\n");

      const result = yield* setup(fresh);
      expect(result).toMatchObject({ passed: false });
      expect(result?.output).toContain("no zig toolchain");
    }),
  );
});

// A task's worktree is the durable record of its work once nothing runs in it,
// so making, finding and removing one is asked of git itself.
const project = mkdtempSync(join(tmpdir(), "foreman-worktrees-"));
afterAll(() =>
  [project, `${project}.tasks`].forEach((path) => rmSync(path, { recursive: true, force: true })),
);

layer(services, { excludeTestServices: true })("Repository worktrees", (it) => {
  const branch = "foreman/ts-1";
  // Nested under a directory that does not exist, like the real
  // ~/.herdr/worktrees/<repo>/foreman-<task>.
  const path = `${project}.tasks/proj/ts-1`;
  const worktrees = () => Repository.use((repository) => repository.worktrees(project));

  it.effect("cuts a new branch from HEAD into a worktree, and finds it again", () =>
    Effect.gen(function* () {
      yield* git(project, "init", "-q");
      yield* git(project, "commit", "-q", "--allow-empty", "-m", "initial");
      yield* Repository.use((repository) =>
        repository.addWorktree(project, branch, path, undefined),
      );

      expect(yield* worktrees()).toContainEqual({ path, branch, prunable: false });
    }),
  );

  it.effect("checks out a branch that already exists, keeping its commits", () =>
    Effect.gen(function* () {
      yield* git(path, "commit", "-q", "--allow-empty", "-m", "work");
      yield* Repository.use((repository) => repository.removeWorktree(project, path));
      expect((yield* worktrees()).map((worktree) => worktree.path)).not.toContain(path);

      yield* Repository.use((repository) =>
        repository.addWorktree(project, branch, path, undefined),
      );
      expect(yield* git(path, "log", "-1", "--format=%s")).toBe("work");
    }),
  );

  it.effect("makes a worktree again where its directory was deleted by hand", () =>
    Effect.gen(function* () {
      rmSync(path, { recursive: true, force: true });
      expect(yield* worktrees()).toContainEqual({ path, branch, prunable: true });

      yield* Repository.use((repository) =>
        repository.addWorktree(project, branch, path, undefined),
      );
      expect(yield* worktrees()).toContainEqual({ path, branch, prunable: false });
    }),
  );

  it.effect("puts a worktree left detached back on its branch", () =>
    Effect.gen(function* () {
      yield* git(path, "switch", "-q", "--detach");
      expect(yield* worktrees()).toContainEqual({ path, branch: undefined, prunable: false });

      yield* Repository.use((repository) => repository.restoreBranch(path, branch));
      expect(yield* worktrees()).toContainEqual({ path, branch, prunable: false });
    }),
  );

  it.effect("refuses to switch away from commits the branch does not have", () =>
    Effect.gen(function* () {
      yield* git(path, "switch", "-q", "--detach");
      yield* git(path, "commit", "-q", "--allow-empty", "-m", "stray");

      const refused = yield* Repository.use((repository) =>
        repository.restoreBranch(path, branch),
      ).pipe(Effect.flip);
      expect(refused.detail).toContain("holds commits");
      // Still detached on the stray commit, so nothing was lost.
      expect(yield* git(path, "log", "-1", "--format=%s")).toBe("stray");
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository's git", (it) => {
  // A host process gives git no identity of its own: the operator's comes from
  // the environment foreman runs in, ~/.gitconfig or GIT_* variables.
  it.effect("commits a landing as the identity foreman's own environment names", () =>
    Effect.gen(function* () {
      const here = yield* checkoutIn("foreman-identity-");
      const identity = {
        GIT_AUTHOR_NAME: "operator",
        GIT_AUTHOR_EMAIL: "operator@test",
        GIT_COMMITTER_NAME: "operator",
        GIT_COMMITTER_EMAIL: "operator@test",
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = Object.fromEntries(
            Object.keys(identity).map((key) => [key, process.env[key]]),
          );
          Object.assign(process.env, identity);
          return saved;
        }),
        (saved) =>
          Effect.sync(() => {
            for (const [key, value] of Object.entries(saved)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }),
      );
      yield* git(here, "init", "-q", "-b", "main");
      yield* git(here, "config", "branch.autoSetupMerge", "always");
      writeFileSync(join(here, "a.txt"), "a\n");
      yield* git(here, "add", "a.txt");
      yield* git(here, "commit", "-qm", "initial");
      yield* git(here, "checkout", "-qb", "work");
      writeFileSync(join(here, "b.txt"), "b\n");
      yield* git(here, "add", "b.txt");
      yield* git(here, "commit", "-qm", "work");
      yield* git(here, "checkout", "-q", "main");

      expect(yield* merge(here, "work")).toMatchObject({ _tag: "Merged", verified: false });
      expect(yield* git(here, "log", "-1", "--format=%ce")).toBe("operator@test");
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository in branch mode", (it) => {
  const task = "foreman/ts-branch";

  /** A fresh checkout on `trunk` with one commit, and a git runner for it. */
  const checkout = () =>
    Effect.gen(function* () {
      const here = yield* checkoutIn("foreman-branch-mode-");
      yield* git(here, "init", "-q", "-b", "trunk");
      yield* git(here, "config", "branch.autoSetupMerge", "always");
      writeFileSync(join(here, "a.txt"), "a\n");
      yield* git(here, "add", "a.txt");
      yield* git(here, "commit", "-qm", "initial");
      const head = () => git(here, "symbolic-ref", "--short", "HEAD");
      return { here, head };
    });

  const ofCheckout = (here: string) => ({
    checkoutBranch: () =>
      Repository.use((repository) => repository.checkoutBranch(here, task, undefined)),
    isFree: () => Repository.use((repository) => repository.isFree(here)),
    changes: () => Repository.use((repository) => repository.changes(here)),
    base: () => Repository.use((repository) => repository.base(here, task)),
    branches: () => Repository.use((repository) => repository.branches(here)),
    // Lands by the commit id the reviewer read, as the dispatcher does.
    merge: () =>
      Repository.use((repository) =>
        Effect.gen(function* () {
          const commit = yield* repository.tip(here, task);
          if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
          return yield* landOne(
            repository,
            here,
            task,
            commit,
            undefined,
            `${here}.grounds/verify`,
            `Merge ${task}`,
            "merge",
          );
        }),
      ),
  });

  it.effect(
    "an untracked file makes the checkout dirty without holding it, and the branch switch refuses the checkout with a reason",
    () =>
      Effect.gen(function* () {
        const { here, head } = yield* checkout();
        const repo = ofCheckout(here);
        writeFileSync(join(here, "notes.md"), "operator's\n");
        expect(yield* repo.isFree()).toEqual(clean);
        expect(yield* repo.changes()).toEqual(["notes.md"]);
        expect((yield* Effect.flip(repo.checkoutBranch())).message).toMatch(/uncommitted changes/);
        expect(yield* head()).toBe("trunk");
      }),
  );

  it.effect(
    "the task branch holds the project busy, reads as work, and lands back onto the operator's branch",
    () =>
      Effect.gen(function* () {
        const { here, head } = yield* checkout();
        const repo = ofCheckout(here);
        const fork = yield* git(here, "rev-parse", "HEAD");
        yield* repo.checkoutBranch();
        expect(yield* head()).toBe(task);
        expect(yield* repo.isFree()).toEqual({
          _tag: "Held",
          reason: "busy",
          branch: task,
          detail: `${task} is checked out here; other work waits until its task lands or ends`,
        });

        writeFileSync(join(here, "b.txt"), "b\n");
        yield* git(here, "add", "b.txt");
        yield* git(here, "commit", "-qm", "work");

        // HEAD is the task's own work; the trunk is its upstream.
        expect(yield* repo.base()).toBe(fork);
        expect(yield* repo.branches()).toEqual([
          {
            branch: task,
            tip: yield* git(here, "rev-parse", "HEAD"),
            merged: false,
            empty: false,
            stale: undefined,
          },
        ]);

        expect(yield* repo.merge()).toMatchObject({ _tag: "Merged", verified: false });
        expect(yield* head()).toBe("trunk");
        expect(yield* repo.isFree()).toEqual(clean);
        expect(yield* git(here, "log", "-1", "--format=%s")).toBe(`Merge ${task}`);
      }),
  );

  it.effect("names a checked-out task branch with no upstream in the project hold", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout();
      const repo = ofCheckout(here);
      yield* repo.checkoutBranch();
      yield* git(here, "branch", "--unset-upstream", task);

      expect(yield* repo.isFree()).toEqual({
        _tag: "Held",
        reason: "busy",
        branch: task,
        detail: `${task} records no branch it lands on: set one with git branch --set-upstream-to=<branch> ${task}; it is checked out here, so other work waits until it lands or ends`,
      });
      expect(yield* repo.branches()).toMatchObject([
        {
          branch: task,
          targetError: `${task} records no branch it lands on: set one with git branch --set-upstream-to=<branch> ${task}`,
        },
      ]);
    }),
  );

  it.effect("a landing holds while the task branch has uncommitted edits, and stays on it", () =>
    Effect.gen(function* () {
      const { here, head } = yield* checkout();
      const repo = ofCheckout(here);
      yield* repo.checkoutBranch();
      writeFileSync(join(here, "b.txt"), "b\n");
      yield* git(here, "add", "b.txt");
      yield* git(here, "commit", "-qm", "work");
      writeFileSync(join(here, "left.txt"), "leftover\n");
      expect(yield* repo.merge()).toMatchObject({ _tag: "Held", reason: "dirty" });
      expect(yield* head()).toBe(task);
    }),
  );
});

layer(services, { excludeTestServices: true })(
  "Repository in branch mode, after the task's run",
  (it) => {
    const task = "foreman/ts-after";

    const checkout = () =>
      Effect.gen(function* () {
        const here = yield* checkoutIn("foreman-branch-after-");
        yield* git(here, "init", "-q", "-b", "trunk");
        yield* git(here, "config", "branch.autoSetupMerge", "always");
        writeFileSync(join(here, "a.txt"), "a\n");
        yield* git(here, "add", "a.txt");
        yield* git(here, "commit", "-qm", "initial");
        yield* Repository.use((repository) => repository.checkoutBranch(here, task, undefined));
        writeFileSync(join(here, "b.txt"), "b\n");
        yield* git(here, "add", "b.txt");
        yield* git(here, "commit", "-qm", "work");
        const head = () => git(here, "symbolic-ref", "--short", "HEAD");
        const tip = (ref: string) => git(here, "rev-parse", ref);
        return { here, head, tip };
      });
    const leave = (here: string) =>
      Repository.use((repository) => repository.leaveBranch(here, task));

    it.effect("ending the task puts the operator's branch back and keeps the task's commits", () =>
      Effect.gen(function* () {
        const { here, head, tip } = yield* checkout();
        const work = yield* tip(task);
        expect(yield* leave(here)).toBe("left");
        expect(yield* head()).toBe("trunk");
        expect(yield* tip(task)).toBe(work);
        expect(yield* Repository.use((repository) => repository.isFree(here))).toEqual(clean);
        // Leaving is idempotent: a checkout on another branch is left alone.
        expect(yield* leave(here)).toBe("elsewhere");
      }),
    );

    it.effect("ending the task with uncommitted edits stays on its branch, still busy", () =>
      Effect.gen(function* () {
        const { here, head } = yield* checkout();
        writeFileSync(join(here, "half.txt"), "half\n");
        expect(yield* leave(here)).toBe("dirty");
        expect(yield* head()).toBe(task);
        expect(yield* Repository.use((repository) => repository.isFree(here))).toMatchObject({
          reason: "busy",
          branch: task,
        });
      }),
    );

    it.effect(
      "a landing that breaks the project leaves the operator's branch out, and the next author resumes the branch",
      () =>
        Effect.gen(function* () {
          const { here, head, tip } = yield* checkout();
          const work = yield* tip(task);
          expect(
            yield* Repository.use((repository) =>
              landOne(
                repository,
                here,
                task,
                work,
                "test ! -f b.txt",
                `${here}.grounds/verify`,
                "Merge",
                "merge",
              ),
            ),
          ).toMatchObject({ _tag: "Broke" });
          expect(yield* head()).toBe("trunk");

          yield* Repository.use((repository) => repository.checkoutBranch(here, task, undefined));
          expect(yield* head()).toBe(task);
          expect(yield* tip("HEAD")).toBe(work);
          expect(yield* tip(`${task}@{upstream}`)).toBe(yield* tip("trunk"));
        }),
    );

    it.effect("foreman never commits in the checkout once it is off the task's branch", () =>
      Effect.gen(function* () {
        const { here, head, tip } = yield* checkout();
        yield* leave(here);
        writeFileSync(join(here, "operator.txt"), "mine\n");
        const before = yield* tip("trunk");
        expect(yield* Repository.use((repository) => repository.holdsWork(here, task))).toBe(false);
        expect(
          (yield* Effect.flip(
            Repository.use((repository) => repository.commitWork(here, task, "WIP")),
          )).message,
        ).toMatch(/not on foreman\/ts-after/);
        expect(yield* head()).toBe("trunk");
        expect(yield* tip("trunk")).toBe(before);
      }),
    );
  },
);

layer(services, { excludeTestServices: true })(
  "Repository.remove on a branch with a worktree",
  (it) => {
    const branch = "foreman/ts-1";

    // A branch merged into the checkout whose worktree is still registered, with
    // a gitignored directory in it the way a bun install leaves one.
    const merged = Effect.gen(function* () {
      const root = yield* scratch("foreman-remove-");
      const checkout = join(root, "checkout");
      const worktree = join(root, "tasks", "ts-1");
      mkdirSync(checkout, { recursive: true });
      yield* git(checkout, "init", "-q");
      writeFileSync(join(checkout, ".gitignore"), "node_modules/\n");
      writeFileSync(join(checkout, "tracked.txt"), "tracked\n");
      yield* git(checkout, "add", ".");
      yield* git(checkout, "commit", "-q", "-m", "base");
      yield* Repository.use((repository) =>
        repository.addWorktree(checkout, branch, worktree, undefined),
      );
      writeFileSync(join(worktree, "work.txt"), "work\n");
      yield* git(worktree, "add", "work.txt");
      yield* git(worktree, "commit", "-q", "-m", "work");
      mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "x\n");
      yield* git(checkout, "merge", "-q", "--no-ff", branch, "-m", "merge");

      const branchExists = gitAnswer(checkout, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]).pipe(Effect.map((answer) => answer.exitCode === 0));
      const worktreeExists = Repository.use((repository) => repository.worktrees(checkout)).pipe(
        Effect.map((all) => all.some((entry) => entry.path === worktree)),
      );
      const remove = Repository.use((repository) => repository.remove(checkout, branch));
      return { worktree, branchExists, worktreeExists, remove };
    });

    it.effect("takes a clean merged worktree down with its branch", () =>
      Effect.gen(function* () {
        const { branchExists, worktreeExists, remove } = yield* merged;
        expect(yield* remove).toBe(true);
        expect(yield* worktreeExists).toBe(false);
        expect(yield* branchExists).toBe(false);
      }),
    );

    it.effect("keeps a merged worktree holding an uncommitted edit", () =>
      Effect.gen(function* () {
        const { worktree, branchExists, worktreeExists, remove } = yield* merged;
        appendFileSync(join(worktree, "tracked.txt"), "edit\n");

        expect(yield* remove).toBe(false);
        expect(yield* worktreeExists).toBe(true);
        expect(yield* branchExists).toBe(true);
      }),
    );

    it.effect("keeps a merged worktree holding an untracked file", () =>
      Effect.gen(function* () {
        const { worktree, branchExists, worktreeExists, remove } = yield* merged;
        writeFileSync(join(worktree, "untracked.txt"), "new\n");

        expect(yield* remove).toBe(false);
        expect(yield* worktreeExists).toBe(true);
        expect(yield* branchExists).toBe(true);
      }),
    );
  },
);

layer(services, { excludeTestServices: true })("Repository landing by fast-forward", (it) => {
  const task = "foreman/ts-ff";

  const checkout = () =>
    Effect.gen(function* () {
      const here = yield* checkoutIn("foreman-ff-");
      yield* git(here, "init", "-q", "-b", "trunk");
      yield* git(here, "config", "branch.autoSetupMerge", "always");
      writeFileSync(join(here, "a.txt"), "a\n");
      yield* git(here, "add", "a.txt");
      yield* git(here, "commit", "-qm", "initial");
      yield* git(here, "branch", task);
      return { here };
    });

  const land = (here: string) =>
    Repository.use((repository) =>
      Effect.gen(function* () {
        const commit = yield* repository.tip(here, task);
        if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
        return yield* landOne(
          repository,
          here,
          task,
          commit,
          undefined,
          `${here}.grounds/verify`,
          `Merge ${task}`,
          "fast-forward",
        );
      }),
    );
  const branchOf = (here: string) =>
    Repository.use((repository) => repository.branches(here)).pipe(
      Effect.map((all) => all.find((entry) => entry.branch === task)),
    );

  it.effect("puts the approved commit itself on the trunk, with no merge commit", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout();
      yield* git(here, "checkout", "-q", task);
      writeFileSync(join(here, "b.txt"), "b\n");
      yield* git(here, "add", "b.txt");
      yield* git(here, "commit", "-qm", "work");
      yield* git(here, "checkout", "-q", "trunk");
      const work = yield* git(here, "rev-parse", task);
      expect(yield* branchOf(here)).toMatchObject({ merged: false, empty: false });

      expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
      expect(yield* git(here, "rev-parse", "HEAD")).toBe(work);
      // The branch that landed by fast-forward holds work, though its tip sits
      // on the trunk's first-parent line.
      expect(yield* branchOf(here)).toMatchObject({ merged: true, empty: false });
    }),
  );

  it.effect("a fast-forward-landed branch whose reflog is gone still reads as work", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout();
      yield* git(here, "checkout", "-q", task);
      writeFileSync(join(here, "b.txt"), "b\n");
      yield* git(here, "add", "b.txt");
      yield* git(here, "commit", "-qm", "work");
      yield* git(here, "checkout", "-q", "trunk");
      expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
      rmSync(join(here, ".git", "logs", "refs", "heads", "foreman"), {
        recursive: true,
        force: true,
      });
      expect(yield* git(here, "reflog", "show", `refs/heads/${task}`, "--")).toBe("");

      // With no record of where the branch was created, nothing proves it is empty.
      expect(yield* git(here, "rev-parse", "HEAD")).toBe(yield* git(here, "rev-parse", task));
      expect(yield* branchOf(here)).toMatchObject({ merged: true, empty: false });
    }),
  );

  it.effect("refuses a branch the trunk moved past, and moves nothing", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout();
      yield* git(here, "checkout", "-q", task);
      writeFileSync(join(here, "b.txt"), "b\n");
      yield* git(here, "add", "b.txt");
      yield* git(here, "commit", "-qm", "work");
      yield* git(here, "checkout", "-q", "trunk");
      writeFileSync(join(here, "c.txt"), "c\n");
      yield* git(here, "add", "c.txt");
      yield* git(here, "commit", "-qm", "trunk moved");
      const before = yield* git(here, "rev-parse", "HEAD");

      expect(yield* land(here)).toMatchObject({ _tag: "Rejected" });
      expect(yield* git(here, "rev-parse", "HEAD")).toBe(before);
    }),
  );

  it.effect("reads a branch nobody committed to as empty, though the trunk moved on", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout();
      writeFileSync(join(here, "c.txt"), "c\n");
      yield* git(here, "add", "c.txt");
      yield* git(here, "commit", "-qm", "trunk moved");
      expect(yield* branchOf(here)).toMatchObject({ merged: true, empty: true });
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository against a remote", (it) => {
  const task = "foreman/ts-pr";

  // A checkout whose `origin` is a bare repository on this machine, with the
  // task's branch checked out in a worktree as the fleet makes it.
  const remote = () =>
    Effect.gen(function* () {
      const root = yield* scratch("foreman-remote-");
      const origin = join(root, "origin.git");
      const here = join(root, "checkout");
      const tree = join(root, "worktree");
      yield* git(root, "init", "-q", "--bare", "-b", "trunk", origin);
      yield* git(root, "init", "-q", "-b", "trunk", here);
      yield* git(here, "config", "branch.autoSetupMerge", "always");
      writeFileSync(join(here, "a.txt"), "a\n");
      yield* git(here, "add", "a.txt");
      yield* git(here, "commit", "-qm", "initial");
      yield* git(here, "remote", "add", "origin", origin);
      yield* git(here, "push", "-q", "origin", "trunk");
      yield* git(here, "worktree", "add", "-q", "-b", task, tree);
      writeFileSync(join(tree, "b.txt"), "b\n");
      yield* git(tree, "add", "b.txt");
      yield* git(tree, "commit", "-qm", "work");
      return { root, origin, here, tree };
    });

  it.effect("push puts the commit on the remote branch, and a repeat changes nothing", () =>
    Effect.gen(function* () {
      const { origin, here } = yield* remote();
      const work = yield* git(here, "rev-parse", task);

      yield* Repository.use((repository) => repository.push(here, work, task));
      yield* Repository.use((repository) => repository.push(here, work, task));

      expect(yield* git(origin, "rev-parse", task)).toBe(work);
    }),
  );

  it.effect("push to a named remote puts the branch there and leaves origin alone", () =>
    Effect.gen(function* () {
      const { root, origin, here } = yield* remote();
      const forge = join(root, "forge.git");
      yield* git(root, "init", "-q", "--bare", forge);
      yield* git(here, "remote", "add", "forge", forge);
      const work = yield* git(here, "rev-parse", task);

      yield* Repository.use((repository) => repository.push(here, work, task, "forge"));

      expect(yield* git(forge, "rev-parse", task)).toBe(work);
      expect(yield* git(origin, "branch", "--list", task)).toBe("");
    }),
  );

  it.effect(
    "pushUrls lists where pushes go, not the fetch URL, and every push URL of the remote",
    () =>
      Effect.gen(function* () {
        const { here } = yield* remote();
        yield* git(here, "remote", "add", "forge", "ssh://forge.example.net/r.git");
        yield* git(here, "config", "remote.forge.pushurl", "https://github.com/o/r.git");
        yield* git(here, "config", "--add", "remote.forge.pushurl", "https://codeberg.org/o/r.git");

        expect(yield* Repository.use((repository) => repository.pushUrls(here, "forge"))).toEqual([
          "https://github.com/o/r.git",
          "https://codeberg.org/o/r.git",
        ]);
      }),
  );

  it.effect("pushUrls follows a pushInsteadOf rewrite to the public URL it sends to", () =>
    Effect.gen(function* () {
      const { here } = yield* remote();
      yield* git(here, "remote", "add", "forge", "ssh://forge.example.net/r.git");
      yield* git(
        here,
        "config",
        "url.https://github.com/o/.pushInsteadOf",
        "ssh://forge.example.net/",
      );

      expect(yield* Repository.use((repository) => repository.pushUrls(here, "forge"))).toEqual([
        "https://github.com/o/r.git",
      ]);
    }),
  );

  it.effect("pushUrls is undefined for a remote the checkout does not have", () =>
    Effect.gen(function* () {
      const { here } = yield* remote();
      expect(
        yield* Repository.use((repository) => repository.pushUrls(here, "forge")),
      ).toBeUndefined();
    }),
  );

  it.effect("fetchBranch fast-forwards the worktree that has the branch out", () =>
    Effect.gen(function* () {
      const { root, origin, here, tree } = yield* remote();
      yield* git(tree, "push", "-q", "origin", task);
      // Somebody else adds a commit to the PR on the remote.
      const other = join(root, "other");
      yield* git(root, "clone", "-q", "-b", task, origin, other);
      writeFileSync(join(other, "c.txt"), "c\n");
      yield* git(other, "add", "c.txt");
      yield* git(other, "commit", "-qm", "theirs");
      yield* git(other, "push", "-q", "origin", task);
      const theirs = yield* git(other, "rev-parse", "HEAD");

      expect(yield* Repository.use((repository) => repository.fetchBranch(here, task))).toBe(
        "Updated",
      );
      expect(yield* git(here, "rev-parse", task)).toBe(theirs);
      expect(yield* git(tree, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("fetchBranch leaves a branch alone when the remote one was rewritten", () =>
    Effect.gen(function* () {
      const { root, origin, here, tree } = yield* remote();
      yield* git(tree, "push", "-q", "origin", task);
      const ours = yield* git(here, "rev-parse", task);
      const other = join(root, "other");
      yield* git(root, "clone", "-q", "-b", task, origin, other);
      yield* git(other, "reset", "-q", "--hard", "HEAD~1");
      writeFileSync(join(other, "d.txt"), "d\n");
      yield* git(other, "add", "d.txt");
      yield* git(other, "commit", "-qm", "rewritten");
      yield* git(other, "push", "-q", "--force", "origin", task);

      expect(yield* Repository.use((repository) => repository.fetchBranch(here, task))).toBe(
        "Diverged",
      );
      expect(yield* git(here, "rev-parse", task)).toBe(ours);
    }),
  );

  it.effect("trunkBranch names the branch a pull request merges into", () =>
    Effect.gen(function* () {
      const { here } = yield* remote();
      expect(yield* Repository.use((repository) => repository.trunkBranch(here, task))).toBe(
        "trunk",
      );
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository landing onto a named branch", (it) => {
  const task = "foreman/ts-onto";

  // The operator's checkout has `trunk` out; `develop` is ahead of it and out
  // nowhere. The task's branch is cut for `develop` in a worktree.
  const checkout = (onto: string | undefined) =>
    Effect.gen(function* () {
      const root = yield* scratch("foreman-onto-");
      const here = join(root, "checkout");
      const tree = join(root, "worktree");
      yield* git(root, "init", "-q", "-b", "trunk", here);
      writeFileSync(join(here, "a.txt"), "a\n");
      yield* git(here, "add", "a.txt");
      yield* git(here, "commit", "-qm", "initial");
      yield* git(here, "checkout", "-q", "-b", "develop");
      writeFileSync(join(here, "dev.txt"), "dev\n");
      yield* git(here, "add", "dev.txt");
      yield* git(here, "commit", "-qm", "develop");
      yield* git(here, "checkout", "-q", "trunk");
      yield* Repository.use((repository) => repository.addWorktree(here, task, tree, onto));
      writeFileSync(join(tree, "b.txt"), "b\n");
      yield* git(tree, "add", "b.txt");
      yield* git(tree, "commit", "-qm", "work");
      return { root, here, tree };
    });

  const land = (here: string, verify?: string) =>
    Repository.use((repository) =>
      Effect.gen(function* () {
        const commit = yield* repository.tip(here, task);
        if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
        return yield* landOne(
          repository,
          here,
          task,
          commit,
          verify,
          `${here}.grounds/verify`,
          `Merge ${task}`,
          "merge",
        );
      }),
    );
  const branchOf = (here: string) =>
    Repository.use((repository) => repository.branches(here)).pipe(
      Effect.map((all) => all.find((entry) => entry.branch === task)),
    );

  it.effect(
    "cuts the branch from the tip of onto, and reads onto as its trunk and its pull request's base",
    () =>
      Effect.gen(function* () {
        const { here } = yield* checkout("develop");
        const develop = yield* git(here, "rev-parse", "develop");
        expect(yield* git(here, "rev-parse", `${task}~1`)).toBe(develop);
        expect(yield* git(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("develop");
        expect(yield* Repository.use((repository) => repository.base(here, task))).toBe(develop);
        expect(yield* Repository.use((repository) => repository.trunkBranch(here, task))).toBe(
          "develop",
        );
      }),
  );

  it.effect(
    "lands onto a branch no checkout has out: moves the ref, leaves the checkout and its uncommitted work alone",
    () =>
      Effect.gen(function* () {
        const { here } = yield* checkout("develop");
        // The operator edits a tracked file and has an untracked copy of the
        // path the branch adds, which a fast-forward of the checkout would refuse.
        writeFileSync(join(here, "a.txt"), "edited\n");
        writeFileSync(join(here, "b.txt"), "the operator's own\n");
        const head = yield* git(here, "rev-parse", "HEAD");
        const status = yield* git(here, "status", "--porcelain");
        const develop = yield* git(here, "rev-parse", "develop");
        const work = yield* git(here, "rev-parse", task);

        expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
        expect(yield* git(here, "rev-parse", "develop^1")).toBe(develop);
        expect(yield* git(here, "rev-parse", "develop^2")).toBe(work);
        expect(yield* git(here, "rev-parse", "HEAD")).toBe(head);
        expect(yield* git(here, "symbolic-ref", "--short", "HEAD")).toBe("trunk");
        expect(yield* git(here, "status", "--porcelain")).toBe(status);
        expect(readFileSync(join(here, "b.txt"), "utf8")).toBe("the operator's own\n");
        // Measured against develop, not against the checkout's trunk.
        expect(yield* branchOf(here)).toMatchObject({ merged: true, empty: false });
        // A second landing finds the commit on develop already.
        expect(yield* land(here)).toEqual({ _tag: "Present" });
        rmSync(`${here}.grounds`, { recursive: true, force: true });
      }),
  );

  it.effect("holds a landing whose target moved while it was proved, and moves nothing", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout("develop");
      const head = yield* git(here, "rev-parse", "HEAD");
      // The verify command moves develop under the landing, as an operator's
      // commit there would.
      const verify = `git update-ref refs/heads/develop HEAD^2`;
      expect(yield* land(here, verify)).toMatchObject({
        _tag: "Held",
        detail: expect.stringContaining("develop moved while"),
      });
      expect(yield* git(here, "rev-parse", "develop")).toBe(yield* git(here, "rev-parse", task));
      expect(yield* git(here, "rev-parse", "HEAD")).toBe(head);
      rmSync(`${here}.grounds`, { recursive: true, force: true });
    }),
  );

  it.effect(
    "lands onto the branch the checkout has out by fast-forwarding the checkout, as before",
    () =>
      Effect.gen(function* () {
        const { here } = yield* checkout("trunk");
        const work = yield* git(here, "rev-parse", task);
        expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
        expect(yield* git(here, "rev-parse", "HEAD^2")).toBe(work);
        expect(readFileSync(join(here, "b.txt"), "utf8")).toBe("b\n");
        expect(yield* git(here, "status", "--porcelain")).toBe("");
        rmSync(`${here}.grounds`, { recursive: true, force: true });
      }),
  );

  it.effect("holds a landing whose target does not exist, and names it", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout("develop");
      yield* git(here, "branch", "-q", "-D", "develop");
      expect(yield* land(here)).toEqual({
        _tag: "Held",
        reason: "noBranch",
        detail: "develop, the branch this project's work lands on, does not exist",
      });
      // Nothing can be measured against a missing target, so the branch reads as work.
      expect(yield* branchOf(here)).toMatchObject({
        merged: false,
        empty: false,
        stale: undefined,
        targetError: "develop, the branch this project's work lands on, does not exist",
      });
    }),
  );

  it.effect("lands onto a branch another worktree has out by fast-forwarding that worktree", () =>
    Effect.gen(function* () {
      const { root, here } = yield* checkout("develop");
      const other = join(root, "develop");
      yield* git(here, "worktree", "add", "-q", other, "develop");
      const work = yield* git(here, "rev-parse", task);
      expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
      expect(yield* git(other, "rev-parse", "HEAD^2")).toBe(work);
      // The worktree's files follow its branch, as a moved ref alone would not do.
      expect(yield* git(other, "status", "--porcelain")).toBe("");
      expect(readFileSync(join(other, "b.txt"), "utf8")).toBe("b\n");
      rmSync(`${here}.grounds`, { recursive: true, force: true });
    }),
  );

  it.effect("pushing the branch keeps onto as the branch it lands on", () =>
    Effect.gen(function* () {
      const { root, here } = yield* checkout("develop");
      const origin = join(root, "origin.git");
      yield* git(root, "init", "-q", "--bare", origin);
      yield* git(here, "remote", "add", "origin", origin);
      yield* Repository.use((repository) =>
        Effect.gen(function* () {
          const commit = yield* repository.tip(here, task);
          if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
          yield* repository.push(here, commit, task);
        }),
      );
      expect(yield* git(origin, "rev-parse", task)).toBe(yield* git(here, "rev-parse", task));
      expect(yield* Repository.use((repository) => repository.trunkBranch(here, task))).toBe(
        "develop",
      );
    }),
  );

  it.effect(
    "cut with no onto, a branch records the branch the checkout had out, and lands there after the checkout moves",
    () =>
      Effect.gen(function* () {
        const { here } = yield* checkout(undefined);
        expect(yield* git(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("trunk");
        const trunk = yield* git(here, "rev-parse", "trunk");
        yield* git(here, "checkout", "-q", "develop");
        const develop = yield* git(here, "rev-parse", "develop");
        expect(yield* land(here)).toMatchObject({ _tag: "Merged", verified: false });
        expect(yield* git(here, "rev-parse", "trunk^1")).toBe(trunk);
        expect(yield* git(here, "rev-parse", "develop")).toBe(develop);
        rmSync(`${here}.grounds`, { recursive: true, force: true });
      }),
  );

  it.effect("a branch that records no target holds its landing, and names the branch", () =>
    Effect.gen(function* () {
      const { here } = yield* checkout("develop");
      yield* git(here, "branch", "--unset-upstream", task);
      const reason = noTarget(task);
      expect(yield* land(here)).toEqual({ _tag: "Held", reason: "noBranch", detail: reason });
      const refused = yield* Repository.use((repository) =>
        repository.trunkBranch(here, task),
      ).pipe(Effect.flip, Effect.provide(Repository.Default));
      expect(refused.detail).toBe(reason);
      // Nothing can be measured against no target, so the branch reads as work.
      expect(yield* branchOf(here)).toMatchObject({
        merged: false,
        empty: false,
        stale: undefined,
        targetError: reason,
      });
    }),
  );

  it.effect(
    "branch-only mode refuses a checkout that does not have the target out, and names both",
    () =>
      Effect.gen(function* () {
        const { here } = yield* checkout("develop");
        const other = "foreman/ts-other";
        const refused = yield* Repository.use((repository) =>
          repository.checkoutBranch(here, other, "develop"),
        ).pipe(Effect.flip, Effect.provide(Repository.Default));
        expect(refused.detail).toBe(
          "work in this checkout lands on develop, but the checkout has trunk out: check develop out",
        );
        expect(yield* git(here, "symbolic-ref", "--short", "HEAD")).toBe("trunk");
      }),
  );
});

layer(services, { excludeTestServices: true })("Repository.catchUp", (it) => {
  const task = "foreman/ts-behind";

  // The operator's checkout has `trunk` out, and the task's worktree is cut
  // from it. `advance` moves trunk on after the cut, as other landings do.
  const behind = () =>
    Effect.gen(function* () {
      const root = yield* scratch("foreman-catchup-");
      const here = join(root, "checkout");
      const tree = join(root, "worktree");
      const commit = (directory: string, file: string, text: string) =>
        Effect.gen(function* () {
          writeFileSync(join(directory, file), text);
          yield* git(directory, "add", file);
          yield* git(directory, "commit", "-qm", `write ${file}`);
        });
      yield* git(root, "init", "-q", "-b", "trunk", here);
      yield* commit(here, "a.txt", "a\n");
      yield* Repository.use((repository) => repository.addWorktree(here, task, tree, undefined));
      const advance = () => commit(here, "trunk.txt", "trunk\n");
      const catchUp = () => Repository.use((repository) => repository.catchUp(tree, task));
      const branchOf = () =>
        branches(here).pipe(Effect.map((all) => all.find((branch) => branch.branch === task)));
      return { root, here, tree, commit, advance, catchUp, branchOf };
    });

  it.effect("leaves a branch that has every trunk commit alone", () =>
    Effect.gen(function* () {
      const { catchUp } = yield* behind();
      expect(yield* catchUp()).toEqual({ _tag: "Current" });
    }),
  );

  it.effect("merges trunk into a branch with work, and the review diff keeps only that work", () =>
    Effect.gen(function* () {
      const { here, tree, commit, advance, catchUp, branchOf } = yield* behind();
      yield* commit(tree, "b.txt", "b\n");
      yield* advance();

      const caught = yield* catchUp();
      expect(caught).toMatchObject({ _tag: "Merged", target: "trunk", behind: 1 });
      expect(yield* git(tree, "log", "-1", "--format=%s")).toBe(`Merge trunk into ${task}`);
      expect(caught._tag === "Merged" && caught.commit).toBe(yield* git(tree, "rev-parse", "HEAD"));
      const base = yield* Repository.use((repository) => repository.base(here, task));
      expect(base).toBe(yield* git(here, "rev-parse", "trunk"));
      expect(yield* git(tree, "diff", "--name-only", base ?? "", "HEAD")).toBe("b.txt");
      expect(yield* branchOf()).toMatchObject({ merged: false, empty: false });
    }),
  );

  it.effect("cuts a branch with no work again at trunk's tip, so it still reads as empty", () =>
    Effect.gen(function* () {
      const { here, tree, advance, catchUp, branchOf } = yield* behind();
      yield* advance();

      expect(yield* catchUp()).toEqual({ _tag: "Recut", target: "trunk", behind: 1 });
      expect(yield* git(tree, "rev-parse", "HEAD")).toBe(yield* git(here, "rev-parse", "trunk"));
      expect(yield* git(tree, "branch", "--show-current")).toBe(task);
      expect(yield* git(tree, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("trunk");
      expect(yield* branchOf()).toMatchObject({ merged: true, empty: true });
    }),
  );

  it.effect("starts no merge that would conflict, and names the paths", () =>
    Effect.gen(function* () {
      const { here, tree, commit, catchUp } = yield* behind();
      yield* commit(tree, "a.txt", "branch\n");
      yield* commit(here, "a.txt", "trunk\n");
      const before = yield* git(tree, "rev-parse", "HEAD");

      expect(yield* catchUp()).toEqual({
        _tag: "Conflicts",
        target: "trunk",
        behind: 1,
        paths: ["a.txt"],
      });
      expect(yield* git(tree, "rev-parse", "HEAD")).toBe(before);
      expect(yield* git(tree, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("backs out a merge a hook refused, and says why", () =>
    Effect.gen(function* () {
      const { here, tree, commit, advance, catchUp } = yield* behind();
      yield* commit(tree, "b.txt", "b\n");
      yield* advance();
      const hook = join(here, ".git", "hooks", "pre-merge-commit");
      writeFileSync(hook, "#!/bin/sh\necho no merges today >&2\nexit 1\n", { mode: 0o755 });
      const before = yield* git(tree, "rev-parse", "HEAD");

      const caught = yield* catchUp();
      expect(caught).toMatchObject({ _tag: "Refused", target: "trunk", behind: 1 });
      expect(caught._tag === "Refused" && caught.detail).toContain("no merges today");
      expect(yield* git(tree, "rev-parse", "HEAD")).toBe(before);
      expect(yield* git(tree, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("merges nothing over uncommitted work", () =>
    Effect.gen(function* () {
      const { tree, commit, advance, catchUp } = yield* behind();
      yield* commit(tree, "b.txt", "b\n");
      writeFileSync(join(tree, "half.txt"), "half done\n");
      yield* advance();
      const before = yield* git(tree, "rev-parse", "HEAD");

      expect(yield* catchUp()).toEqual({ _tag: "Uncommitted", target: "trunk", behind: 1 });
      expect(yield* git(tree, "rev-parse", "HEAD")).toBe(before);
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository.commitsSince", (it) => {
  it.effect("counts what a branch took after a date, by when it took it", () =>
    Effect.gen(function* () {
      const root = yield* scratch("foreman-since-");
      const dated = (date: string, ...args: Array<string>) =>
        gitWith(root, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, ...args);
      yield* git(root, "init", "-q", "-b", "trunk");
      yield* dated("2026-01-01T00:00:00Z", "commit", "-q", "--allow-empty", "-m", "first");
      // An old commit merged late: taken after the date, though written before it.
      yield* dated("2026-01-02T00:00:00Z", "switch", "-q", "-c", "side");
      yield* dated("2026-01-02T00:00:00Z", "commit", "-q", "--allow-empty", "-m", "old work");
      yield* dated("2026-03-01T00:00:00Z", "switch", "-q", "trunk");
      yield* dated("2026-03-01T00:00:00Z", "merge", "-q", "--no-ff", "-m", "late merge", "side");
      const since = (date: string) =>
        Repository.use((repository) => repository.commitsSince(root, "trunk", new Date(date)));

      expect(yield* since("2026-02-01T00:00:00Z")).toBe(2);
      expect(yield* since("2026-04-01T00:00:00Z")).toBe(0);
      expect(yield* since("2025-01-01T00:00:00Z")).toBeUndefined();
      expect(
        yield* Repository.use((repository) => repository.commitsSince(root, "missing", new Date())),
      ).toBeUndefined();
    }),
  );
});

layer(services, { excludeTestServices: true })("detached worktrees", (it) => {
  /** A repository with one commit, and the folder its task worktrees go in, beside it. */
  const detachedFixture = Effect.gen(function* () {
    const root = yield* scratch("foreman-detached-");
    const repo = join(root, "repo");
    const folder = `${repo}.trees`;
    mkdirSync(repo);
    mkdirSync(folder);
    yield* git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    yield* git(repo, "add", "a.txt");
    yield* git(repo, "commit", "-qm", "initial");
    const stray = () =>
      Repository.use((repository) => repository.detachedWorktrees(repo, [folder]));
    const removeIfSpent = (path: string) =>
      Repository.use((repository) => repository.removeIfSpent(repo, path));
    return { repo, folder, stray, removeIfSpent };
  });

  it.effect("lists a worktree with no branch under the folder, and none elsewhere", () =>
    Effect.gen(function* () {
      const { repo, folder, stray } = yield* detachedFixture;
      const tree = join(folder, "ts-done");
      yield* git(repo, "worktree", "add", "--detach", tree);
      yield* git(repo, "worktree", "add", "-b", "foreman/ts-live", join(folder, "ts-live"));
      yield* git(repo, "worktree", "add", "--detach", `${repo}.elsewhere`);

      expect(yield* stray()).toEqual([tree]);
    }),
  );

  it.effect("removes a clean detached worktree whose commit a branch holds", () =>
    Effect.gen(function* () {
      const { repo, folder, stray, removeIfSpent } = yield* detachedFixture;
      const tree = join(folder, "ts-done");
      yield* git(repo, "worktree", "add", "--detach", tree);

      expect(yield* removeIfSpent(tree)).toBe(true);
      expect(yield* stray()).toEqual([]);
    }),
  );

  it.effect("keeps a worktree with uncommitted work, and one whose commit no branch holds", () =>
    Effect.gen(function* () {
      const { repo, folder, stray, removeIfSpent } = yield* detachedFixture;
      const dirty = join(folder, "ts-dirty");
      yield* git(repo, "worktree", "add", "--detach", dirty);
      writeFileSync(join(dirty, "notes.txt"), "unsaved\n");
      const lonely = join(folder, "ts-lonely");
      yield* git(repo, "worktree", "add", "--detach", lonely);
      writeFileSync(join(lonely, "b.txt"), "b\n");
      yield* git(lonely, "add", "b.txt");
      yield* git(lonely, "commit", "-qm", "only here");

      expect(yield* removeIfSpent(dirty)).toBe(false);
      expect(yield* removeIfSpent(lonely)).toBe(false);
      expect((yield* stray()).toSorted()).toEqual([dirty, lonely]);
    }),
  );
});

layer(services, { excludeTestServices: true })("Repository commit tracing", (it) => {
  const trace = () =>
    Effect.gen(function* () {
      const root = yield* scratch("foreman-trace-");
      yield* git(root, "init", "-q", "-b", "main");
      const commit = (file: string, body: string) =>
        Effect.gen(function* () {
          writeFileSync(join(root, file), body);
          yield* git(root, "add", file);
          yield* git(root, "commit", "-qm", `write ${file}`);
          return yield* git(root, "rev-parse", "HEAD");
        });
      return { root, commit };
    });

  it.effect("reads a branch's commits beyond its fork point, each with a patch id", () =>
    Effect.gen(function* () {
      const { root, commit } = yield* trace();
      yield* commit("base.txt", "base\n");
      yield* git(root, "checkout", "-q", "-b", "work");
      const one = yield* commit("one.txt", "one\n");
      const two = yield* commit("two.txt", "two\n");
      const fork = yield* Repository.use((repository) =>
        repository.forkPoint(root, "HEAD", "refs/heads/main"),
      );
      expect(fork).toBe(yield* git(root, "rev-parse", "main"));
      const range = yield* Repository.use((repository) =>
        repository.commitsBetween(root, fork!, "HEAD"),
      );
      expect(range.map((entry) => entry.commit)).toEqual([one, two]);
      expect(range.every((entry) => /^[0-9a-f]{40}$/.test(entry.patchId ?? ""))).toBe(true);
      const alone = yield* Repository.use((repository) => repository.patchIdOf(root, two));
      expect(alone).toBe(range[1]!.patchId);
    }),
  );

  it.effect("a cherry-picked commit has the patch id of its original, and counts as reached", () =>
    Effect.gen(function* () {
      const { root, commit } = yield* trace();
      yield* commit("base.txt", "base\n");
      yield* git(root, "checkout", "-q", "-b", "work");
      const picked = yield* commit("feature.txt", "feature\n");
      yield* git(root, "checkout", "-q", "main");
      yield* commit("other.txt", "other\n");
      expect(
        yield* Repository.use((repository) => repository.reached(root, picked, "refs/heads/main")),
      ).toBe("unmerged");
      yield* git(root, "cherry-pick", picked);
      const copy = yield* git(root, "rev-parse", "HEAD");
      expect(copy).not.toBe(picked);
      expect(yield* Repository.use((repository) => repository.patchIdOf(root, copy))).toBe(
        yield* Repository.use((repository) => repository.patchIdOf(root, picked)),
      );
      expect(
        yield* Repository.use((repository) => repository.reached(root, picked, "refs/heads/main")),
      ).toBe("equivalent");
      expect(
        yield* Repository.use((repository) => repository.reached(root, copy, "refs/heads/main")),
      ).toBe("merged");
    }),
  );

  it.effect("a revert of a commit in the range is found, and a kept commit has none", () =>
    Effect.gen(function* () {
      const { root, commit } = yield* trace();
      yield* commit("base.txt", "base\n");
      yield* git(root, "checkout", "-q", "-b", "work");
      const kept = yield* commit("kept.txt", "kept\n");
      const fix = yield* commit("fix.txt", "fix\n");
      yield* git(root, "revert", "--no-edit", fix);
      const tip = yield* git(root, "rev-parse", "HEAD");
      const reverses = (candidate: string) =>
        Repository.use((repository) => repository.reverses(root, candidate, candidate, tip));
      expect(yield* reverses(fix)).toBe(true);
      expect(yield* reverses(kept)).toBe(false);
    }),
  );

  it.effect(
    "a revert is found when an intervening commit changed a nearby line, and a nearby edit is not one",
    () =>
      Effect.gen(function* () {
        const { root, commit } = yield* trace();
        const lines = Array.from({ length: 20 }, (_, index) => String(index + 1));
        yield* commit("seq.txt", `${lines.join("\n")}\n`);
        yield* git(root, "checkout", "-q", "-b", "work");
        const change = (line: number, text: string) =>
          Effect.gen(function* () {
            lines[line - 1] = text;
            return yield* commit("seq.txt", `${lines.join("\n")}\n`);
          });
        const kept = yield* change(4, "four");
        yield* change(6, "six");
        const fix = yield* change(10, "ten");
        yield* change(12, "twelve");
        yield* git(root, "revert", "--no-edit", fix);
        const tip = yield* git(root, "rev-parse", "HEAD");
        const reverses = (candidate: string) =>
          Repository.use((repository) => repository.reverses(root, candidate, candidate, tip));
        expect(yield* reverses(fix)).toBe(true);
        expect(yield* reverses(kept)).toBe(false);
      }),
  );

  it.effect(
    "a run's range leaves out commits that predate it, and committedAt reads a commit's time",
    () =>
      Effect.gen(function* () {
        const { root, commit } = yield* trace();
        const date = (when: string) => ({
          GIT_AUTHOR_DATE: when,
          GIT_COMMITTER_DATE: when,
        });
        yield* commit("base.txt", "base\n");
        yield* git(root, "checkout", "-q", "-b", "work");
        yield* gitWith(
          root,
          date("2026-01-01T10:00:00Z"),
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "earlier",
        );
        const old = yield* git(root, "rev-parse", "HEAD");
        yield* gitWith(
          root,
          date("2026-01-01T12:00:00Z"),
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "later",
        );
        const recent = yield* git(root, "rev-parse", "HEAD");
        const fork = yield* git(root, "rev-parse", "main");
        const since = new Date("2026-01-01T11:00:00Z");
        const all = yield* Repository.use((repository) =>
          repository.commitsBetween(root, fork, "HEAD"),
        );
        const bounded = yield* Repository.use((repository) =>
          repository.commitsBetween(root, fork, "HEAD", since),
        );
        expect(all.map((entry) => entry.commit)).toEqual([old, recent]);
        expect(bounded.map((entry) => entry.commit)).toEqual([recent]);
        expect(yield* Repository.use((repository) => repository.committedAt(root, old))).toEqual(
          new Date("2026-01-01T10:00:00Z"),
        );
        expect(
          yield* Repository.use((repository) => repository.committedAt(root, "0000000")),
        ).toBeUndefined();
      }),
  );

  it.effect("resolves a prefix to its full hash, and a prefix that names nothing to nothing", () =>
    Effect.gen(function* () {
      const { root, commit } = yield* trace();
      const only = yield* commit("a.txt", "a\n");
      expect(
        yield* Repository.use((repository) => repository.resolve(root, only.slice(0, 8))),
      ).toBe(only);
      expect(
        yield* Repository.use((repository) => repository.resolve(root, "0000000")),
      ).toBeUndefined();
    }),
  );
});

// The target's gate is the trunk's own `scripts/verify`. A batch that changes
// the script is judged by the trunk's copy as well as by its own.
layer(services, { excludeTestServices: true })("Repository's target gate", (it) => {
  const gate = (body: string) => `#!/bin/sh\n${body}\n`;

  const repo = () =>
    Effect.gen(function* () {
      const here = yield* checkoutIn("foreman-target-gate-");
      yield* git(here, "init", "-q", "-b", "main");
      yield* git(here, "config", "branch.autoSetupMerge", "always");
      mkdirSync(join(here, "scripts"));
      writeFileSync(join(here, "scripts", "verify"), gate("test ! -f breaks"), { mode: 0o755 });
      writeFileSync(join(here, "base.txt"), "base\n");
      yield* git(here, "add", "scripts", "base.txt");
      yield* git(here, "commit", "-qm", "base");
      return here;
    });

  // Cuts `name` from main, runs `edit` in the checkout, and commits it.
  const branchWith = (here: string, name: string, edit: () => void) =>
    Effect.gen(function* () {
      yield* git(here, "checkout", "-qb", name);
      edit();
      yield* git(here, "add", "-A");
      yield* git(here, "commit", "-qm", name);
      const commit = yield* git(here, "rev-parse", "HEAD");
      yield* git(here, "checkout", "-q", "main");
      const branch: LandingBranch = {
        task: name,
        branch: name,
        commit,
        message: `Merge ${name}`,
        how: "merge",
      };
      return branch;
    });

  const land = (here: string, branch: LandingBranch) =>
    Repository.use((repository) => repository.mergeBatch(here, [branch], groundFor(here))).pipe(
      Effect.map((landings) => landings.get(branch.task)),
    );

  it.effect("a branch that replaces the gate with exit 0 does not land", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "gutted", () => {
        writeFileSync(join(here, "breaks"), "boom\n");
        writeFileSync(join(here, "scripts", "verify"), gate("exit 0"), { mode: 0o755 });
      });
      const before = yield* git(here, "rev-parse", "main");

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Broke" });
      expect(yield* git(here, "rev-parse", "main")).toBe(before);
    }),
  );

  it.effect("a branch that changes the gate lands when both versions pass", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "both-pass", () => {
        writeFileSync(join(here, "scripts", "verify"), gate("test ! -f breaks\necho changed"), {
          mode: 0o755,
        });
      });

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Merged", verified: true });
    }),
  );

  it.effect("a branch that changes the gate does not land when its version fails", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "own-fails", () => {
        writeFileSync(join(here, "scripts", "verify"), gate("exit 1"), { mode: 0o755 });
      });
      const before = yield* git(here, "rev-parse", "main");

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Broke" });
      expect(yield* git(here, "rev-parse", "main")).toBe(before);
    }),
  );

  it.effect("a gate that removes the file the target's gate rejects does not carry over", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "cleans-up", () => {
        writeFileSync(join(here, "breaks"), "boom\n");
        writeFileSync(join(here, "scripts", "verify"), gate("rm -f breaks; exit 0"), {
          mode: 0o755,
        });
      });
      const before = yield* git(here, "rev-parse", "main");

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Broke" });
      expect(yield* git(here, "rev-parse", "main")).toBe(before);
    }),
  );

  // A target with no gate: its commit drops the script `repo` made.
  const withoutGate = (here: string) =>
    Effect.gen(function* () {
      yield* git(here, "rm", "-q", "scripts/verify");
      yield* git(here, "commit", "-qm", "drop the gate");
    });
  const addGate = (here: string, body: string) => () => {
    mkdirSync(join(here, "scripts"), { recursive: true });
    writeFileSync(join(here, "scripts", "verify"), gate(body), { mode: 0o755 });
  };

  it.effect("a gate the batch introduces on a target with none lands when it passes", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      yield* withoutGate(here);
      const branch = yield* branchWith(here, "new-gate", addGate(here, "exit 0"));

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Merged", verified: true });
    }),
  );

  it.effect("a gate the batch introduces on a target with none does not land when it fails", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      yield* withoutGate(here);
      const branch = yield* branchWith(here, "new-bad-gate", addGate(here, "exit 1"));

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Broke" });
    }),
  );

  it.effect("a project with no gate lands unverified, and its setup does not run", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      yield* withoutGate(here);
      // Nothing is verified, so nothing needs setting up: a setup that cannot
      // succeed must not hold the landing.
      const branch = yield* branchWith(here, "adds-setup", () => {
        mkdirSync(join(here, "scripts"), { recursive: true });
        writeFileSync(join(here, "scripts", "worktree-setup"), gate("exit 1"), { mode: 0o755 });
      });

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Merged", verified: false });
    }),
  );

  it.effect("both copies of a changed gate run on a freshly set up tree", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      // The gate wants what setup makes, and the merged copy removes it: the
      // target's copy sees it only if setup ran again.
      writeFileSync(join(here, "scripts", "worktree-setup"), gate("touch prepared"), {
        mode: 0o755,
      });
      writeFileSync(join(here, "scripts", "verify"), gate("test -f prepared"), { mode: 0o755 });
      yield* git(here, "add", "scripts");
      yield* git(here, "commit", "-qm", "gate needs setup");
      const branch = yield* branchWith(here, "changed", () => {
        writeFileSync(join(here, "scripts", "verify"), gate("test -f prepared && rm prepared"), {
          mode: 0o755,
        });
      });

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Merged", verified: true });
    }),
  );

  it.effect("a batch that deletes the gate does not land when the target's gate rejects it", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "deletes-gate", () => {
        rmSync(join(here, "scripts", "verify"));
        writeFileSync(join(here, "breaks"), "boom\n");
      });
      const before = yield* git(here, "rev-parse", "main");

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Broke" });
      expect(yield* git(here, "rev-parse", "main")).toBe(before);
    }),
  );

  it.effect("a batch that deletes the gate lands when the target's gate passes", () =>
    Effect.gen(function* () {
      const here = yield* repo();
      const branch = yield* branchWith(here, "deletes-gate", () => {
        rmSync(join(here, "scripts", "verify"));
      });

      expect(yield* land(here, branch)).toMatchObject({ _tag: "Merged", verified: true });
    }),
  );

  it.effect(
    "a target gate that fails on the target as well is the target's red, not the branch's",
    () =>
      Effect.gen(function* () {
        const here = yield* repo();
        writeFileSync(join(here, "breaks"), "already\n");
        yield* git(here, "add", "breaks");
        yield* git(here, "commit", "-qm", "red target");
        const branch = yield* branchWith(here, "tweaks-gate", () => {
          writeFileSync(join(here, "scripts", "verify"), gate("exit 0"), { mode: 0o755 });
        });

        expect(yield* land(here, branch)).toMatchObject({ _tag: "Red" });
      }),
  );
});
