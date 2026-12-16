import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "@effect/vitest";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { noTarget, Repository } from "./repository.ts";
import { until } from "./test-wait.ts";

const run = <A, E>(f: (repository: Repository["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(Repository.use(f).pipe(Effect.provide(Repository.Default)));

const isFree = (directory: string) => run((repository) => repository.isFree(directory));
/** The clean answer every assertion below that expects a free checkout. */
const clean = { _tag: "Clean" } as const;

const detached = {
  _tag: "Held",
  reason: "noBranch",
  detail: "no checked-out branch (detached HEAD)",
} as const;

const holdsWork = (directory: string, branch: string) =>
  run((repository) => repository.holdsWork(directory, branch));

// Nested under a directory that does not exist, because the real ground lives
// at $XDG_DATA_HOME/foreman/verify/<project> and nothing makes that first.
const groundFor = (directory: string) => `${directory}.grounds/verify`;

const merge = (
  directory: string,
  branch: string,
  verify?: string,
  message = `Merge ${branch}`,
  red?: string,
) =>
  run((repository) =>
    repository.merge(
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

const setup = (directory: string) => run((repository) => repository.setup(directory));

const branches = (directory: string) => run((repository) => repository.branches(directory));

const remove = (directory: string, branch: string) =>
  run((repository) => repository.remove(directory, branch));

const directory = await mkdtemp(join(tmpdir(), "foreman-repository-"));
afterAll(() =>
  Promise.all(
    [directory, `${directory}.grounds`].map((path) => rm(path, { recursive: true, force: true })),
  ),
);

const git = (...args: Array<string>) => Bun.$`git -C ${directory} ${args}`.quiet().nothrow();

describe("Repository", () => {
  beforeAll(async () => {
    await git("init", "-q");
    // Every branch foreman cuts records its target as its upstream; so does every branch here.
    await git("config", "branch.autoSetupMerge", "always");
    await git("config", "user.email", "foreman@test");
    await git("config", "user.name", "foreman");
    await writeFile(join(directory, "tracked.txt"), "committed\n");
    await git("add", "tracked.txt");
    await git("commit", "-qm", "initial");
  });

  test("leaves a git checkout free while the operator edits in it", async () => {
    // Tasks branch from the committed tip, so an edit in progress holds only
    // the landings that would write the same file.
    await writeFile(join(directory, "scratch.md"), "notes\n");
    await writeFile(join(directory, "tracked.txt"), "being edited\n");
    expect(await isFree(directory)).toEqual(clean);

    await git("checkout", "--", "tracked.txt");
  });

  test("reads the target's protected paths and always protects the policy file", async () => {
    const target = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "protection-target");
    await writeFile(join(directory, "protected-paths"), "tracked.*\n");
    expect((await git("add", "protected-paths")).exitCode).toBe(0);
    expect((await git("commit", "-qm", "protect tracked paths")).exitCode).toBe(0);
    await git("checkout", "-qb", "protection-task");

    await writeFile(join(directory, "other.txt"), "ordinary edit\n");
    await git("add", "other.txt");
    await git("commit", "-qm", "ordinary edit");
    const inspect = (tip: string) =>
      run((repository) => repository.protectedPatch(directory, "protection-task", tip));
    expect((await inspect("protection-task")).patch).toBe("");

    await writeFile(join(directory, "tracked.txt"), "protected edit\n");
    await rm(join(directory, "protected-paths"));
    await git("add", "-A", "--", "protected-paths", "tracked.txt");
    await git("commit", "-qm", "edit protected paths and delete policy");
    const snapshot = await inspect("protection-task");
    expect(snapshot.target).toBe("protection-target");
    expect(snapshot.patch).toContain("+protected edit");
    expect(snapshot.patch).toContain("-tracked.*");
    expect(snapshot.patch).not.toContain("ordinary edit");

    const remote = await mkdtemp(join(tmpdir(), "foreman-protection-remote-"));
    try {
      expect((await git("clone", "--bare", directory, remote)).exitCode).toBe(0);
      expect((await git("remote", "add", "origin", remote)).exitCode).toBe(0);
      expect((await git("branch", "-f", "protection-target", target)).exitCode).toBe(0);
      const pullRequest = await run((repository) =>
        repository.protectedPatch(directory, "protection-task", "protection-task", {
          base: "protection-target",
        }),
      );
      expect(pullRequest).toEqual(snapshot);
    } finally {
      await git("remote", "remove", "origin");
      await rm(remote, { recursive: true, force: true });
    }

    await git("checkout", "-qb", "first-protection-task", target);
    await writeFile(join(directory, "protected-paths"), "other.txt\n");
    await git("add", "protected-paths");
    await git("commit", "-qm", "first policy");
    const first = await run((repository) =>
      repository.protectedPatch(directory, "first-protection-task", "first-protection-task"),
    );
    expect(first.patch).toContain("+other.txt");
    await git("checkout", "-q", target);
  });

  test("does not refresh the index while checking cleanliness", async () => {
    const tracked = join(directory, "tracked.txt");
    const index = join(directory, ".git", "index");

    // A newer worktree timestamp makes plain `git status` refresh the index.
    await utimes(tracked, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
    const before = (await stat(index)).ino;

    expect(await isFree(directory)).toEqual(clean);
    expect((await stat(index)).ino).toBe(before);
  });

  test("holds a landing only on the paths the operator is editing", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    await git("checkout", "-qb", "reviewed");
    await writeFile(join(directory, "reviewed.txt"), "approved\n");
    await writeFile(join(directory, "tracked.txt"), "branch edit\n");
    await git("add", "reviewed.txt", "tracked.txt");
    await git("commit", "-qm", "reviewed work");
    await git("checkout", "-q", base);

    // A leading space in porcelain output (" M") is part of the entry, so a
    // trimmed read would misname the path and miss the collision.
    await writeFile(join(directory, "tracked.txt"), "operator edit\n");
    expect(await merge(directory, "reviewed")).toEqual({
      _tag: "Held",
      reason: "dirty",
      detail: "uncommitted changes to tracked.txt, which reviewed also changes",
    });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);

    // An untracked file in the branch's way collides the same way.
    await git("checkout", "--", "tracked.txt");
    await writeFile(join(directory, "reviewed.txt"), "operator's own\n");
    expect(await merge(directory, "reviewed")).toMatchObject({ _tag: "Held", reason: "dirty" });
    await rm(join(directory, "reviewed.txt"));

    // An edit elsewhere is the operator's business, and it survives the landing.
    await writeFile(join(directory, "scratch.md"), "still editing\n");
    expect(await merge(directory, "reviewed")).toMatchObject({ _tag: "Merged", verified: false });
    expect(await Bun.file(join(directory, "reviewed.txt")).text()).toBe("approved\n");
    expect(await Bun.file(join(directory, "scratch.md")).text()).toBe("still editing\n");
  });

  test("never touches the checkout for a merge that turns the project red", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    await git("checkout", "-qb", "breaks");
    await writeFile(join(directory, "broken.txt"), "boom\n");
    await git("add", "broken.txt");
    await git("commit", "-qm", "breaks the build");
    await git("checkout", "-q", base);

    // Green until the branch's file exists, red once it does — so the same
    // command answers differently either side of the merge, which is the whole
    // signal the gate reads. It is answered in the proving ground, so the
    // checkout below is untouched rather than restored.
    expect(await merge(directory, "breaks", "test ! -f broken.txt")).toMatchObject({
      _tag: "Broke",
    });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);
    expect(await Bun.file(join(directory, "broken.txt")).exists()).toBe(false);
    expect(await isFree(directory)).toEqual(clean);
  });

  // The operator shares this checkout, and a suite spawning its own processes
  // in it is what strands the index.lock the landing then trips over. So the
  // command must observe the proving ground, never the directory it lands in.
  test("runs verify somewhere other than the checkout it lands in", async () => {
    const seen = join(tmpdir(), `foreman-where-${process.pid}.txt`);
    const base = (await git("branch", "--show-current")).stdout.toString().trim();

    await git("checkout", "-qb", "elsewhere");
    await writeFile(join(directory, "elsewhere.txt"), "work\n");
    await git("add", "elsewhere.txt");
    await git("commit", "-qm", "elsewhere");
    await git("checkout", "-q", base);

    expect(await merge(directory, "elsewhere", `pwd > ${seen}`)).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    expect((await Bun.file(seen).text()).trim()).not.toBe(directory);
    await rm(seen, { force: true });
  });

  test("lands a branch that keeps the checkout green, and says it verified", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "harmless");
    await writeFile(join(directory, "harmless.txt"), "fine\n");
    await git("add", "harmless.txt");
    await git("commit", "-qm", "harmless work");
    await git("checkout", "-q", base);

    expect(await merge(directory, "harmless", "true")).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    expect(await Bun.file(join(directory, "harmless.txt")).text()).toBe("fine\n");
  });

  test("a reuse stands for verify: a branch whose merged tree passed lands without running it", async () => {
    const ran = join(tmpdir(), `foreman-reuse-ran-${process.pid}.txt`);
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "already-proved");
    await writeFile(join(directory, "already-proved.txt"), "fine\n");
    await git("add", "already-proved.txt");
    await git("commit", "-qm", "already proved");
    await git("checkout", "-q", base);

    const seen: Array<string> = [];
    const landed = await run((repository) =>
      repository.merge(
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
    expect(await Bun.file(ran).exists()).toBe(false);
  });

  test("holds a landing into a checkout that is red on its own, and carries what the target printed", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "innocent");
    await writeFile(join(directory, "innocent.txt"), "fine\n");
    await git("add", "innocent.txt");
    await git("commit", "-qm", "innocent work");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    // A branch cannot be blamed for damage that predates it, but a red target
    // no longer licenses a merge: the verdict is `Red`, not `Broke`, the
    // checkout is untouched, and the tip it was proved against comes back so
    // the landing can wait on it.
    expect(await merge(directory, "innocent", "false")).toEqual({
      _tag: "Red",
      base: before,
      target: "",
      merged: "",
    });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);
  });

  // The end of the output is what a task quotes as the failure, so stderr
  // written before the failing line must not land after it.
  test("carries the verification's output in the order it was written", async () => {
    await git("checkout", "-qb", "ordered");
    await writeFile(join(directory, "ordered.txt"), "fine\n");
    await git("add", "ordered.txt");
    await git("commit", "-qm", "ordered work");
    await git("checkout", "-q", "-");

    const verify = "echo early warning >&2; sleep 0.2; echo the failing step; false";
    expect(await merge(directory, "ordered", verify)).toMatchObject({
      _tag: "Red",
      target: "early warning\nthe failing step",
    });
  });

  // A red target holds the landing, and the hold releases itself: once the
  // target reads green again, the same branch re-merges and lands.
  test("a landing held by a red target lands once the target is green again", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    // The target is red: it carries a file the verify command rejects.
    await writeFile(join(directory, "target"), "boom\n");
    await git("add", "target");
    await git("commit", "-qm", "the target fails by itself");

    await git("checkout", "-qb", "waiting");
    await writeFile(join(directory, "waiting.txt"), "fine\n");
    await git("add", "waiting.txt");
    await git("commit", "-qm", "waits for green");
    await git("checkout", "-q", base);

    const verify = "test ! -f target";
    expect(await merge(directory, "waiting", verify)).toMatchObject({ _tag: "Red" });

    // The target becomes green, and the same branch now merges and lands.
    await rm(join(directory, "target"));
    await git("commit", "-qam", "the target is green again");

    expect(await merge(directory, "waiting", verify)).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    expect(await Bun.file(join(directory, "waiting.txt")).text()).toBe("fine\n");
  });

  // A timeout and a command that cannot run produce no verdict. Reading one as
  // "already failing" is what let a broken branch land; reading it as green
  // would be worse. The landing holds instead, and the next tick asks again.
  test("holds a landing whose verification did not answer", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "unanswered");
    await writeFile(join(directory, "unanswered.txt"), "fine\n");
    await git("add", "unanswered.txt");
    await git("commit", "-qm", "no verdict");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    for (const command of ["exit 124", "exit 127", "kill -9 $$"]) {
      const landed = await merge(directory, "unanswered", command);
      expect(landed).toMatchObject({ _tag: "Held" });
    }
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);
  });

  // A run that answers and a run that does not leave the question open: one
  // failure is not a reproducible one, and an open question holds rather than
  // blames.
  test("holds when one run fails and the next does not answer", async () => {
    const counter = join(tmpdir(), `foreman-mixed-${process.pid}`);
    await rm(counter, { force: true });
    const command = `if test -f ${counter}; then exit 1; else touch ${counter}; exit 124; fi`;

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "mixed");
    await writeFile(join(directory, "mixed.txt"), "fine\n");
    await git("add", "mixed.txt");
    await git("commit", "-qm", "one of each");
    await git("checkout", "-q", base);

    expect(await merge(directory, "mixed", command)).toMatchObject({ _tag: "Held" });
    await rm(counter, { force: true });
  });

  // A target that is red on its own refuses every merge that leaves it red,
  // whether or not the branch adds a failure of its own: a red base hides new
  // breakage. The verdict carries both outputs, so a fix task can be shown
  // what is still failing. A branch that removes the redness lands through it.
  test("a red target refuses a merge that stays red, and lands one that turns it green", async () => {
    const red = (...files: Array<string>) =>
      [
        "red=0",
        ...files.map((file) => `[ -f ${file} ] && { echo "broken: ${file}"; red=1; }`),
        "exit $red",
      ].join("\n");

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    // The target fails by itself, on the branch every landing compares against.
    await writeFile(join(directory, "target"), "boom\n");
    await git("add", "target");
    await git("commit", "-qm", "the target fails by itself");

    // No failure of its own: the target's redness holds the landing, and the
    // target's output rides the hold so the landing can surface it.
    await git("checkout", "-qb", "rests-on-red");
    await writeFile(join(directory, "rests.txt"), "fine\n");
    await git("add", "rests.txt");
    await git("commit", "-qm", "rests on the red");
    await git("checkout", "-q", base);
    const redTip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    expect(await merge(directory, "rests-on-red", red("target"))).toEqual({
      _tag: "Red",
      base: redTip,
      target: "broken: target",
      merged: "broken: target",
    });

    // Its own failure on top: still held, not refused — a red base hides the
    // branch's own breakage, so the landing does not guess which failure is new.
    await git("checkout", "-qb", "red-on-red");
    await writeFile(join(directory, "branch"), "boom\n");
    await git("add", "branch");
    await git("commit", "-qm", "adds its own failure");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    expect(await merge(directory, "red-on-red", red("target", "branch"))).toEqual({
      _tag: "Red",
      base: redTip,
      target: "broken: target",
      merged: "broken: target\nbroken: branch",
    });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);

    // A branch that removes the target's failure is green once merged: it lands.
    await git("checkout", "-qb", "makes-green");
    await git("rm", "-q", "target");
    await git("commit", "-qm", "the target is green again");
    await git("checkout", "-q", base);
    expect(await merge(directory, "makes-green", red("target"))).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
  });

  // A red record holds every landing of the project without a run, so the
  // base is named red only on two failures, as the tree's failure is. A base
  // that fails once and then passes works, and the branch that broke the
  // merged tree is returned, not held.
  test("does not name a base red on one failure", async () => {
    const counter = join(tmpdir(), `foreman-base-once-${process.pid}.count`);
    await rm(counter, { force: true });
    const verify = `test -f breaks && exit 1; test -f ${counter} && exit 0; touch ${counter}; exit 1`;

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "breaks-it");
    await writeFile(join(directory, "breaks"), "boom\n");
    await git("add", "breaks");
    await git("commit", "-qm", "breaks the suite");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    expect(await merge(directory, "breaks-it", verify)).toMatchObject({ _tag: "Broke" });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);
    await rm(counter, { force: true });
  });

  // A red target is a fact about one commit. Named as red, a target still at
  // that commit is not proved again, which is four suite runs saved; a branch
  // it already contains still completes, and a target that moves is proved.
  test("does not prove a merge onto a target still at the tip named red", async () => {
    const counter = join(tmpdir(), `foreman-still-red-${process.pid}.count`);
    await rm(counter, { force: true });
    const verify = `printf x >> ${counter}; test ! -f stillred`;
    const runs = async () =>
      (await Bun.file(counter).exists()) ? (await Bun.file(counter).text()).length : 0;
    const tip = async () => (await git("rev-parse", "HEAD")).stdout.toString().trim();

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await writeFile(join(directory, "stillred"), "boom\n");
    await git("add", "stillred");
    await git("commit", "-qm", "the target fails by itself");
    await git("checkout", "-qb", "waits-red");
    await writeFile(join(directory, "waits-red.txt"), "fine\n");
    await git("add", "waits-red.txt");
    await git("commit", "-qm", "waits on the red");
    await git("checkout", "-q", base);
    await git("branch", "contained-red", base);
    const redTip = await tip();

    expect(await merge(directory, "waits-red", verify)).toMatchObject({
      _tag: "Red",
      base: redTip,
    });
    // Twice on the merged tree, twice on the base: a red base is seen twice.
    expect(await runs()).toBe(4);

    expect(await merge(directory, "waits-red", verify, undefined, redTip)).toEqual({
      _tag: "StillRed",
      base: redTip,
    });
    expect(await merge(directory, "contained-red", verify, undefined, redTip)).toEqual({
      _tag: "Present",
    });
    expect(await runs()).toBe(4);

    // The target moves, still red: the landing is proved again.
    await writeFile(join(directory, "moved.txt"), "moved\n");
    await git("add", "moved.txt");
    await git("commit", "-qm", "the target moves");
    expect(await merge(directory, "waits-red", verify, undefined, redTip)).toMatchObject({
      _tag: "Red",
      base: await tip(),
    });
    expect(await runs()).toBe(8);

    await git("rm", "-q", "stillred");
    await git("commit", "-qm", "the target is green again");
    await rm(counter, { force: true });
  });

  // The baseline is what the whole fleet waits out: the tick is one fiber, so
  // a verification run is a run during which nothing else is dispatched,
  // settled or landed. A merge that passes has already answered the only
  // question the baseline exists to answer, so it is never asked.
  test("pays for the baseline only when the merged checkout is red", async () => {
    const counter = join(tmpdir(), `foreman-verify-${process.pid}.count`);
    const runs = async () =>
      (await Bun.file(counter).exists()) ? (await Bun.file(counter).text()).length : 0;
    const count = (command: string) => `printf x >> ${counter}; ${command}`;

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "counted");
    await writeFile(join(directory, "counted.txt"), "fine\n");
    await git("add", "counted.txt");
    await git("commit", "-qm", "counted work");
    await git("checkout", "-q", base);

    expect(await merge(directory, "counted", count("true"))).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    expect(await runs()).toBe(1);

    await git("checkout", "-qb", "counted-breaks");
    await writeFile(join(directory, "counted-broken.txt"), "boom\n");
    await git("add", "counted-broken.txt");
    await git("commit", "-qm", "breaks the build");
    await git("checkout", "-q", base);

    // Red after the merge and green before it: the failure is confirmed once
    // before it becomes the branch's accusation, and the baseline is only ever
    // spent on a confirmed failure.
    expect(
      await merge(directory, "counted-breaks", count("test ! -f counted-broken.txt")),
    ).toMatchObject({ _tag: "Broke" });
    expect(await runs()).toBe(4);

    await rm(counter, { force: true });
  });

  // A suite that fails and then passes on the same tree found nothing, but it
  // is not a green run either: the landing holds rather than reading the flake
  // as a pass or a break, and the flake itself is left to the flake work.
  test("holds a branch whose verification failed once and then passed", async () => {
    const counter = join(tmpdir(), `foreman-flake-${process.pid}.count`);
    const runs = async () =>
      (await Bun.file(counter).exists()) ? (await Bun.file(counter).text()).length : 0;
    const flaky = `printf x >> ${counter}; test $(wc -c < ${counter}) -gt 1`;

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "flaky");
    await writeFile(join(directory, "flaky.txt"), "fine\n");
    await git("add", "flaky.txt");
    await git("commit", "-qm", "flaky work");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    expect(await merge(directory, "flaky", flaky)).toMatchObject({ _tag: "Held" });
    expect(await runs()).toBe(2);
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);

    await rm(counter, { force: true });
  });

  // A run that produces no verdict and then passes is not a flake: the
  // non-verdict said nothing about the tree, so the pass is the answer.
  test("lands a branch whose verification did not answer once and then passed", async () => {
    const counter = join(tmpdir(), `foreman-unknown-once-${process.pid}.count`);
    await rm(counter, { force: true });
    const command = `if test -f ${counter}; then exit 0; else touch ${counter}; exit 124; fi`;

    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "answered-second");
    await writeFile(join(directory, "answered-second.txt"), "fine\n");
    await git("add", "answered-second.txt");
    await git("commit", "-qm", "answers on the second run");
    await git("checkout", "-q", base);

    expect(await merge(directory, "answered-second", command)).toMatchObject({
      _tag: "Merged",
      verified: true,
    });

    await rm(counter, { force: true });
  });

  // A landing is several steps, and only the merge is atomic. Interrupt it
  // after the merge — a stranded index.lock is enough — and the commits are in
  // while the task still reads as awaiting one, so every later tick lands the
  // same branch again. Re-merging is a no-op, but re-verifying is not: it is a
  // full suite run the whole fleet waits out, forever, for a task that is done.
  test("completes a branch the checkout already has, without merging or verifying", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "twice");
    await writeFile(join(directory, "twice.txt"), "once\n");
    await git("add", "twice.txt");
    await git("commit", "-qm", "work landed once");
    await git("checkout", "-q", base);

    expect(await merge(directory, "twice", "true")).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    const landed = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    const sentinel = join(tmpdir(), `foreman-present-${process.pid}`);
    expect(await merge(directory, "twice", `touch ${sentinel}`)).toEqual({ _tag: "Present" });
    expect(await Bun.file(sentinel).exists()).toBe(false);
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(landed);

    // Asked ahead of the clean gate, because a checkout that already has the
    // commits is not going to be written to. Holding here would strand the
    // task for as long as the operator kept editing.
    await writeFile(join(directory, "tracked.txt"), "operator edit\n");
    expect(await merge(directory, "twice", "true")).toEqual({ _tag: "Present" });
    await git("checkout", "--", "tracked.txt");
  });

  // The host process can restart at any point of a landing. The proof runs in
  // foreman's own ground, so a landing cut off there has touched nothing of the
  // operator's, and the next landing must start the proof over.
  test("lands on the next try after a landing is cut off during verify", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "cut-off");
    await writeFile(join(directory, "cut-off.txt"), "fine\n");
    await git("add", "cut-off.txt");
    await git("commit", "-qm", "cut-off work");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD")).stdout.toString().trim();

    // The landing is cut off once its verify command is running.
    const verifying = join(tmpdir(), `foreman-verifying-${process.pid}`);
    const landing = Effect.runFork(
      Repository.use((repository) =>
        repository.merge(
          directory,
          "cut-off",
          "cut-off",
          `touch ${verifying} && sleep 30`,
          groundFor(directory),
          "Merge cut-off",
          "merge",
        ),
      ).pipe(Effect.provide(Repository.Default)),
    );
    await until(() => Bun.file(verifying).exists(), "the verify command to start");
    await Effect.runPromise(Fiber.interrupt(landing));
    await rm(verifying, { force: true });
    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(before);

    expect(await merge(directory, "cut-off", "true")).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
    expect(await Bun.file(join(directory, "cut-off.txt")).text()).toBe("fine\n");
  });

  // A git killed mid-command leaves its index.lock, and every later git in that
  // worktree refuses to start. The ground is foreman's own, so foreman makes
  // it again rather than holding every landing until someone looks.
  test("makes the ground again when a killed git left its lock there", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "locked-ground");
    await writeFile(join(directory, "locked-ground.txt"), "fine\n");
    await git("add", "locked-ground.txt");
    await git("commit", "-qm", "locked-ground work");
    await git("checkout", "-q", base);

    // The landings above made the ground. Its .git file names the folder
    // where git keeps that worktree's index, and so its lock.
    const pointer = await Bun.file(join(groundFor(directory), ".git")).text();
    const admin = pointer.replace(/^gitdir: /, "").trim();
    await writeFile(join(admin, "index.lock"), "");

    expect(await merge(directory, "locked-ground", "true")).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
  });

  // The fast-forward is the one write to the operator's checkout. A lock there
  // may be the operator's own git at work, so foreman never removes it: the
  // landing holds, says why, and lands once the lock is gone.
  test("holds a landing on a lock in the checkout, and lands once it is gone", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "locked-checkout");
    await writeFile(join(directory, "locked-checkout.txt"), "fine\n");
    await git("add", "locked-checkout.txt");
    await git("commit", "-qm", "locked-checkout work");
    await git("checkout", "-q", base);

    const lock = join(directory, ".git", "index.lock");
    await writeFile(lock, "");
    expect(await merge(directory, "locked-checkout", "true")).toMatchObject({
      _tag: "Held",
      detail: expect.stringContaining("index.lock"),
    });

    await rm(lock);
    expect(await merge(directory, "locked-checkout", "true")).toMatchObject({
      _tag: "Merged",
      verified: true,
    });
  });

  // A landing interrupted after its merge answers `Present` the next time, so
  // the move it made is read back from the target's reflog: the same commit
  // and base `Merged` named, which a check after the land runs on and diffs
  // from.
  test("reads the move that brought a landed branch in from the target's reflog", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    const rev = async (ref: string) => (await git("rev-parse", ref).text()).trim();
    await git("checkout", "-qb", "foreman/ts-arrive");
    await writeFile(join(directory, "arrive.txt"), "work\n");
    await git("add", "arrive.txt");
    await git("commit", "-qm", "work that arrives");
    const approved = await rev("HEAD");
    await git("checkout", "-q", base);

    const landed = await merge(directory, "foreman/ts-arrive");
    expect(landed).toMatchObject({ _tag: "Merged" });
    expect(await merge(directory, "foreman/ts-arrive")).toEqual({ _tag: "Present" });
    // The target moving on afterwards does not hide the move.
    await writeFile(join(directory, "later.txt"), "later\n");
    await git("add", "later.txt");
    await git("commit", "-qm", "later work on the target");

    const arrival = (commit: string) =>
      run((repository) => repository.arrival(directory, "foreman/ts-arrive", commit));
    expect(await arrival(approved)).toEqual(
      landed._tag === "Merged" ? { commit: landed.commit, base: landed.base } : undefined,
    );
    expect(await arrival(approved)).toBeDefined();
    // A commit the target held before its reflog began has no move on record.
    expect(await arrival((await git("rev-list", "--max-parents=0", base).text()).trim())).toBe(
      undefined,
    );
    await git("branch", "-D", "foreman/ts-arrive");
  });

  test("tells an untouched branch from one whose work already landed", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();

    // Three foreman branches, one of each kind the tick has to tell apart.
    await git("checkout", "-qb", "foreman/ts-aaaaaa");
    await writeFile(join(directory, "stranded.txt"), "abandoned\n");
    await git("add", "stranded.txt");
    await git("commit", "-qm", "work nobody landed");

    await git("checkout", "-qb", "foreman/ts-bbbbbb", base);

    await git("checkout", "-qb", "foreman/ts-cccccc", base);
    await writeFile(join(directory, "landed.txt"), "reviewed\n");
    await git("add", "landed.txt");
    await git("commit", "-qm", "work that got merged");

    await git("checkout", "-q", base);
    // Somebody's own topic branch is never foreman's to read or delete.
    await git("branch", "mine");
    expect(await merge(directory, "foreman/ts-cccccc")).toMatchObject({ _tag: "Merged" });

    // The merge commit is what `git log` shows an operator, so it must name
    // the task rather than the detached HEAD the proof was made on.
    await git("branch", "foreman/ts-subject", base);
    await git("checkout", "-q", "foreman/ts-subject");
    await writeFile(join(directory, "subject.txt"), "work\n");
    await git("add", "subject.txt");
    await git("commit", "-qm", "work for the subject");
    await git("checkout", "-q", base);
    const before = (await git("rev-parse", "HEAD").text()).trim();
    const message = "Merge foreman/ts-subject: name the landing merge commit";
    const landed = await merge(directory, "foreman/ts-subject", undefined, message);
    expect(landed).toMatchObject({ _tag: "Merged", verified: false });
    expect((await git("log", "-1", "--format=%s").text()).trim()).toBe(message);
    // The landing names the commit the target now stands at, the merge commit,
    // and the commit it stood at before, which a check after the land diffs from.
    expect(landed._tag === "Merged" && landed.commit).toBe(
      (await git("rev-parse", "HEAD").text()).trim(),
    );
    expect(landed._tag === "Merged" && landed.base).toBe(before);
    // Left behind, the branch would join the listing the next assertions make.
    await git("branch", "-D", "foreman/ts-subject");

    // A merged branch still contains work: merged status alone does not mark
    // it empty. Classifying it as empty would return finished work to the queue.
    expect(await branches(directory)).toEqual([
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
  });

  test("says which unmerged branches the trunk has overtaken", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();

    // Two files the branches will diverge over: one the trunk deletes, one it
    // edits too.
    await writeFile(join(directory, "touched.txt"), "as committed\n");
    await writeFile(join(directory, "shared.txt"), "as committed\n");
    await git("add", "touched.txt", "shared.txt");
    await git("commit", "-qm", "files the branches will diverge over");

    // One branch patches a file the trunk will delete; the other edits a file
    // the trunk will edit too.
    await git("checkout", "-qb", "foreman/ts-stale-del", base);
    await writeFile(join(directory, "touched.txt"), "branch patches\n");
    await git("commit", "-qam", "branch patches a file");

    await git("checkout", "-qb", "foreman/ts-stale-con", base);
    await writeFile(join(directory, "shared.txt"), "branch version\n");
    await git("commit", "-qam", "branch edits a file");

    // The trunk moves: it deletes the file the first branch patches, and
    // edits the file the second branch edits, into a different shape.
    await git("checkout", "-q", base);
    await git("rm", "-q", "touched.txt");
    await writeFile(join(directory, "shared.txt"), "trunk version\n");
    await git("commit", "-qam", "trunk deletes and edits");

    const found = await branches(directory);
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
  });

  test("reads a branch's tip as the commit id git names", async () => {
    const expected = (await git("rev-parse", "foreman/ts-aaaaaa")).stdout.toString().trim();

    expect(await run((repository) => repository.tip(directory, "foreman/ts-aaaaaa"))).toBe(
      expected,
    );
    expect(
      await run((repository) => repository.tip(directory, "foreman/ts-nowhere")),
    ).toBeUndefined();
  });

  // A check judges one commit of a branch that has not landed, so it must see
  // that commit's tree and leave the operator's checkout as it was.
  test("checks a branch's commit in the proving ground, against where it was cut", async () => {
    const head = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    const check = (commit: string, command: string) =>
      run((repository) => repository.check(directory, commit, head, command, groundFor(directory)));
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "checked");
    await writeFile(join(directory, "checked.txt"), "work\n");
    await git("add", "checked.txt");
    await git("commit", "-qm", "checked work");
    const tip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    await git("checkout", "-q", base);
    const seen = join(tmpdir(), `foreman-check-${process.pid}.txt`);

    expect(await check(tip, `pwd > ${seen}; test -f checked.txt`)).toEqual({
      _tag: "Passed",
      verified: true,
    });
    expect((await Bun.file(seen).text()).trim()).not.toBe(directory);
    expect(await check(tip, "test ! -f checked.txt")).toMatchObject({ _tag: "Failed" });
    // Red where the branch was cut as well: the branch is not the cause.
    expect(await check(tip, "false")).toEqual({ _tag: "Passed", verified: false });

    expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(head);
    expect(await Bun.file(join(directory, "checked.txt")).exists()).toBe(false);
    await rm(seen, { force: true });
  });

  // A check that runs inside the heavy queue's slot must tell a heavy call
  // inside it so, or a gate that calls its test suite would wait on itself.
  test("a check run with a launch gets its environment and its wrapped argv", async () => {
    const head = (await git("rev-parse", "HEAD")).stdout.toString().trim();
    const wrapped: Array<ReadonlyArray<string>> = [];
    const launch = {
      env: { FOREMAN_HEAVY_HELD: "1" },
      wrap: (argv: ReadonlyArray<string>) => {
        wrapped.push(argv);
        return argv;
      },
    };
    const result = await run((repository) =>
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
  });

  test("deletes a merged branch and refuses one holding the only copy", async () => {
    expect(await remove(directory, "foreman/ts-bbbbbb")).toBe(true);
    expect(await remove(directory, "foreman/ts-cccccc")).toBe(true);
    // git itself is the guard: --delete refuses commits the checkout lacks.
    expect(await remove(directory, "foreman/ts-aaaaaa")).toBe(false);

    const remaining = (await git("branch", "--format=%(refname:short)")).stdout.toString();
    expect(remaining).toContain("foreman/ts-aaaaaa");
    expect(remaining).toContain("mine");
    expect(remaining).not.toContain("foreman/ts-bbbbbb");
  });

  test("aborts a conflicting merge", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    await git("checkout", "-qb", "conflicting");
    await writeFile(join(directory, "tracked.txt"), "branch change\n");
    await git("commit", "-qam", "branch conflict");
    await git("checkout", "-q", base);
    await writeFile(join(directory, "tracked.txt"), "target change\n");
    await git("commit", "-qam", "target conflict");

    expect(await merge(directory, "conflicting")).toMatchObject({ _tag: "Rejected" });
    expect(await isFree(directory)).toEqual(clean);
    expect((await git("rev-parse", "-q", "--verify", "MERGE_HEAD")).exitCode).not.toBe(0);
  });

  // Its own checkout: this is the opposite question to the one every test above
  // asks, and it must not read the untracked files they leave lying around.
  test("counts an untracked file in a worktree as work worth keeping", async () => {
    const worktree = await mkdtemp(join(tmpdir(), "foreman-worktree-"));
    const there = (...args: Array<string>) => Bun.$`git -C ${worktree} ${args}`.quiet().nothrow();

    await there("init", "-q");
    await there("config", "user.email", "foreman@test");
    await there("config", "user.name", "foreman");
    await writeFile(join(worktree, "tracked.txt"), "committed\n");
    await there("add", "tracked.txt");
    await there("commit", "-qm", "initial");
    const branch = (await there("symbolic-ref", "--short", "HEAD")).stdout.toString().trim();

    expect(await holdsWork(worktree, branch)).toBe(false);

    // A new file is the most common thing an author makes and the one git says
    // least about. isFree deliberately ignores it; here it is the whole point.
    await writeFile(join(worktree, "new-test.ts"), "expect(1).toBe(1)\n");
    expect(await holdsWork(worktree, branch)).toBe(true);
    expect(await isFree(worktree)).toEqual(clean);

    await rm(join(worktree, "new-test.ts"));
    await writeFile(join(worktree, "tracked.txt"), "half an edit\n");
    expect(await holdsWork(worktree, branch)).toBe(true);
    // A main checkout off the task's branch holds the operator's edits, not the task's.
    expect(await holdsWork(worktree, "foreman/ts-elsewhere")).toBe(false);

    await rm(worktree, { recursive: true, force: true });
  });

  // The branch to land on is the one HEAD names. A detached HEAD names none,
  // and git merges into it anyway: the commits land, the operator's branch
  // stays behind, and the sweep then deletes the only ref that reached them.
  test("holds a checkout whose HEAD is not on a branch", async () => {
    const base = (await git("branch", "--show-current")).stdout.toString().trim();
    expect(await isFree(directory)).toEqual(clean);

    await git("checkout", "-q", "--detach", "HEAD");
    expect(await isFree(directory)).toEqual(detached);

    await git("checkout", "-q", base);
    expect(await isFree(directory)).toEqual(clean);
  });
});

// A branch can declare what the tree needs installed, such as a new package
// and its dependencies. Verification judges the merged tree, so the setup
// script has to run on that tree, not only on the base it was proved against.
// The operator's checkout takes the same files after apply. Serve installs it
// before restarting; landing verification remains in the proving ground.
describe("Repository landing a branch that changes what setup installs", () => {
  test("verifies the merged tree with the merged tree's setup", async () => {
    const here = await mkdtemp(join(tmpdir(), "foreman-merged-setup-"));
    const sh = (...args: Array<string>) =>
      Bun.$`git -C ${here} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    try {
      await sh("init", "-q", "-b", "trunk");
      await sh("config", "branch.autoSetupMerge", "always");
      await mkdir(join(here, "scripts"), { recursive: true });
      // Stands in for `bun install`: it installs what the tree declares.
      await writeFile(
        join(here, "scripts", "worktree-setup"),
        "#!/bin/sh\nif [ -f needs.txt ]; then cp needs.txt installed.txt; fi\n",
        { mode: 0o755 },
      );
      await sh("add", "scripts");
      await sh("commit", "-qm", "initial");

      await sh("checkout", "-qb", "adds-a-package");
      await writeFile(join(here, "needs.txt"), "package\n");
      await sh("add", "needs.txt");
      await sh("commit", "-qm", "adds a package");
      await sh("checkout", "-q", "trunk");

      const verify = "test ! -f needs.txt || cmp -s needs.txt installed.txt";
      expect(await merge(here, "adds-a-package", verify)).toMatchObject({
        _tag: "Merged",
        verified: true,
      });
    } finally {
      await rm(here, { recursive: true, force: true });
      await rm(`${here}.grounds`, { recursive: true, force: true });
    }
  });
});

// The setup script is how a project says what a bare worktree is missing.
// Foreman runs it and reports; it never guesses the command, because the
// project is what knows how to build itself.
const fresh = await mkdtemp(join(tmpdir(), "foreman-setup-"));
afterAll(() => rm(fresh, { recursive: true, force: true }));

describe("Repository.setup", () => {
  const script = join(fresh, "scripts", "worktree-setup");
  const write = (body: string) => writeFile(script, body, { mode: 0o755 });

  test("says nothing when the project keeps no script", async () => {
    expect(await setup(fresh)).toBeUndefined();
  });

  test("runs the script from the worktree it is setting up", async () => {
    await mkdir(join(fresh, "scripts"), { recursive: true });
    await write("#!/bin/sh\npwd > ran.txt\n");

    expect(await setup(fresh)).toMatchObject({ passed: true });
    expect((await Bun.file(join(fresh, "ran.txt")).text()).trim()).toBe(fresh);
  });

  // A worktree that cannot build is not the task's fault, so the output has to
  // survive: it is the only evidence of why the dispatch did not happen.
  test("reports a failing script with its output", async () => {
    await write("#!/bin/sh\necho 'no zig toolchain' >&2\nexit 1\n");

    const result = await setup(fresh);
    expect(result).toMatchObject({ passed: false });
    expect(result?.output).toContain("no zig toolchain");
  });
});

// A task's worktree is the durable record of its work once nothing runs in it,
// so making, finding and removing one is asked of git itself.
const project = await mkdtemp(join(tmpdir(), "foreman-worktrees-"));
afterAll(() =>
  Promise.all(
    [project, `${project}.tasks`].map((path) => rm(path, { recursive: true, force: true })),
  ),
);

describe("Repository worktrees", () => {
  const branch = "foreman/ts-1";
  // Nested under a directory that does not exist, like the real
  // $XDG_DATA_HOME/foreman/worktrees/<project>/<task>.
  const path = `${project}.tasks/proj/ts-1`;
  const worktrees = () => run((repository) => repository.worktrees(project));

  test("cuts a new branch from HEAD into a worktree, and finds it again", async () => {
    await Bun.$`git -C ${project} init -q && git -C ${project} -c user.email=f@t -c user.name=f commit -q --allow-empty -m initial`.quiet();
    await run((repository) => repository.addWorktree(project, branch, path, undefined));

    expect(await worktrees()).toContainEqual({ path, branch, prunable: false });
  });

  test("checks out a branch that already exists, keeping its commits", async () => {
    await Bun.$`git -C ${path} -c user.email=f@t -c user.name=f commit -q --allow-empty -m work`.quiet();
    await run((repository) => repository.removeWorktree(project, path));
    expect((await worktrees()).map((worktree) => worktree.path)).not.toContain(path);

    await run((repository) => repository.addWorktree(project, branch, path, undefined));
    const log = await Bun.$`git -C ${path} log -1 --format=%s`.text();
    expect(log.trim()).toBe("work");
  });

  test("makes a worktree again where its directory was deleted by hand", async () => {
    await rm(path, { recursive: true, force: true });
    expect(await worktrees()).toContainEqual({ path, branch, prunable: true });

    await run((repository) => repository.addWorktree(project, branch, path, undefined));
    expect(await worktrees()).toContainEqual({ path, branch, prunable: false });
  });

  test("puts a worktree left detached back on its branch", async () => {
    await Bun.$`git -C ${path} switch -q --detach`.quiet();
    expect(await worktrees()).toContainEqual({ path, branch: undefined, prunable: false });

    await run((repository) => repository.restoreBranch(path, branch));
    expect(await worktrees()).toContainEqual({ path, branch, prunable: false });
  });

  test("refuses to switch away from commits the branch does not have", async () => {
    await Bun.$`git -C ${path} switch -q --detach && git -C ${path} -c user.email=f@t -c user.name=f commit -q --allow-empty -m stray`.quiet();

    const refused = await Effect.runPromise(
      Repository.use((repository) => repository.restoreBranch(path, branch)).pipe(
        Effect.flip,
        Effect.provide(Repository.Default),
      ),
    );
    expect(refused.detail).toContain("holds commits");
    // Still detached on the stray commit, so nothing was lost.
    expect((await Bun.$`git -C ${path} log -1 --format=%s`.text()).trim()).toBe("stray");
  });
});

describe("Repository's git", () => {
  // A host process gives git no identity of its own: the operator's comes from
  // the environment foreman runs in, ~/.gitconfig or GIT_* variables.
  test("commits a landing as the identity foreman's own environment names", async () => {
    const here = await mkdtemp(join(tmpdir(), "foreman-identity-"));
    const at = (...args: Array<string>) => Bun.$`git -C ${here} ${args}`.quiet().nothrow();
    const identity = {
      GIT_AUTHOR_NAME: "operator",
      GIT_AUTHOR_EMAIL: "operator@test",
      GIT_COMMITTER_NAME: "operator",
      GIT_COMMITTER_EMAIL: "operator@test",
    };
    const saved = Object.fromEntries(Object.keys(identity).map((key) => [key, process.env[key]]));
    Object.assign(process.env, identity);
    try {
      await at("init", "-q", "-b", "main");
      await at("config", "branch.autoSetupMerge", "always");
      await writeFile(join(here, "a.txt"), "a\n");
      await at("add", "a.txt");
      await at("commit", "-qm", "initial");
      await at("checkout", "-qb", "work");
      await writeFile(join(here, "b.txt"), "b\n");
      await at("add", "b.txt");
      await at("commit", "-qm", "work");
      await at("checkout", "-q", "main");

      expect(await merge(here, "work")).toMatchObject({ _tag: "Merged", verified: false });
      expect((await at("log", "-1", "--format=%ce")).stdout.toString().trim()).toBe(
        "operator@test",
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(here, { recursive: true, force: true });
      await rm(`${here}.grounds`, { recursive: true, force: true });
    }
  });
});

describe("Repository in branch mode", () => {
  const task = "foreman/ts-branch";

  /** A fresh checkout on `trunk` with one commit, and a git runner for it. */
  const checkout = async () => {
    const here = await mkdtemp(join(tmpdir(), "foreman-branch-mode-"));
    const sh = (...args: Array<string>) =>
      Bun.$`git -C ${here} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    await sh("init", "-q", "-b", "trunk");
    await sh("config", "branch.autoSetupMerge", "always");
    await writeFile(join(here, "a.txt"), "a\n");
    await sh("add", "a.txt");
    await sh("commit", "-qm", "initial");
    const head = async () => (await sh("symbolic-ref", "--short", "HEAD")).stdout.toString().trim();
    return { here, sh, head };
  };

  const ofCheckout = (here: string) => ({
    checkoutBranch: () => run((repository) => repository.checkoutBranch(here, task, undefined)),
    isFree: () => run((repository) => repository.isFree(here)),
    changes: () => run((repository) => repository.changes(here)),
    base: () => run((repository) => repository.base(here, task)),
    branches: () => run((repository) => repository.branches(here)),
    // Lands by the commit id the reviewer read, as the dispatcher does.
    merge: () =>
      run((repository) =>
        Effect.gen(function* () {
          const commit = yield* repository.tip(here, task);
          if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
          return yield* repository.merge(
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

  test("an untracked file makes the checkout dirty without holding it, and the branch switch refuses the checkout with a reason", async () => {
    const { here, head } = await checkout();
    const repo = ofCheckout(here);
    try {
      await writeFile(join(here, "notes.md"), "operator's\n");
      expect(await repo.isFree()).toEqual(clean);
      expect(await repo.changes()).toEqual(["notes.md"]);
      await expect(repo.checkoutBranch()).rejects.toThrow(/uncommitted changes/);
      expect(await head()).toBe("trunk");
    } finally {
      await rm(here, { recursive: true, force: true });
    }
  });

  test("the task branch holds the project busy, reads as work, and lands back onto the operator's branch", async () => {
    const { here, sh, head } = await checkout();
    const repo = ofCheckout(here);
    try {
      const fork = (await sh("rev-parse", "HEAD")).stdout.toString().trim();
      await repo.checkoutBranch();
      expect(await head()).toBe(task);
      expect(await repo.isFree()).toEqual({
        _tag: "Held",
        reason: "busy",
        branch: task,
        detail: `${task} is checked out here; other work waits until its task lands or ends`,
      });

      await writeFile(join(here, "b.txt"), "b\n");
      await sh("add", "b.txt");
      await sh("commit", "-qm", "work");

      // HEAD is the task's own work; the trunk is its upstream.
      expect(await repo.base()).toBe(fork);
      expect(await repo.branches()).toEqual([
        {
          branch: task,
          tip: (await sh("rev-parse", "HEAD")).stdout.toString().trim(),
          merged: false,
          empty: false,
          stale: undefined,
        },
      ]);

      expect(await repo.merge()).toMatchObject({ _tag: "Merged", verified: false });
      expect(await head()).toBe("trunk");
      expect(await repo.isFree()).toEqual(clean);
      expect((await sh("log", "-1", "--format=%s")).stdout.toString().trim()).toBe(`Merge ${task}`);
    } finally {
      await rm(here, { recursive: true, force: true });
      await rm(`${here}.grounds`, { recursive: true, force: true });
    }
  });

  test("names a checked-out task branch with no upstream in the project hold", async () => {
    const { here, sh } = await checkout();
    const repo = ofCheckout(here);
    try {
      await repo.checkoutBranch();
      await sh("branch", "--unset-upstream", task);

      expect(await repo.isFree()).toEqual({
        _tag: "Held",
        reason: "busy",
        branch: task,
        detail: `${task} records no branch it lands on: set one with git branch --set-upstream-to=<branch> ${task}; it is checked out here, so other work waits until it lands or ends`,
      });
      expect(await repo.branches()).toMatchObject([
        {
          branch: task,
          targetError: `${task} records no branch it lands on: set one with git branch --set-upstream-to=<branch> ${task}`,
        },
      ]);
    } finally {
      await rm(here, { recursive: true, force: true });
      await rm(`${here}.grounds`, { recursive: true, force: true });
    }
  });

  test("a landing holds while the task branch has uncommitted edits, and stays on it", async () => {
    const { here, sh, head } = await checkout();
    const repo = ofCheckout(here);
    try {
      await repo.checkoutBranch();
      await writeFile(join(here, "b.txt"), "b\n");
      await sh("add", "b.txt");
      await sh("commit", "-qm", "work");
      await writeFile(join(here, "left.txt"), "leftover\n");
      expect(await repo.merge()).toMatchObject({ _tag: "Held", reason: "dirty" });
      expect(await head()).toBe(task);
    } finally {
      await rm(here, { recursive: true, force: true });
    }
  });
});

describe("Repository in branch mode, after the task's run", () => {
  const task = "foreman/ts-after";

  const checkout = async () => {
    const here = await mkdtemp(join(tmpdir(), "foreman-branch-after-"));
    const sh = (...args: Array<string>) =>
      Bun.$`git -C ${here} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    await sh("init", "-q", "-b", "trunk");
    await sh("config", "branch.autoSetupMerge", "always");
    await writeFile(join(here, "a.txt"), "a\n");
    await sh("add", "a.txt");
    await sh("commit", "-qm", "initial");
    await run((repository) => repository.checkoutBranch(here, task, undefined));
    await writeFile(join(here, "b.txt"), "b\n");
    await sh("add", "b.txt");
    await sh("commit", "-qm", "work");
    const head = async () => (await sh("symbolic-ref", "--short", "HEAD")).stdout.toString().trim();
    const tip = async (ref: string) => (await sh("rev-parse", ref)).stdout.toString().trim();
    return { here, sh, head, tip };
  };
  const leave = (here: string) => run((repository) => repository.leaveBranch(here, task));
  const cleanup = (here: string) =>
    Promise.all([here, `${here}.grounds`].map((p) => rm(p, { recursive: true, force: true })));

  test("ending the task puts the operator's branch back and keeps the task's commits", async () => {
    const { here, head, tip } = await checkout();
    try {
      const work = await tip(task);
      expect(await leave(here)).toBe("left");
      expect(await head()).toBe("trunk");
      expect(await tip(task)).toBe(work);
      expect(await run((repository) => repository.isFree(here))).toEqual(clean);
      // Leaving is idempotent: a checkout on another branch is left alone.
      expect(await leave(here)).toBe("elsewhere");
    } finally {
      await cleanup(here);
    }
  });

  test("ending the task with uncommitted edits stays on its branch, still busy", async () => {
    const { here, head } = await checkout();
    try {
      await writeFile(join(here, "half.txt"), "half\n");
      expect(await leave(here)).toBe("dirty");
      expect(await head()).toBe(task);
      expect(await run((repository) => repository.isFree(here))).toMatchObject({
        reason: "busy",
        branch: task,
      });
    } finally {
      await cleanup(here);
    }
  });

  test("a landing that breaks the project leaves the operator's branch out, and the next author resumes the branch", async () => {
    const { here, head, tip } = await checkout();
    try {
      const work = await tip(task);
      expect(
        await run((repository) =>
          repository.merge(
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
      expect(await head()).toBe("trunk");

      await run((repository) => repository.checkoutBranch(here, task, undefined));
      expect(await head()).toBe(task);
      expect(await tip("HEAD")).toBe(work);
      expect(await tip(`${task}@{upstream}`)).toBe(await tip("trunk"));
    } finally {
      await cleanup(here);
    }
  });

  test("foreman never commits in the checkout once it is off the task's branch", async () => {
    const { here, head, tip } = await checkout();
    try {
      await leave(here);
      await writeFile(join(here, "operator.txt"), "mine\n");
      const before = await tip("trunk");
      expect(await run((repository) => repository.holdsWork(here, task))).toBe(false);
      await expect(run((repository) => repository.commitWork(here, task, "WIP"))).rejects.toThrow(
        /not on foreman\/ts-after/,
      );
      expect(await head()).toBe("trunk");
      expect(await tip("trunk")).toBe(before);
    } finally {
      await cleanup(here);
    }
  });
});

describe("Repository.remove on a branch with a worktree", () => {
  let root = "";
  let checkout = "";
  let worktree = "";
  const branch = "foreman/ts-1";
  const sh = (cwd: string, script: string) => Bun.$`sh -c ${script}`.cwd(cwd).quiet().nothrow();
  const branchExists = async () =>
    (
      await Bun.$`git -C ${checkout} rev-parse --verify --quiet refs/heads/${branch}`
        .quiet()
        .nothrow()
    ).exitCode === 0;
  const worktreeExists = async () =>
    (await run((repository) => repository.worktrees(checkout))).some(
      (entry) => entry.path === worktree,
    );
  const remove = () => run((repository) => repository.remove(checkout, branch));

  // A branch merged into the checkout whose worktree is still registered, with
  // a gitignored directory in it the way a bun install leaves one.
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "foreman-remove-"));
    checkout = join(root, "checkout");
    worktree = join(root, "tasks", "ts-1");
    await mkdir(checkout, { recursive: true });
    await sh(
      checkout,
      "git init -q && printf 'node_modules/\\n' > .gitignore && printf 'tracked\\n' > tracked.txt && " +
        "git add . && git -c user.email=f@t -c user.name=f commit -q -m base",
    );
    await run((repository) => repository.addWorktree(checkout, branch, worktree, undefined));
    await sh(
      worktree,
      "printf 'work\\n' > work.txt && git add work.txt && " +
        "git -c user.email=f@t -c user.name=f commit -q -m work && " +
        "mkdir -p node_modules/pkg && printf 'x\\n' > node_modules/pkg/index.js",
    );
    await sh(checkout, `git -c user.email=f@t -c user.name=f merge -q --no-ff ${branch} -m merge`);
  });

  afterEach(() => rm(root, { recursive: true, force: true }));

  test("takes a clean merged worktree down with its branch", async () => {
    expect(await remove()).toBe(true);
    expect(await worktreeExists()).toBe(false);
    expect(await branchExists()).toBe(false);
  });

  test("keeps a merged worktree holding an uncommitted edit", async () => {
    await sh(worktree, "printf 'edit\\n' >> tracked.txt");

    expect(await remove()).toBe(false);
    expect(await worktreeExists()).toBe(true);
    expect(await branchExists()).toBe(true);
  });

  test("keeps a merged worktree holding an untracked file", async () => {
    await sh(worktree, "printf 'new\\n' > untracked.txt");

    expect(await remove()).toBe(false);
    expect(await worktreeExists()).toBe(true);
    expect(await branchExists()).toBe(true);
  });
});

describe("Repository landing by fast-forward", () => {
  const task = "foreman/ts-ff";

  const checkout = async () => {
    const here = await mkdtemp(join(tmpdir(), "foreman-ff-"));
    const sh = (...args: Array<string>) =>
      Bun.$`git -C ${here} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    await sh("init", "-q", "-b", "trunk");
    await sh("config", "branch.autoSetupMerge", "always");
    await writeFile(join(here, "a.txt"), "a\n");
    await sh("add", "a.txt");
    await sh("commit", "-qm", "initial");
    await sh("branch", task);
    const out = async (...args: Array<string>) => (await sh(...args)).stdout.toString().trim();
    return { here, sh, out };
  };

  const land = (here: string) =>
    run((repository) =>
      Effect.gen(function* () {
        const commit = yield* repository.tip(here, task);
        if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
        return yield* repository.merge(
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
  const branchOf = async (here: string) =>
    (await run((repository) => repository.branches(here))).find((entry) => entry.branch === task);

  test("puts the approved commit itself on the trunk, with no merge commit", async () => {
    const { here, sh, out } = await checkout();
    await sh("checkout", "-q", task);
    await writeFile(join(here, "b.txt"), "b\n");
    await sh("add", "b.txt");
    await sh("commit", "-qm", "work");
    await sh("checkout", "-q", "trunk");
    const work = await out("rev-parse", task);
    expect(await branchOf(here)).toMatchObject({ merged: false, empty: false });

    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    expect(await out("rev-parse", "HEAD")).toBe(work);
    // The branch that landed by fast-forward holds work, though its tip sits
    // on the trunk's first-parent line.
    expect(await branchOf(here)).toMatchObject({ merged: true, empty: false });
  });

  test("a fast-forward-landed branch whose reflog is gone still reads as work", async () => {
    const { here, sh, out } = await checkout();
    await sh("checkout", "-q", task);
    await writeFile(join(here, "b.txt"), "b\n");
    await sh("add", "b.txt");
    await sh("commit", "-qm", "work");
    await sh("checkout", "-q", "trunk");
    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    await rm(join(here, ".git", "logs", "refs", "heads", "foreman"), {
      recursive: true,
      force: true,
    });
    expect((await sh("reflog", "show", `refs/heads/${task}`, "--")).stdout.toString().trim()).toBe(
      "",
    );

    // With no record of where the branch was created, nothing proves it is empty.
    expect(await out("rev-parse", "HEAD")).toBe(await out("rev-parse", task));
    expect(await branchOf(here)).toMatchObject({ merged: true, empty: false });
  });

  test("refuses a branch the trunk moved past, and moves nothing", async () => {
    const { here, sh, out } = await checkout();
    await sh("checkout", "-q", task);
    await writeFile(join(here, "b.txt"), "b\n");
    await sh("add", "b.txt");
    await sh("commit", "-qm", "work");
    await sh("checkout", "-q", "trunk");
    await writeFile(join(here, "c.txt"), "c\n");
    await sh("add", "c.txt");
    await sh("commit", "-qm", "trunk moved");
    const before = await out("rev-parse", "HEAD");

    expect(await land(here)).toMatchObject({ _tag: "Rejected" });
    expect(await out("rev-parse", "HEAD")).toBe(before);
  });

  test("reads a branch nobody committed to as empty, though the trunk moved on", async () => {
    const { here, sh } = await checkout();
    await writeFile(join(here, "c.txt"), "c\n");
    await sh("add", "c.txt");
    await sh("commit", "-qm", "trunk moved");
    expect(await branchOf(here)).toMatchObject({ merged: true, empty: true });
  });
});

describe("Repository against a remote", () => {
  const task = "foreman/ts-pr";

  // A checkout whose `origin` is a bare repository on this machine, with the
  // task's branch checked out in a worktree as the fleet makes it.
  const remote = async () => {
    const root = await mkdtemp(join(tmpdir(), "foreman-remote-"));
    const origin = join(root, "origin.git");
    const here = join(root, "checkout");
    const tree = join(root, "worktree");
    const sh = (directory: string, ...args: Array<string>) =>
      Bun.$`git -C ${directory} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    await Bun.$`git init -q --bare -b trunk ${origin}`.quiet();
    await Bun.$`git init -q -b trunk ${here}`.quiet();
    await sh(here, "config", "branch.autoSetupMerge", "always");
    await writeFile(join(here, "a.txt"), "a\n");
    await sh(here, "add", "a.txt");
    await sh(here, "commit", "-qm", "initial");
    await sh(here, "remote", "add", "origin", origin);
    await sh(here, "push", "-q", "origin", "trunk");
    await sh(here, "worktree", "add", "-q", "-b", task, tree);
    await writeFile(join(tree, "b.txt"), "b\n");
    await sh(tree, "add", "b.txt");
    await sh(tree, "commit", "-qm", "work");
    const out = async (directory: string, ...args: Array<string>) =>
      (await sh(directory, ...args)).stdout.toString().trim();
    return { root, origin, here, tree, sh, out };
  };

  test("push puts the commit on the remote branch, and a repeat changes nothing", async () => {
    const { root, origin, here, out } = await remote();
    const work = await out(here, "rev-parse", task);

    await run((repository) => repository.push(here, work, task));
    await run((repository) => repository.push(here, work, task));

    expect(await out(origin, "rev-parse", task)).toBe(work);
    await rm(root, { recursive: true, force: true });
  });

  test("push to a named remote puts the branch there and leaves origin alone", async () => {
    const { root, origin, here, out, sh } = await remote();
    const forge = join(root, "forge.git");
    await Bun.$`git init -q --bare ${forge}`.quiet();
    await sh(here, "remote", "add", "forge", forge);
    const work = await out(here, "rev-parse", task);

    await run((repository) => repository.push(here, work, task, "forge"));

    expect(await out(forge, "rev-parse", task)).toBe(work);
    expect(await out(origin, "branch", "--list", task)).toBe("");
    await rm(root, { recursive: true, force: true });
  });

  test("pushUrls lists where pushes go, not the fetch URL, and every push URL of the remote", async () => {
    const { root, here, sh } = await remote();
    await sh(here, "remote", "add", "forge", "ssh://forge.example.net/r.git");
    await sh(here, "config", "remote.forge.pushurl", "https://github.com/o/r.git");
    await sh(here, "config", "--add", "remote.forge.pushurl", "https://codeberg.org/o/r.git");

    expect(await run((repository) => repository.pushUrls(here, "forge"))).toEqual([
      "https://github.com/o/r.git",
      "https://codeberg.org/o/r.git",
    ]);
    await rm(root, { recursive: true, force: true });
  });

  test("pushUrls follows a pushInsteadOf rewrite to the public URL it sends to", async () => {
    const { root, here, sh } = await remote();
    await sh(here, "remote", "add", "forge", "ssh://forge.example.net/r.git");
    await sh(here, "config", "url.https://github.com/o/.pushInsteadOf", "ssh://forge.example.net/");

    expect(await run((repository) => repository.pushUrls(here, "forge"))).toEqual([
      "https://github.com/o/r.git",
    ]);
    await rm(root, { recursive: true, force: true });
  });

  test("pushUrls is undefined for a remote the checkout does not have", async () => {
    const { root, here } = await remote();
    expect(await run((repository) => repository.pushUrls(here, "forge"))).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });

  test("fetchBranch fast-forwards the worktree that has the branch out", async () => {
    const { root, origin, here, tree, sh, out } = await remote();
    await sh(tree, "push", "-q", "origin", task);
    // Somebody else adds a commit to the PR on the remote.
    const other = join(root, "other");
    await Bun.$`git clone -q -b ${task} ${origin} ${other}`.quiet();
    await writeFile(join(other, "c.txt"), "c\n");
    await sh(other, "add", "c.txt");
    await sh(other, "commit", "-qm", "theirs");
    await sh(other, "push", "-q", "origin", task);
    const theirs = await out(other, "rev-parse", "HEAD");

    expect(await run((repository) => repository.fetchBranch(here, task))).toBe("Updated");
    expect(await out(here, "rev-parse", task)).toBe(theirs);
    expect(await out(tree, "status", "--porcelain")).toBe("");
    await rm(root, { recursive: true, force: true });
  });

  test("fetchBranch leaves a branch alone when the remote one was rewritten", async () => {
    const { root, origin, here, tree, sh, out } = await remote();
    await sh(tree, "push", "-q", "origin", task);
    const ours = await out(here, "rev-parse", task);
    const other = join(root, "other");
    await Bun.$`git clone -q -b ${task} ${origin} ${other}`.quiet();
    await sh(other, "reset", "-q", "--hard", "HEAD~1");
    await writeFile(join(other, "d.txt"), "d\n");
    await sh(other, "add", "d.txt");
    await sh(other, "commit", "-qm", "rewritten");
    await sh(other, "push", "-q", "--force", "origin", task);

    expect(await run((repository) => repository.fetchBranch(here, task))).toBe("Diverged");
    expect(await out(here, "rev-parse", task)).toBe(ours);
    await rm(root, { recursive: true, force: true });
  });

  test("trunkBranch names the branch a pull request merges into", async () => {
    const { root, here } = await remote();
    expect(await run((repository) => repository.trunkBranch(here, task))).toBe("trunk");
    await rm(root, { recursive: true, force: true });
  });
});

describe("Repository landing onto a named branch", () => {
  const task = "foreman/ts-onto";

  // The operator's checkout has `trunk` out; `develop` is ahead of it and out
  // nowhere. The task's branch is cut for `develop` in a worktree.
  const checkout = async (onto: string | undefined) => {
    const root = await mkdtemp(join(tmpdir(), "foreman-onto-"));
    const here = join(root, "checkout");
    const tree = join(root, "worktree");
    const sh = (directory: string, ...args: Array<string>) =>
      Bun.$`git -C ${directory} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    const out = async (directory: string, ...args: Array<string>) =>
      (await sh(directory, ...args)).stdout.toString().trim();
    await Bun.$`git init -q -b trunk ${here}`.quiet();
    await writeFile(join(here, "a.txt"), "a\n");
    await sh(here, "add", "a.txt");
    await sh(here, "commit", "-qm", "initial");
    await sh(here, "checkout", "-q", "-b", "develop");
    await writeFile(join(here, "dev.txt"), "dev\n");
    await sh(here, "add", "dev.txt");
    await sh(here, "commit", "-qm", "develop");
    await sh(here, "checkout", "-q", "trunk");
    await run((repository) => repository.addWorktree(here, task, tree, onto));
    await writeFile(join(tree, "b.txt"), "b\n");
    await sh(tree, "add", "b.txt");
    await sh(tree, "commit", "-qm", "work");
    return { root, here, tree, sh, out };
  };

  const land = (here: string, verify?: string) =>
    run((repository) =>
      Effect.gen(function* () {
        const commit = yield* repository.tip(here, task);
        if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
        return yield* repository.merge(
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
  const branchOf = async (here: string) =>
    (await run((repository) => repository.branches(here))).find((entry) => entry.branch === task);

  test("cuts the branch from the tip of onto, and reads onto as its trunk and its pull request's base", async () => {
    const { root, here, out } = await checkout("develop");
    const develop = await out(here, "rev-parse", "develop");
    expect(await out(here, "rev-parse", `${task}~1`)).toBe(develop);
    expect(await out(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("develop");
    expect(await run((repository) => repository.base(here, task))).toBe(develop);
    expect(await run((repository) => repository.trunkBranch(here, task))).toBe("develop");
    await rm(root, { recursive: true, force: true });
  });

  test("lands onto a branch no checkout has out: moves the ref, leaves the checkout and its uncommitted work alone", async () => {
    const { root, here, out } = await checkout("develop");
    // The operator edits a tracked file and has an untracked copy of the
    // path the branch adds, which a fast-forward of the checkout would refuse.
    await writeFile(join(here, "a.txt"), "edited\n");
    await writeFile(join(here, "b.txt"), "the operator's own\n");
    const head = await out(here, "rev-parse", "HEAD");
    const status = await out(here, "status", "--porcelain");
    const develop = await out(here, "rev-parse", "develop");
    const work = await out(here, "rev-parse", task);

    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    expect(await out(here, "rev-parse", "develop^1")).toBe(develop);
    expect(await out(here, "rev-parse", "develop^2")).toBe(work);
    expect(await out(here, "rev-parse", "HEAD")).toBe(head);
    expect(await out(here, "symbolic-ref", "--short", "HEAD")).toBe("trunk");
    expect(await out(here, "status", "--porcelain")).toBe(status);
    expect(await Bun.file(join(here, "b.txt")).text()).toBe("the operator's own\n");
    // Measured against develop, not against the checkout's trunk.
    expect(await branchOf(here)).toMatchObject({ merged: true, empty: false });
    // A second landing finds the commit on develop already.
    expect(await land(here)).toEqual({ _tag: "Present" });
    await rm(root, { recursive: true, force: true });
    await rm(`${here}.grounds`, { recursive: true, force: true });
  });

  test("holds a landing whose target moved while it was proved, and moves nothing", async () => {
    const { root, here, out } = await checkout("develop");
    const head = await out(here, "rev-parse", "HEAD");
    // The verify command moves develop under the landing, as an operator's
    // commit there would.
    const verify = `git update-ref refs/heads/develop HEAD^2`;
    expect(await land(here, verify)).toMatchObject({
      _tag: "Held",
      detail: expect.stringContaining("develop moved while"),
    });
    expect(await out(here, "rev-parse", "develop")).toBe(await out(here, "rev-parse", task));
    expect(await out(here, "rev-parse", "HEAD")).toBe(head);
    await rm(root, { recursive: true, force: true });
    await rm(`${here}.grounds`, { recursive: true, force: true });
  });

  test("lands onto the branch the checkout has out by fast-forwarding the checkout, as before", async () => {
    const { root, here, out } = await checkout("trunk");
    const work = await out(here, "rev-parse", task);
    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    expect(await out(here, "rev-parse", "HEAD^2")).toBe(work);
    expect(await Bun.file(join(here, "b.txt")).text()).toBe("b\n");
    expect(await out(here, "status", "--porcelain")).toBe("");
    await rm(root, { recursive: true, force: true });
    await rm(`${here}.grounds`, { recursive: true, force: true });
  });

  test("holds a landing whose target does not exist, and names it", async () => {
    const { root, here, sh } = await checkout("develop");
    await sh(here, "branch", "-q", "-D", "develop");
    expect(await land(here)).toEqual({
      _tag: "Held",
      reason: "noBranch",
      detail: "develop, the branch this project's work lands on, does not exist",
    });
    // Nothing can be measured against a missing target, so the branch reads as work.
    expect(await branchOf(here)).toMatchObject({
      merged: false,
      empty: false,
      stale: undefined,
      targetError: "develop, the branch this project's work lands on, does not exist",
    });
    await rm(root, { recursive: true, force: true });
  });

  test("lands onto a branch another worktree has out by fast-forwarding that worktree", async () => {
    const { root, here, sh, out } = await checkout("develop");
    const other = join(root, "develop");
    await sh(here, "worktree", "add", "-q", other, "develop");
    const work = await out(here, "rev-parse", task);
    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    expect(await out(other, "rev-parse", "HEAD^2")).toBe(work);
    // The worktree's files follow its branch, as a moved ref alone would not do.
    expect(await out(other, "status", "--porcelain")).toBe("");
    expect(await Bun.file(join(other, "b.txt")).text()).toBe("b\n");
    await rm(root, { recursive: true, force: true });
    await rm(`${here}.grounds`, { recursive: true, force: true });
  });

  test("pushing the branch keeps onto as the branch it lands on", async () => {
    const { root, here, sh, out } = await checkout("develop");
    const origin = join(root, "origin.git");
    await Bun.$`git init -q --bare ${origin}`.quiet();
    await sh(here, "remote", "add", "origin", origin);
    await run((repository) =>
      Effect.gen(function* () {
        const commit = yield* repository.tip(here, task);
        if (commit === undefined) return yield* Effect.die(`${task} has no tip`);
        yield* repository.push(here, commit, task);
      }),
    );
    expect(await out(origin, "rev-parse", task)).toBe(await out(here, "rev-parse", task));
    expect(await run((repository) => repository.trunkBranch(here, task))).toBe("develop");
    await rm(root, { recursive: true, force: true });
  });

  test("cut with no onto, a branch records the branch the checkout had out, and lands there after the checkout moves", async () => {
    const { root, here, sh, out } = await checkout(undefined);
    expect(await out(here, "rev-parse", "--abbrev-ref", `${task}@{upstream}`)).toBe("trunk");
    const trunk = await out(here, "rev-parse", "trunk");
    await sh(here, "checkout", "-q", "develop");
    const develop = await out(here, "rev-parse", "develop");
    expect(await land(here)).toMatchObject({ _tag: "Merged", verified: false });
    expect(await out(here, "rev-parse", "trunk^1")).toBe(trunk);
    expect(await out(here, "rev-parse", "develop")).toBe(develop);
    await rm(root, { recursive: true, force: true });
    await rm(`${here}.grounds`, { recursive: true, force: true });
  });

  test("a branch that records no target holds its landing, and names the branch", async () => {
    const { root, here, sh } = await checkout("develop");
    await sh(here, "branch", "--unset-upstream", task);
    const reason = noTarget(task);
    expect(await land(here)).toEqual({ _tag: "Held", reason: "noBranch", detail: reason });
    const refused = await Effect.runPromise(
      Repository.use((repository) => repository.trunkBranch(here, task)).pipe(
        Effect.flip,
        Effect.provide(Repository.Default),
      ),
    );
    expect(refused.detail).toBe(reason);
    // Nothing can be measured against no target, so the branch reads as work.
    expect(await branchOf(here)).toMatchObject({
      merged: false,
      empty: false,
      stale: undefined,
      targetError: reason,
    });
    await rm(root, { recursive: true, force: true });
  });

  test("branch-only mode refuses a checkout that does not have the target out, and names both", async () => {
    const { root, here, out } = await checkout("develop");
    const other = "foreman/ts-other";
    const refused = await Effect.runPromise(
      Repository.use((repository) => repository.checkoutBranch(here, other, "develop")).pipe(
        Effect.flip,
        Effect.provide(Repository.Default),
      ),
    );
    expect(refused.detail).toBe(
      "work in this checkout lands on develop, but the checkout has trunk out: check develop out",
    );
    expect(await out(here, "symbolic-ref", "--short", "HEAD")).toBe("trunk");
    await rm(root, { recursive: true, force: true });
  });
});

describe("Repository.catchUp", () => {
  const task = "foreman/ts-behind";

  // The operator's checkout has `trunk` out, and the task's worktree is cut
  // from it. `advance` moves trunk on after the cut, as other landings do.
  const behind = async () => {
    const root = await mkdtemp(join(tmpdir(), "foreman-catchup-"));
    const here = join(root, "checkout");
    const tree = join(root, "worktree");
    const sh = (directory: string, ...args: Array<string>) =>
      Bun.$`git -C ${directory} -c user.email=f@t -c user.name=f ${args}`.quiet().nothrow();
    const out = async (directory: string, ...args: Array<string>) =>
      (await sh(directory, ...args)).stdout.toString().trim();
    const commit = async (directory: string, file: string, text: string) => {
      await writeFile(join(directory, file), text);
      await sh(directory, "add", file);
      await sh(directory, "commit", "-qm", `write ${file}`);
    };
    await Bun.$`git init -q -b trunk ${here}`.quiet();
    await sh(here, "config", "user.email", "f@t");
    await sh(here, "config", "user.name", "f");
    await commit(here, "a.txt", "a\n");
    await run((repository) => repository.addWorktree(here, task, tree, undefined));
    const advance = () => commit(here, "trunk.txt", "trunk\n");
    const catchUp = () => run((repository) => repository.catchUp(tree, task));
    const branchOf = async () => (await branches(here)).find((branch) => branch.branch === task);
    return { root, here, tree, sh, out, commit, advance, catchUp, branchOf };
  };

  test("leaves a branch that has every trunk commit alone", async () => {
    const { root, catchUp } = await behind();
    expect(await catchUp()).toEqual({ _tag: "Current" });
    await rm(root, { recursive: true, force: true });
  });

  test("merges trunk into a branch with work, and the review diff keeps only that work", async () => {
    const { root, here, tree, out, commit, advance, catchUp, branchOf } = await behind();
    await commit(tree, "b.txt", "b\n");
    await advance();

    const caught = await catchUp();
    expect(caught).toMatchObject({ _tag: "Merged", target: "trunk", behind: 1 });
    expect(await out(tree, "log", "-1", "--format=%s")).toBe(`Merge trunk into ${task}`);
    expect(caught._tag === "Merged" && caught.commit).toBe(await out(tree, "rev-parse", "HEAD"));
    const base = await run((repository) => repository.base(here, task));
    expect(base).toBe(await out(here, "rev-parse", "trunk"));
    expect(await out(tree, "diff", "--name-only", base ?? "", "HEAD")).toBe("b.txt");
    expect(await branchOf()).toMatchObject({ merged: false, empty: false });
    await rm(root, { recursive: true, force: true });
  });

  test("cuts a branch with no work again at trunk's tip, so it still reads as empty", async () => {
    const { root, here, tree, out, advance, catchUp, branchOf } = await behind();
    await advance();

    expect(await catchUp()).toEqual({ _tag: "Recut", target: "trunk", behind: 1 });
    expect(await out(tree, "rev-parse", "HEAD")).toBe(await out(here, "rev-parse", "trunk"));
    expect(await out(tree, "branch", "--show-current")).toBe(task);
    expect(await out(tree, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("trunk");
    expect(await branchOf()).toMatchObject({ merged: true, empty: true });
    await rm(root, { recursive: true, force: true });
  });

  test("starts no merge that would conflict, and names the paths", async () => {
    const { root, here, tree, out, commit, catchUp } = await behind();
    await commit(tree, "a.txt", "branch\n");
    await commit(here, "a.txt", "trunk\n");
    const before = await out(tree, "rev-parse", "HEAD");

    expect(await catchUp()).toEqual({
      _tag: "Conflicts",
      target: "trunk",
      behind: 1,
      paths: ["a.txt"],
    });
    expect(await out(tree, "rev-parse", "HEAD")).toBe(before);
    expect(await out(tree, "status", "--porcelain")).toBe("");
    await rm(root, { recursive: true, force: true });
  });

  test("backs out a merge a hook refused, and says why", async () => {
    const { root, here, tree, out, commit, advance, catchUp } = await behind();
    await commit(tree, "b.txt", "b\n");
    await advance();
    const hook = join(here, ".git", "hooks", "pre-merge-commit");
    await writeFile(hook, "#!/bin/sh\necho no merges today >&2\nexit 1\n", { mode: 0o755 });
    const before = await out(tree, "rev-parse", "HEAD");

    const caught = await catchUp();
    expect(caught).toMatchObject({ _tag: "Refused", target: "trunk", behind: 1 });
    expect(caught._tag === "Refused" && caught.detail).toContain("no merges today");
    expect(await out(tree, "rev-parse", "HEAD")).toBe(before);
    expect(await out(tree, "status", "--porcelain")).toBe("");
    await rm(root, { recursive: true, force: true });
  });

  test("merges nothing over uncommitted work", async () => {
    const { root, tree, out, commit, advance, catchUp } = await behind();
    await commit(tree, "b.txt", "b\n");
    await writeFile(join(tree, "half.txt"), "half done\n");
    await advance();
    const before = await out(tree, "rev-parse", "HEAD");

    expect(await catchUp()).toEqual({ _tag: "Uncommitted", target: "trunk", behind: 1 });
    expect(await out(tree, "rev-parse", "HEAD")).toBe(before);
    await rm(root, { recursive: true, force: true });
  });
});

describe("Repository.commitsSince", () => {
  test("counts what a branch took after a date, by when it took it", async () => {
    const root = await mkdtemp(join(tmpdir(), "foreman-since-"));
    const sh = (date: string, ...args: Array<string>) =>
      Bun.$`git -C ${root} -c user.email=f@t -c user.name=f ${args}`
        .env({ ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
        .quiet()
        .nothrow();
    await Bun.$`git init -q -b trunk ${root}`.quiet();
    await sh("2026-01-01T00:00:00Z", "commit", "-q", "--allow-empty", "-m", "first");
    // An old commit merged late: taken after the date, though written before it.
    await sh("2026-01-02T00:00:00Z", "switch", "-q", "-c", "side");
    await sh("2026-01-02T00:00:00Z", "commit", "-q", "--allow-empty", "-m", "old work");
    await sh("2026-03-01T00:00:00Z", "switch", "-q", "trunk");
    await sh("2026-03-01T00:00:00Z", "merge", "-q", "--no-ff", "-m", "late merge", "side");
    const since = (date: string) =>
      run((repository) => repository.commitsSince(root, "trunk", new Date(date)));

    expect(await since("2026-02-01T00:00:00Z")).toBe(2);
    expect(await since("2026-04-01T00:00:00Z")).toBe(0);
    expect(await since("2025-01-01T00:00:00Z")).toBeUndefined();
    expect(
      await run((repository) => repository.commitsSince(root, "missing", new Date())),
    ).toBeUndefined();
    await rm(root, { recursive: true, force: true });
  });
});

describe("detached worktrees", () => {
  let repo: string;
  let folder: string;
  const g = (cwd: string, ...args: Array<string>) => Bun.$`git -C ${cwd} ${args}`.quiet();

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "foreman-detached-"));
    folder = `${repo}.trees`;
    await mkdir(folder);
    await g(repo, "init", "-q", "-b", "main");
    await g(repo, "config", "user.email", "foreman@test");
    await g(repo, "config", "user.name", "foreman");
    await writeFile(join(repo, "a.txt"), "a\n");
    await g(repo, "add", "a.txt");
    await g(repo, "commit", "-qm", "initial");
  });
  afterEach(() =>
    Promise.all([repo, folder].map((path) => rm(path, { recursive: true, force: true }))),
  );

  const stray = () => run((repository) => repository.detachedWorktrees(repo, folder));
  const removeIfSpent = (path: string) => run((repository) => repository.removeIfSpent(repo, path));

  test("lists a worktree with no branch under the folder, and none elsewhere", async () => {
    const tree = join(folder, "ts-done");
    await g(repo, "worktree", "add", "--detach", tree);
    await g(repo, "worktree", "add", "-b", "foreman/ts-live", join(folder, "ts-live"));
    await g(repo, "worktree", "add", "--detach", `${repo}.elsewhere`);

    expect(await stray()).toEqual([tree]);
    await rm(`${repo}.elsewhere`, { recursive: true, force: true });
  });

  test("removes a clean detached worktree whose commit a branch holds", async () => {
    const tree = join(folder, "ts-done");
    await g(repo, "worktree", "add", "--detach", tree);

    expect(await removeIfSpent(tree)).toBe(true);
    expect(await stray()).toEqual([]);
  });

  test("keeps a worktree with uncommitted work, and one whose commit no branch holds", async () => {
    const dirty = join(folder, "ts-dirty");
    await g(repo, "worktree", "add", "--detach", dirty);
    await writeFile(join(dirty, "notes.txt"), "unsaved\n");
    const lonely = join(folder, "ts-lonely");
    await g(repo, "worktree", "add", "--detach", lonely);
    await writeFile(join(lonely, "b.txt"), "b\n");
    await g(lonely, "add", "b.txt");
    await g(lonely, "commit", "-qm", "only here");

    expect(await removeIfSpent(dirty)).toBe(false);
    expect(await removeIfSpent(lonely)).toBe(false);
    expect((await stray()).toSorted()).toEqual([dirty, lonely]);
  });
});

describe("Repository commit tracing", () => {
  const trace = async () => {
    const root = await mkdtemp(join(tmpdir(), "foreman-trace-"));
    const sh = async (...args: Array<string>) => {
      const out = await Bun.$`git -C ${root} ${args}`.quiet();
      return out.stdout.toString().trim();
    };
    await sh("init", "-q", "-b", "main");
    await sh("config", "user.email", "foreman@test");
    await sh("config", "user.name", "foreman");
    const commit = async (file: string, body: string) => {
      await writeFile(join(root, file), body);
      await sh("add", file);
      await sh("commit", "-qm", `write ${file}`);
      return sh("rev-parse", "HEAD");
    };
    return { root, sh, commit };
  };

  test("reads a branch's commits beyond its fork point, each with a patch id", async () => {
    const { root, sh, commit } = await trace();
    try {
      await commit("base.txt", "base\n");
      await sh("checkout", "-q", "-b", "work");
      const one = await commit("one.txt", "one\n");
      const two = await commit("two.txt", "two\n");
      const fork = await run((repository) => repository.forkPoint(root, "HEAD", "refs/heads/main"));
      expect(fork).toBe(await sh("rev-parse", "main"));
      const range = await run((repository) => repository.commitsBetween(root, fork!, "HEAD"));
      expect(range.map((entry) => entry.commit)).toEqual([one, two]);
      expect(range.every((entry) => /^[0-9a-f]{40}$/.test(entry.patchId ?? ""))).toBe(true);
      const alone = await run((repository) => repository.patchIdOf(root, two));
      expect(alone).toBe(range[1]!.patchId);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a cherry-picked commit has the patch id of its original, and counts as reached", async () => {
    const { root, sh, commit } = await trace();
    try {
      await commit("base.txt", "base\n");
      await sh("checkout", "-q", "-b", "work");
      const picked = await commit("feature.txt", "feature\n");
      await sh("checkout", "-q", "main");
      await commit("other.txt", "other\n");
      expect(await run((repository) => repository.reached(root, picked, "refs/heads/main"))).toBe(
        "unmerged",
      );
      await sh("cherry-pick", picked);
      const copy = await sh("rev-parse", "HEAD");
      expect(copy).not.toBe(picked);
      expect(await run((repository) => repository.patchIdOf(root, copy))).toBe(
        await run((repository) => repository.patchIdOf(root, picked)),
      );
      expect(await run((repository) => repository.reached(root, picked, "refs/heads/main"))).toBe(
        "equivalent",
      );
      expect(await run((repository) => repository.reached(root, copy, "refs/heads/main"))).toBe(
        "merged",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a run's range leaves out commits that predate it, and committedAt reads a commit's time", async () => {
    const { root, sh, commit } = await trace();
    try {
      const date = (when: string) => ({
        GIT_AUTHOR_DATE: when,
        GIT_COMMITTER_DATE: when,
      });
      await commit("base.txt", "base\n");
      await sh("checkout", "-q", "-b", "work");
      const earlier = await Bun.$`git -C ${root} commit -q --allow-empty -m earlier`
        .env({ ...process.env, ...date("2026-01-01T10:00:00Z") })
        .quiet();
      expect(earlier.exitCode).toBe(0);
      const old = await sh("rev-parse", "HEAD");
      await Bun.$`git -C ${root} commit -q --allow-empty -m later`
        .env({ ...process.env, ...date("2026-01-01T12:00:00Z") })
        .quiet();
      const recent = await sh("rev-parse", "HEAD");
      const fork = await sh("rev-parse", "main");
      const since = new Date("2026-01-01T11:00:00Z");
      const all = await run((repository) => repository.commitsBetween(root, fork, "HEAD"));
      const bounded = await run((repository) =>
        repository.commitsBetween(root, fork, "HEAD", since),
      );
      expect(all.map((entry) => entry.commit)).toEqual([old, recent]);
      expect(bounded.map((entry) => entry.commit)).toEqual([recent]);
      expect(await run((repository) => repository.committedAt(root, old))).toEqual(
        new Date("2026-01-01T10:00:00Z"),
      );
      expect(await run((repository) => repository.committedAt(root, "0000000"))).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("resolves a prefix to its full hash, and a prefix that names nothing to nothing", async () => {
    const { root, commit } = await trace();
    try {
      const only = await commit("a.txt", "a\n");
      expect(await run((repository) => repository.resolve(root, only.slice(0, 8)))).toBe(only);
      expect(await run((repository) => repository.resolve(root, "0000000"))).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
