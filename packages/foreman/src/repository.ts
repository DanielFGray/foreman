import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BunServices } from "@effect/platform-bun";
import {
  Array as Arr,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Result,
  Stream,
} from "effect";
import { RepositoryError } from "./errors.ts";
import { taskOfBranch, type Launch } from "./heavy.ts";
import { withHeavySlot } from "./heavy-queue.ts";
import { projectOf } from "./projects.ts";

/** The namespace `labelFor` puts every branch foreman authors under. */
const ours = "foreman/";

/** Why a checkout is not free to work against. */
export type HoldReason = "dirty" | "noBranch" | "busy" | "unreadable";

/**
 * Why a project is held: a checkout reason, a registered checkout that is not
 * on disk, a tracker that did not answer, or a ladder that cannot dispatch.
 */
export type ProjectHoldReason = HoldReason | "missing" | "unreachable" | "ladder";

/**
 * Whether a checkout is free to work against, and if not, why.
 *
 * `detail` is what the dashboard shows for a held project, and it is the same
 * verdict `Landing.Held` carries: both the dispatch gate and the landing gate
 * ask the same question of the same probes, so neither needs a word of its own.
 */
export type Hold =
  | { readonly _tag: "Clean" }
  | {
      readonly _tag: "Held";
      readonly reason: HoldReason;
      readonly detail: string;
      /**
       * For a `busy` hold, the task branch the checkout has out. The hold is
       * that task's own workspace, so it holds every task but that one.
       */
      readonly branch?: string;
    };

/** A checkout with no branch for a landing to move, so there is no branch to land on. */
const DETACHED = "no checked-out branch (detached HEAD)";

/**
 * Why a task's branch has no target: it records no upstream, so foreman
 * cannot say where it lands. Every branch foreman cuts records one.
 */
export const noTarget = (branch: string): string =>
  `${branch} records no branch it lands on: set one with git branch --set-upstream-to=<branch> ${branch}`;

/** The `noBranch` detail for a landing target git does not have. */
export const missingTarget = (target: string): string =>
  `${target}, the branch this project's work lands on, does not exist`;

/**
 * The `noBranch` detail for a checkout that does not have out the branch its
 * branch-only work lands on.
 */
export const wrongBranch = (target: string, head: string): string =>
  `work in this checkout lands on ${target}, but the checkout has ${head} out: check ${target} out`;

/**
 * Every path `git status --porcelain -z` names. A rename or copy is two
 * entries, the new path and then the old, and a landing that writes either
 * collides with it.
 */
const dirtyPaths = (status: string): ReadonlyArray<string> => {
  const entries = status.split("\0").filter((entry) => entry !== "");
  const paths: Array<string> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && i + 1 < entries.length) paths.push(entries[++i]!);
  }
  return paths;
};

/** The new files of `git status --porcelain -z`: entries marked `??`. */
const untrackedPaths = (status: string): ReadonlyArray<string> =>
  status
    .split("\0")
    .filter((entry) => entry.startsWith("?? "))
    .map((entry) => entry.slice(3));

/** The largest new file whose lines are counted; a bigger one counts as binary. */
const COUNT_LIMIT = 1_000_000;

/**
 * The script a project may keep to make a fresh worktree usable. A path rather
 * than a config field: the project is what knows how to build itself, and
 * saying it twice lets the two drift.
 *
 * The project scripts carry no extension, like git hooks: the role is the name,
 * and the file's `#!` line picks the language.
 */
const SETUP_SCRIPT = "scripts/worktree-setup";

/** The script a project keeps to decide whether it works; see `scriptsOf`. */
const VERIFY_SCRIPT = "scripts/verify";

/** The command that runs the project's gate: the one `mergeBatch` treats as owned by the commits. */
export const VERIFY_COMMAND = `./${VERIFY_SCRIPT}`;

/** The script a project keeps to serve a worktree for a look; see `scriptsOf`. */
const PREVIEW_SCRIPT = "scripts/preview";

/**
 * Runs `program` in `directory` to its end: its exit code, output and error
 * text. Repository runs git through it, as does `gitAnswer`.
 */
const runProcess = (
  directory: string,
  program: string,
  args: ReadonlyArray<string>,
  input?: string,
  env: Record<string, string> = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const executor = yield* ChildProcessSpawner.ChildProcessSpawner;
      const process = yield* executor.spawn(
        ChildProcess.make(program, args, {
          cwd: directory,
          // Repository reads must not refresh the shared index. If an
          // observational subprocess is interrupted while doing that,
          // Git leaves index.lock behind and later landings cannot merge.
          // Required write locks are not optional and remain enabled.
          env: { GIT_OPTIONAL_LOCKS: "0", ...env },
          // git reads the operator's identity and config through HOME and
          // GIT_* variables, so it runs in foreman's own environment.
          extendEnv: true,
          ...(input === undefined ? {} : { stdin: Stream.make(input).pipe(Stream.encodeText) }),
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [
          process.exitCode,
          Stream.decodeText(process.stdout).pipe(Stream.mkString),
          Stream.decodeText(process.stderr).pipe(Stream.mkString),
        ],
        { concurrency: 3 },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  ).pipe(Effect.mapError((cause) => new RepositoryError({ directory, detail: String(cause) })));

/**
 * git's whole answer in `directory`, exit code included, for a caller that
 * reads a refusal. The test fixtures build their git steps on it.
 */
export const gitAnswer = (
  directory: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) => runProcess(directory, "git", args, undefined, env);

/**
 * The checkout a project's tasks branch from and merge back into.
 *
 * Foreman shares this directory with the operator, who edits in it while the
 * fleet runs. It is the one place where agents and a person can collide, so
 * foreman asks the checkout itself whether the operator is presently working
 * there, and lands through git.
 */
export class Repository extends Context.Service<Repository>()("Repository", {
  make: Effect.gen(function* () {
    const executor = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const run = (
      directory: string,
      program: string,
      args: ReadonlyArray<string>,
      input?: string,
      env: Record<string, string> = {},
    ) =>
      runProcess(directory, program, args, input, env).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, executor),
      );

    const git = (directory: string, ...args: Array<string>) => run(directory, "git", args);

    /**
     * The lines of a new file, or null for one git would call binary (a NUL
     * byte), one over the limit, or one that cannot be read.
     */
    const countLines = (file: string) =>
      fs.readFile(file).pipe(
        Effect.map((bytes) => {
          if (bytes.length > COUNT_LIMIT || bytes.includes(0)) return null;
          if (bytes.length === 0) return 0;
          const breaks = bytes.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 0);
          return bytes[bytes.length - 1] === 10 ? breaks : breaks + 1;
        }),
        Effect.orElseSucceed(() => null),
      );

    /** The trimmed output of a git read, or undefined when git cannot say. */
    const gitMaybe = (directory: string, ...args: Array<string>) =>
      run(directory, "git", args).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : undefined)),
        Effect.orElseSucceed(() => undefined),
      );

    /**
     * The hash of the tree `directory` holds now, or undefined when git cannot
     * say: the commit's files with uncommitted and untracked edits applied,
     * ignored files left out. Built in a temporary index, so the checkout's own
     * index is never written; the tree's objects go to the object store, where
     * git prunes them when nothing refers to them.
     */
    const treeOf = (directory: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-tree-" });
          const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
          for (const args of [
            ["read-tree", "HEAD"],
            ["add", "-A"],
          ]) {
            if ((yield* run(directory, "git", args, undefined, env)).exitCode !== 0) {
              return undefined;
            }
          }
          const written = yield* run(directory, "git", ["write-tree"], undefined, env);
          return written.exitCode === 0 ? written.stdout.trim() : undefined;
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));

    /**
     * Where a heavy command ran, from git: the project (the repository's
     * folder), the foreman task whose branch is checked out, and the
     * directory's path within its checkout (`""` at the root). Each is null
     * where git cannot say.
     */
    const heavyFacts = (directory: string) =>
      Effect.gen(function* () {
        const [common, branch, prefix] = yield* Effect.all(
          [
            gitMaybe(directory, "rev-parse", "--path-format=absolute", "--git-common-dir"),
            gitMaybe(directory, "symbolic-ref", "--short", "-q", "HEAD"),
            gitMaybe(directory, "rev-parse", "--show-prefix"),
          ],
          { concurrency: 3 },
        );
        return {
          project: common === undefined ? null : projectOf(common),
          task: taskOfBranch(branch),
          prefix: prefix ?? null,
        };
      });

    /** The trimmed output of a command that must succeed. */
    const output = (
      directory: string,
      program: string,
      result: { exitCode: number; stdout: string; stderr: string },
      what: string,
    ) =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.fail(
            new RepositoryError({
              directory,
              detail: result.stderr.trim() || `${program} ${what} exited ${result.exitCode}`,
            }),
          );

    const gitOutput = (directory: string, ...args: Array<string>) =>
      git(directory, ...args).pipe(
        Effect.flatMap((result) => output(directory, "git", result, args[0] ?? "")),
      );

    /** The untrimmed output, for `-z` listings whose entries may begin with a space. */
    const gitRaw = (directory: string, ...args: Array<string>) =>
      git(directory, ...args).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout)
            : output(directory, "git", result, args[0] ?? ""),
        ),
      );

    const lines = (directory: string, ...args: Array<string>) =>
      gitOutput(directory, ...args).pipe(
        Effect.map((text) => text.split("\n").filter((line) => line.trim() !== "")),
      );

    /**
     * The commit `branch` was created at: the oldest entry of its reflog, or
     * undefined when git kept none.
     */
    const createdAt = (directory: string, branch: string) =>
      git(directory, "reflog", "show", "--format=%H", `refs/heads/${branch}`, "--").pipe(
        Effect.map((result) =>
          result.exitCode === 0
            ? result.stdout.trim().split("\n").filter(Boolean).at(-1)
            : undefined,
        ),
      );

    const status = (directory: string, untracked: "no" | "all") =>
      gitOutput(directory, "status", "--porcelain", `--untracked-files=${untracked}`);

    /**
     * Whether the checkout already has this branch's commits — the same fact
     * `branches` reports as `merged`, asked about one branch instead of all of
     * them.
     *
     * Always git. It reads no index and takes no lock, which is what lets it run
     * ahead of everything else in a landing.
     *
     * git exits 1 for a plain "no" and something else when it could not
     * answer — an unreadable ref is not evidence the branch is absent, and
     * treating it as one would re-land commits the checkout already has.
     */
    /**
     * The hold for a landing that would write a path the operator has not
     * committed, or undefined when it writes none.
     *
     * `changes` are `git diff` revisions naming what the landing writes. The
     * dirty side counts untracked files as well as tracked edits, because a
     * fast-forward refuses to overwrite either.
     */
    const collision = (directory: string, branch: string, ...changes: Array<string>) =>
      Effect.all([
        gitRaw(directory, "diff", "--name-only", "-z", ...changes),
        gitRaw(directory, "status", "--porcelain", "-z", "--untracked-files=all"),
      ]).pipe(
        Effect.map(([changed, dirty]) => {
          const editing = new Set(dirtyPaths(dirty));
          const overlap = changed.split("\0").filter((path) => editing.has(path));
          return overlap.length === 0
            ? undefined
            : ({
                _tag: "Held",
                reason: "dirty",
                detail: `uncommitted changes to ${overlap.join(", ")}, which ${branch} also changes`,
              } as const);
        }),
      );

    /** The short name of the branch HEAD names, or undefined for a detached HEAD. */
    const headBranch = (directory: string) =>
      git(directory, "symbolic-ref", "--quiet", "--short", "HEAD").pipe(
        Effect.map((head) => (head.exitCode === 0 ? head.stdout.trim() : undefined)),
      );

    /**
     * The branch `branch`'s upstream names, or nothing when it has none. Read
     * from the config rather than resolved, so an upstream whose branch was
     * deleted still names it, and a missing target is never mistaken for none.
     */
    const upstreamOf = (directory: string, branch: string) =>
      gitOutput(
        directory,
        "for-each-ref",
        "--format=%(upstream:short)",
        `refs/heads/${branch}`,
      ).pipe(Effect.map((upstream) => (upstream === "" ? undefined : upstream)));

    /**
     * The name of the branch a task's branch lands on: its upstream. Every
     * branch is cut with its target as its upstream (`addWorktree`,
     * `checkoutBranch`), so git records the target and foreman remembers
     * nothing. A branch with none fails with a reason that names it
     * (`noTarget`): foreman cannot say where it lands.
     */
    const landsOn = (directory: string, branch: string) =>
      upstreamOf(directory, branch).pipe(
        Effect.flatMap((upstream) =>
          upstream === undefined
            ? Effect.fail(new RepositoryError({ directory, detail: noTarget(branch) }))
            : Effect.succeed(upstream),
        ),
      );

    /** The revision a task's branch is measured against: the tip of the branch it lands on. */
    const trunkOf = (directory: string, branch: string) =>
      landsOn(directory, branch).pipe(Effect.map((target) => `refs/heads/${target}`));

    /**
     * Each of `refs` as git sees it against `target`, the branch they land on
     * (empty for a branch with no upstream); see `branches`. A target that is
     * not named or that git does not have measures nothing, and what it cannot
     * say reads as work, as an unknown creation does: not merged, not empty,
     * not stale.
     */
    const measure = (
      directory: string,
      target: string,
      refs: ReadonlyArray<{ readonly tip: string; readonly branch: string }>,
    ) =>
      Effect.gen(function* () {
        const trunk = `refs/heads/${target}`;
        const known =
          target !== "" &&
          (yield* git(directory, "rev-parse", "--verify", "--quiet", trunk)).exitCode === 0;
        if (!known) {
          return refs.map(({ tip, branch }): Branch => ({
            branch,
            tip,
            merged: false,
            targetError: target === "" ? noTarget(branch) : missingTarget(target),
            empty: false,
            stale: undefined,
          }));
        }
        const merged = new Set(
          yield* lines(
            directory,
            "for-each-ref",
            `--merged=${trunk}`,
            "--format=%(refname:short)",
            `refs/heads/${ours}`,
          ),
        );
        const line = new Set(yield* lines(directory, "rev-list", "--first-parent", trunk));

        const overtaken = yield* Effect.forEach(
          refs.filter(({ tip, branch }) => !merged.has(branch) && !line.has(tip)),
          ({ branch }) =>
            git(directory, "merge-tree", "--write-tree", trunk, branch).pipe(
              // 0 is a clean merge and 1 is conflicts; anything else means
              // merge-tree could not answer. That is neither evidence the
              // branch would merge nor a conflict, so it reads as clean, the
              // same way an unreadable ref reads as absent.
              Effect.map(
                (result) =>
                  [branch, result.exitCode === 1 ? conflictsOf(result.stdout) : undefined] as const,
              ),
            ),
        );
        const staleByBranch = new Map(overtaken);

        // A tip on the first-parent line is a branch nobody committed to, or
        // one that landed by fast-forward. The commit git created the branch
        // at tells them apart: an untouched branch still points at it. A
        // branch whose reflog is gone has no such answer, and an unknown
        // creation is not evidence that nothing was committed.
        const untouched = new Set(
          yield* Effect.forEach(
            refs.filter(({ tip }) => line.has(tip)),
            ({ tip, branch }) =>
              createdAt(directory, branch).pipe(
                Effect.map((created) => (created === tip ? [branch] : [])),
              ),
          ).pipe(Effect.map((found) => found.flat())),
        );

        return refs.map(({ tip, branch }): Branch => ({
          branch,
          tip,
          merged: merged.has(branch),
          empty: untouched.has(branch),
          stale: staleByBranch.get(branch),
        }));
      });

    /** The worktree that has `branch` out, the main checkout included, if any. */
    const worktreeWith = (directory: string, branch: string) =>
      gitOutput(directory, "worktree", "list", "--porcelain").pipe(
        Effect.map((listed) => worktreesOf(listed).find((worktree) => worktree.branch === branch)),
      );

    /** Whether `descendant` (HEAD when absent) already has `ancestor`. */
    const contains = (directory: string, ancestor: string, descendant = "HEAD") =>
      git(directory, "merge-base", "--is-ancestor", ancestor, descendant).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0 || result.exitCode === 1
            ? Effect.succeed(result.exitCode === 0)
            : Effect.fail(
                new RepositoryError({
                  directory,
                  detail: result.stderr.trim() || `git merge-base exited ${result.exitCode}`,
                }),
              ),
        ),
      );

    /** The patch ids `git patch-id --stable` reads from `patches`, by commit. */
    const patchIdsFrom = (directory: string, patches: string) =>
      Effect.gen(function* () {
        const ids = new Map<string, string>();
        if (patches.trim() === "") return ids as ReadonlyMap<string, string>;
        const result = yield* run(directory, "git", ["patch-id", "--stable"], patches);
        const printed = yield* output(directory, "git", result, "patch-id");
        for (const line of printed.split("\n")) {
          const [id, commit] = line.split(" ");
          if (id !== undefined && commit !== undefined) ids.set(commit, id);
        }
        return ids as ReadonlyMap<string, string>;
      });

    /**
     * `git patch-id --stable` of every commit `log` selects, by commit. A merge
     * commit shows no patch, so it has no entry. Stable ids ignore line numbers
     * and whitespace order, so a commit rebased or cherry-picked onto another
     * base keeps its id. A squash keeps it only for a branch of one commit: a
     * squash of several has the patch of all of them, which no one of them has.
     */
    const patchIds = (directory: string, ...selection: ReadonlyArray<string>) =>
      gitRaw(directory, "log", "-p", "--reverse", "--no-color", "--no-ext-diff", ...selection).pipe(
        Effect.flatMap((patches) => patchIdsFrom(directory, patches)),
      );

    /**
     * The `git patch-id --stable` of `commit`'s reverse diff with no context
     * lines, or undefined when the diff is empty. The git flags keep the
     * operator's diff and colour config out of the id.
     */
    const reversePatchId = (directory: string, commit: string) =>
      gitRaw(directory, "diff", "--no-color", "--no-ext-diff", "-U0", commit, `${commit}^`).pipe(
        Effect.flatMap((patches) => patchIdsFrom(directory, patches)),
        Effect.map((ids) => [...ids.values()][0]),
      );

    /**
     * What one run of a project's verification command said about the tree.
     *
     * `Unknown` is a run that produced no verdict: a timeout (exit 124), a
     * command that could not be launched (exit 127), an exit above 128 —
     * a shell's report that a signal killed the process — or a death by
     * signal the spawner reports as a failure instead of a code. None of
     * those is evidence about the tree, so none may read as either green or
     * "already failing": the run is asked again.
     */
    type Run =
      | { readonly _tag: "Passed" }
      | { readonly _tag: "Failed"; readonly output: string }
      | { readonly _tag: "Unknown"; readonly why: string; readonly output: string };

    /** The exit codes that carry no verdict: a timeout, and a command not found. */
    const NON_VERDICTS = new Set([124, 127]);

    const verdictOf = (exitCode: number, output: string): Run =>
      exitCode === 0
        ? { _tag: "Passed" }
        : NON_VERDICTS.has(exitCode) || exitCode < 0 || exitCode >= 128
          ? { _tag: "Unknown", why: `exited ${exitCode}`, output }
          : { _tag: "Failed", output };

    /**
     * What a worktree setup run reports: whether the directory is usable, and
     * what it printed. A run that did not answer is not usable either, and
     * the `why` is the evidence the dispatch failure shows.
     */
    const reported = (run: Run): { readonly passed: boolean; readonly output: string } =>
      run._tag === "Passed"
        ? { passed: true, output: "" }
        : run._tag === "Unknown"
          ? { passed: false, output: `did not answer (${run.why}):\n${run.output}` }
          : { passed: false, output: run.output };

    /**
     * Runs a project's verification command and says what it said.
     *
     * Through a shell because the command comes from the config as a line the
     * operator would type. A run that answers anything but a pass is asked
     * again before it counts: treating "no answer" as either green or red is
     * how an ungated merge would sneak through the one gate built to stop it.
     */
    const check = (directory: string, command: string, launch?: Launch) =>
      Effect.scoped(
        Effect.gen(function* () {
          const [program = "sh", ...args] = launch?.wrap(["sh", "-c", command]) ?? [
            "sh",
            "-c",
            command,
          ];
          const process = yield* executor.spawn(
            ChildProcess.make(program, args, {
              cwd: directory,
              extendEnv: true,
              env: launch?.env ?? {},
              stdout: "pipe",
              stderr: "pipe",
            }),
          );
          // Both streams in the order they were written: a reader takes the
          // end of this output as where the run failed, and stderr appended
          // after stdout would put the first stage's warnings there instead.
          const [ended, all] = yield* Effect.all(
            [
              process.exitCode.pipe(Effect.exit),
              Stream.decodeText(process.all).pipe(Stream.mkString),
            ],
            { concurrency: 2 },
          );
          const output = all.trim();
          // A signal death arrives as a failure of `exitCode` itself, not as
          // a code, so it is read here: killed is no verdict either.
          if (Exit.isFailure(ended)) {
            return {
              _tag: "Unknown",
              why: Option.match(Result.getSuccess(Exit.findError(ended)), {
                onSome: (error) => error.message,
                onNone: () => "killed by a signal",
              }),
              output,
            } as const;
          }
          return verdictOf(ended.value, output);
        }),
      ).pipe(
        Effect.orElseSucceed((): Run => ({
          _tag: "Unknown",
          why: `could not run: ${command}`,
          output: "",
        })),
      );

    /**
     * What `judge` concluded: a check block's verdict, or `Red` — the tree
     * fails and so does its base. A check passes on `Red`; a landing holds.
     */
    type Judged =
      | { readonly _tag: "Held"; readonly detail: string }
      | { readonly _tag: "Passed" }
      | { readonly _tag: "Failed"; readonly output: string }
      | { readonly _tag: "Red"; readonly merged: string; readonly target: string };

    /**
     * Makes the directory a proving ground is about to be created in, leaving
     * the ground's own path free for the tool to create.
     *
     * Foreman's job, not the tool's: `git worktree add` makes the path it is
     * given along with everything above it, so the parent is made before the
     * ground is added and the tool can create the rest. Doing it here means the
     * ground depends on nothing but the tool's own rules.
     */
    const clearFor = (proving: string) =>
      fs.makeDirectory(path.dirname(proving), { recursive: true }).pipe(Effect.ignore);

    /**
     * Installs a directory's dependencies via the project's setup script, the
     * same way a task worktree gets them.
     *
     * A checkout of source alone cannot run a test suite, and a verification
     * that could not run must never read as green — that is the one gate the
     * whole landing rests on. A failed setup holds the landing because it is
     * the machine's fault or the project's, never the branch's.
     */
    const prepare = (directory: string) =>
      Effect.gen(function* () {
        const script = `${directory}/${SETUP_SCRIPT}`;
        const present = yield* fs.exists(script).pipe(Effect.orElseSucceed(() => false));
        if (!present) return undefined;
        const result = yield* check(directory, `./${SETUP_SCRIPT}`);
        return result._tag === "Passed"
          ? undefined
          : ({
              _tag: "Held",
              detail:
                result._tag === "Unknown"
                  ? `proving ground setup did not answer (${result.why}):\n${result.output}`
                  : `proving ground setup failed:\n${result.output}`,
            } as const);
      });

    /**
     * A worktree of the project kept for proving landings in, held at `base`.
     *
     * It is re-derived, never remembered: one git has registered is reset to
     * the commit being proved against, and any other is removed and remade.
     * What survives between landings is only what a package manager installed,
     * which is why the same directory is reused.
     *
     * A ground that will not reset is remade too. The usual cause is an
     * `index.lock` left by a git that was killed there, by a restart of the
     * process mid-proof or by a test suite under verify. Only a
     * project's proving fiber and its checks work in the ground, and they take
     * turns (a check waits while the fiber runs), so a lock found at reset
     * belongs to a git that is gone, and holding instead would hold every
     * landing until someone looked.
     */
    const gitGround = (proving: string, directory: string, base: string) =>
      Effect.gen(function* () {
        const registered = yield* fs
          .exists(`${proving}/.git`)
          .pipe(Effect.orElseSucceed(() => false));
        const reset = registered
          ? (yield* git(proving, "reset", "--hard", base)).exitCode === 0
          : false;
        if (!reset) {
          yield* fs.remove(proving, { recursive: true, force: true }).pipe(Effect.ignore);
          yield* clearFor(proving);
          // A worktree git still lists at a path that is gone would make `add`
          // refuse; pruning is what makes remaking it the honest repair.
          yield* git(directory, "worktree", "prune");
          const added = yield* git(directory, "worktree", "add", "--detach", proving, base);
          if (added.exitCode !== 0) {
            return {
              _tag: "Held",
              detail: added.stderr.trim() || `git worktree add exited ${added.exitCode}`,
            } as const;
          }
        }
        return yield* prepare(proving);
      });

    /**
     * Answers the whole landing question without writing to the shared
     * checkout: would these branches merge, and does the project still work if
     * they do. One branch is a batch of one.
     *
     * Verification runs here, out of the directory a person is using, because
     * test suites spawn their own processes and can leave an `index.lock` that
     * the landing's own git then fails on. Nothing reaches the shared checkout
     * until it is proved, so no merge there ever needs to be backed out.
     *
     * Each branch is merged by its approved commit, in order, one merge commit
     * per task. A branch the target already contains is `Present`. A branch an
     * earlier branch of the batch carries in lands with that branch's merge
     * commit, and shares its fate. A branch that conflicts is set aside and the rest go on: against the target alone it is
     * `Rejected`, against an earlier branch of the batch it is `Held`, because
     * the conflict does not say the branch is wrong for the target.
     *
     * The baseline runs only after a failure: a merge that passes has already
     * answered the only question the baseline exists to answer. `green` says
     * an earlier proof of the same batch saw `base` pass, so a failure here is
     * the branches' own without another run of the baseline.
     */
    const gitProveBatch = (
      proving: string,
      directory: string,
      branches: ReadonlyArray<LandingBranch>,
      base: string,
      green: boolean,
      reuse?: Reuse,
      verifying?: Verifying,
    ): Effect.Effect<BatchProof, RepositoryError> =>
      Effect.gen(function* () {
        const ready = yield* gitGround(proving, directory, base);
        if (ready) return { _tag: "Failed", landing: ready } as const;
        const commits: Array<{
          readonly task: string;
          readonly commit: string;
          readonly base: string;
        }> = [];
        const aside = new Map<string, Landing>();
        for (const branch of branches) {
          const previous = yield* gitOutput(proving, "rev-parse", "HEAD");
          if (yield* contains(proving, branch.commit, previous)) {
            const carrier = yield* Effect.findFirst(commits, ({ commit }) =>
              contains(proving, branch.commit, commit),
            );
            if (Option.isSome(carrier)) {
              commits.push({ ...carrier.value, task: branch.task });
            } else {
              aside.set(branch.task, { _tag: "Present" });
            }
            continue;
          }
          // A fast-forward lands the approved commit itself, so it needs the
          // trunk tip below it. A trunk that moved after the branch was cut is
          // the same finding as a conflict: the branch must take the trunk in
          // first. Foreman never rebases, because a rebase makes a commit the
          // reviewer did not read.
          if (
            branch.how === "fast-forward" &&
            !(yield* contains(proving, previous, branch.commit))
          ) {
            aside.set(branch.task, {
              _tag: "Rejected",
              detail: `the trunk moved after the branch was cut, so ${branch.branch} does not fast-forward onto ${previous}`,
            });
            continue;
          }
          const merged = yield* branch.how === "fast-forward"
            ? git(proving, "merge", "--ff-only", branch.commit)
            : git(proving, "merge", "--no-ff", "-m", branch.message, branch.commit);
          if (merged.exitCode !== 0) {
            // A conflict is asked about rather than inferred. git reports a lock
            // it could not take through the same non-zero codes as content it
            // will not reconcile, and only the diagnostic text separates them —
            // but an unmerged index entry is a fact, written once per conflicting
            // path and by nothing else. Unreadable means unknown, and unknown
            // holds rather than climbs a rung.
            const conflicts = yield* lines(proving, "ls-files", "--unmerged").pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
            );
            const detail =
              merged.stderr.trim() || merged.stdout.trim() || `git merge exited ${merged.exitCode}`;
            if (conflicts.length === 0) {
              return { _tag: "Failed", landing: { _tag: "Held", detail } } as const;
            }
            const cleared = yield* git(proving, "merge", "--abort");
            if (cleared.exitCode !== 0) yield* git(proving, "reset", "--hard", previous);
            // After an earlier branch landed in the tree, a conflict may be
            // with that branch rather than the target. Only a conflict against
            // the target alone is the branch's own.
            const alone =
              commits.length === 0 ||
              (yield* git(proving, "merge-tree", "--write-tree", "--quiet", base, branch.commit))
                .exitCode === 1;
            aside.set(
              branch.task,
              alone
                ? { _tag: "Rejected", detail }
                : {
                    _tag: "Held",
                    detail: `${branch.branch} conflicts with an earlier branch of its batch, so it waits for the next proof: ${detail}`,
                  },
            );
            continue;
          }
          commits.push({
            task: branch.task,
            base: previous,
            commit: yield* gitOutput(proving, "rev-parse", "HEAD"),
          });
        }

        const tip = yield* gitOutput(proving, "rev-parse", "HEAD");
        if (commits.length === 0) {
          return { _tag: "Passed", commits, tip, aside, verified: false } as const;
        }

        // The commits own the gate, never the operator's checkout: it is read
        // from the target's tip and from the merged commit. Neither has one,
        // so the merge itself is the gate, and nothing is installed or run.
        const entryAt = (rev: string) =>
          gitOutput(proving, "ls-tree", rev, "--", VERIFY_SCRIPT).pipe(
            Effect.map((line) => (line === "" ? undefined : line.split("\t")[0])),
          );
        const mergedGate = yield* entryAt(tip);
        const targetGate = yield* entryAt(base);
        if (mergedGate === undefined && targetGate === undefined) {
          return { _tag: "Passed", commits, tip, aside, verified: false } as const;
        }

        // The ground was installed for `base`. The branches can add a package,
        // a dependency or a patch, so the merged tree gets its own install
        // before verify judges it.
        const installed = yield* prepare(proving);
        if (installed) return { _tag: "Failed", landing: installed } as const;

        const runVerify = (
          baseline:
            | Effect.Effect<
                { readonly _tag: "Held"; readonly detail: string } | undefined,
                RepositoryError
              >
            | undefined,
        ) =>
          (verifying ?? ((body) => body()))((launch) =>
            judge(proving, VERIFY_COMMAND, baseline, launch),
          );

        // One run of the gate on the merged commit. A batch that changes the
        // gate is judged by the merged copy and by the target's copy, so a
        // branch cannot weaken the gate it lands under. The second run starts
        // from the commit itself, set up again, with the target's copy over
        // the gate path: what the first run changed or left behind cannot
        // stand in for the commit's own files. A green run on record for
        // exactly the tree judged answers without a run, and takes no slot.
        const runOn = (target: boolean) =>
          Effect.gen(function* () {
            const held = (detail: string) => ({ _tag: "Held", detail }) as Judged;
            if (target) {
              const reset = yield* git(proving, "reset", "--hard", tip);
              const clean = yield* git(proving, "clean", "-fd");
              if (reset.exitCode !== 0 || clean.exitCode !== 0) {
                return held(
                  (reset.stderr || clean.stderr).trim() ||
                    "git could not restore the merged commit",
                );
              }
              const setup = yield* prepare(proving);
              if (setup) return setup as Judged;
              const swapped = yield* git(proving, "checkout", base, "--", VERIFY_SCRIPT);
              if (swapped.exitCode !== 0) {
                return held(swapped.stderr.trim() || `git checkout exited ${swapped.exitCode}`);
              }
            }
            if (reuse !== undefined && (yield* reuse(proving))) return { _tag: "Passed" } as Judged;
            // Judged against the target at `base` only when the target has a
            // gate; one the batch introduces has no base to be red on.
            const baseline =
              green || targetGate === undefined ? undefined : gitGround(proving, directory, base);
            return yield* runVerify(baseline);
          });

        let judged: Judged = { _tag: "Passed" };
        if (mergedGate !== undefined) judged = yield* runOn(false);
        if (judged._tag === "Passed" && targetGate !== undefined && targetGate !== mergedGate) {
          judged = yield* runOn(true).pipe(
            Effect.ensuring(git(proving, "reset", "--hard", tip).pipe(Effect.ignore)),
          );
        }
        switch (judged._tag) {
          case "Passed":
            return { _tag: "Passed", commits, tip, aside, verified: true } as const;
          case "Failed":
            return { _tag: "Broke", output: judged.output } as const;
          case "Red":
            // Both outputs ride the verdict: the landing surfaces the target's
            // and, when the task's job is the redness, returns the merged one.
            return {
              _tag: "Failed",
              landing: { _tag: "Red", base, merged: judged.merged, target: judged.target },
            } as const;
          case "Held":
            return { _tag: "Failed", landing: judged } as const;
        }
      });

    /**
     * What `command` says about the tree the proving ground holds.
     *
     * The verdict is an absolute pass: only a run that passes on the tree
     * reads as `Passed`. A reproducible failure is measured against the base
     * — the target's tip at a landing, the commit the work started from at a
     * check — and a base that fails as well reads as `Red`, with both
     * outputs. The two callers answer that differently: a landing does not
     * merge on `Red` (a red base hides new breakage), while a check passes on
     * it unverified (the work did not break the command).
     *
     * No failure counts before it is seen twice, on the tree or on its base,
     * so a confirmed red base costs four runs. An unanswered run is
     * asked again, never read as red: a timeout, a missing command or a kill
     * says nothing about the tree. A run that answers nothing twice holds
     * instead, and the next tick asks again. A tree that fails once and
     * passes once is not a pass either: it holds, and the flake is left to the
     * flake work rather than read as green here. A base that does the same is
     * not red, so the tree's reproducible failure is its own.
     *
     * `baseline` puts the base into the ground. Without one the caller
     * already knows the base passes, so a reproducible failure is the tree's.
     */
    const judge = (
      proving: string,
      command: string,
      baseline:
        | Effect.Effect<
            { readonly _tag: "Held"; readonly detail: string } | undefined,
            RepositoryError
          >
        | undefined,
      launch?: Launch,
    ): Effect.Effect<Judged, RepositoryError> =>
      Effect.gen(function* () {
        const first = yield* check(proving, command, launch);
        if (first._tag === "Passed") return { _tag: "Passed" } as const;

        // One more run on the same tree. A run that did not answer is asked
        // again, and one that fails once then passes is not a pass: it holds,
        // because a tree that flaked is neither green nor a reproducible break.
        const again = yield* check(proving, command, launch);
        if (again._tag === "Passed") {
          if (first._tag === "Failed") {
            yield* Effect.logWarning(
              `${command} failed then passed in ${proving}; a flake is not a pass, so the landing holds`,
            );
            return {
              _tag: "Held",
              detail: `${command} failed once and passed once in ${proving}; not a green run, and the flake is left to the flake work`,
            } as const;
          }
          // A run that did not answer then passed: the non-verdict said nothing
          // about the tree, and the pass is the answer.
          yield* Effect.logWarning(`${command} did not answer once, then passed in ${proving}`);
          return { _tag: "Passed" } as const;
        }

        // No green answer. The two runs decide: a verdict needs two agreeing
        // failures, so anything else is an open question and holds.
        if (first._tag !== "Failed" || again._tag !== "Failed") {
          const why = [first, again]
            .filter((run) => run._tag === "Unknown")
            .map((run) => (run._tag === "Unknown" ? run.why : ""))
            .filter((line) => line !== "")
            .join(", ");
          return {
            _tag: "Held",
            detail: `the verification of ${command} did not answer (${why}); it runs again before anything lands`,
          } as const;
        }
        const output = first.output;

        // The failure reproduces. Now the base's own state is worth a run.
        if (baseline === undefined) return { _tag: "Failed", output } as const;
        const restored = yield* baseline;
        if (restored) return restored;
        const before = yield* check(proving, command, launch);
        if (before._tag === "Passed") return { _tag: "Failed", output } as const;

        // The base's failure counts only when it is seen twice, as the
        // tree's does: a landing records a red base and holds every other
        // landing of the project on it without a run, so a base that failed
        // once under load must not become one. A pass on either run is a
        // base that works, and the failure is the tree's own.
        const beforeAgain = yield* check(proving, command, launch);
        if (beforeAgain._tag === "Passed") {
          yield* Effect.logWarning(
            `${command} did not pass once on the base in ${proving}, then passed; the base is green`,
          );
          return { _tag: "Failed", output } as const;
        }
        if (before._tag === "Failed" && beforeAgain._tag === "Failed") {
          // The target fails on its own, so this failure is not the tree's.
          return { _tag: "Red", merged: output, target: before.output } as const;
        }
        // A base run that produced no verdict is "unknown", never "already
        // failing": it holds the landing until the base answers.
        const why = [before, beforeAgain]
          .map((run) => (run._tag === "Unknown" ? run.why : ""))
          .filter((line) => line !== "")
          .join(", ");
        return {
          _tag: "Held",
          detail: `${command} did not answer twice on the target (${why}), so the target's own state says nothing yet`,
        } as const;
      });

    /**
     * Runs a check block's command on `commit` in the proving ground, so it
     * judges exactly that commit and writes to no tree a person or an agent
     * uses. Its baseline is `base`, the commit the work started from.
     */
    const gitCheck = (
      proving: string,
      directory: string,
      commit: string,
      base: string,
      command: string,
      launch?: Launch,
    ): Effect.Effect<Checked, RepositoryError> =>
      Effect.gen(function* () {
        const ready = yield* gitGround(proving, directory, commit);
        if (ready) return ready;
        const judged = yield* judge(proving, command, gitGround(proving, directory, base), launch);
        switch (judged._tag) {
          case "Passed":
            return { _tag: "Passed", verified: true } as const;
          case "Red":
            return { _tag: "Passed", verified: false } as const;
          default:
            return judged;
        }
      });

    /**
     * Lands branches onto the branch `target`, through git.
     *
     * The proof is made in the proving ground, so applying it only moves
     * `target` to the proved commit. Where a worktree has `target` out (the
     * operator's checkout, usually), the move is a fast-forward there: moving
     * the ref alone would leave that worktree's index and files behind its
     * branch. Its uncommitted edits then hold exactly the landings that write
     * the same paths. Where none has it out, the move is a compare-and-swap of
     * the ref, which writes no worktree, so no uncommitted work holds it.
     *
     * A red batch on a green target is charged as landing its branches one at
     * a time would charge it: the branch whose merge turns the passing ones
     * before it red is `Broke`, with that proof's output, and the rest are
     * proved again without it. So two branches that only fail together cost
     * the later one, and every proof of a red batch lands or returns a branch.
     */
    const gitCheckout = {
      merge: (
        directory: string,
        target: string,
        branches: ReadonlyArray<LandingBranch>,
        proving: string,
        reuse?: Reuse,
        red?: string,
        inspected?: { readonly target: string; readonly base: string },
        verifying?: Verifying,
      ): Effect.Effect<ReadonlyMap<string, Landing>, RepositoryError> =>
        Effect.gen(function* () {
          const ref = `refs/heads/${target}`;
          const where = (yield* worktreeWith(directory, target))?.path;

          // Asked before the proof, which costs a run of the project's suite:
          // a branch that changes a file the operator is editing cannot land
          // until they finish, however green it is. It holds only the
          // branches that write that file.
          const held = new Map<string, Landing>();
          let active = branches;
          if (where !== undefined) {
            for (const branch of branches) {
              const editing = yield* collision(where, branch.branch, `${ref}...${branch.commit}`);
              if (editing) held.set(branch.task, editing);
            }
            active = branches.filter(({ task }) => !held.has(task));
          }
          if (active.length === 0) return held;

          const base = yield* gitOutput(directory, "rev-parse", ref);
          const answer = (landing: Landing) =>
            new Map<string, Landing>([
              ...held,
              ...active.map(({ task }) => [task, landing] as const),
            ]);
          if (inspected !== undefined && (target !== inspected.target || base !== inspected.base)) {
            return answer({
              _tag: "Held",
              detail: `the landing target moved after checking protected paths`,
            });
          }
          if (base === red) return answer({ _tag: "StillRed", base });

          // `passing` is a prefix of the batch with a green proof in hand,
          // and `rest` is what has not been judged. A proof of both that does
          // not pass puts the first branch of `rest` that stops it between
          // two prefixes, one that passes and one that does not, and the
          // halving closes them onto it. That branch takes the verdict of
          // the proof it stopped: `Broke`, or the hold of a proof that gave
          // no answer, which says nothing about the others. The proof kept
          // for `passing` is the one applied: its merges are the commits
          // verify saw, and a later proof resets the ground without unmaking
          // them.
          let green = false;
          const prove = (part: ReadonlyArray<LandingBranch>) =>
            gitProveBatch(proving, directory, part, base, green, reuse, verifying);
          const settled = new Map<string, Landing>(held);
          let passing: ReadonlyArray<LandingBranch> = [];
          let accepted: Extract<BatchProof, { readonly _tag: "Passed" }> | undefined;
          let rest = active;
          while (rest.length > 0) {
            let passes = 0;
            let fails = rest.length;
            let stopped: Landing | undefined;
            while (fails > passes) {
              // The whole of `rest` first, then the middle of what is left.
              const upTo = stopped === undefined ? fails : Math.floor((passes + fails) / 2);
              if (upTo === passes) break;
              const tested = yield* prove([...passing, ...rest.slice(0, upTo)]);
              if (tested._tag === "Passed") {
                passes = upTo;
                accepted = tested;
                continue;
              }
              // A red target is no branch's failure: it holds them all.
              if (tested._tag === "Failed" && tested.landing._tag === "Red") {
                return answer(tested.landing);
              }
              // `Broke` means the target passed at `base`, so no later proof
              // of this batch needs its baseline.
              if (tested._tag === "Broke") green = true;
              fails = upTo;
              stopped =
                tested._tag === "Broke" ? { _tag: "Broke", output: tested.output } : tested.landing;
            }
            if (stopped === undefined) break;
            settled.set(rest[fails - 1]!.task, stopped);
            passing = [...passing, ...rest.slice(0, passes)];
            rest = rest.slice(fails);
          }
          if (accepted === undefined) return settled;
          for (const [task, landing] of accepted.aside) settled.set(task, landing);
          if (accepted.commits.length === 0) return settled;
          const finalCommit = accepted.tip;

          // The proof took as long as the project's suite takes, and the
          // operator shares the target. A merge proved against a tip that has
          // since moved is not the merge that would go in, so the landing
          // waits for a tick that can prove and apply the same one.
          const landing = (reason: Landing) => {
            const next = new Map(settled);
            for (const { task } of accepted.commits) next.set(task, reason);
            return next;
          };
          const tip = yield* gitOutput(directory, "rev-parse", ref);
          if (tip !== base) {
            return landing({
              _tag: "Held",
              detail: `${target} moved while the landing batch was being verified`,
            });
          }

          // The merges already exist, in the ground, and the ground shares this
          // repository's objects — so landing is moving the target onto them.
          // Neither move can reconcile anything, which is the point: every
          // question about content was answered before this line, and a refusal
          // here can only be the machine, or the target moving under it.
          const applied =
            where === undefined
              ? yield* git(directory, "update-ref", ref, finalCommit, base)
              : yield* git(where, "merge", "--ff-only", finalCommit);
          if (applied.exitCode !== 0) {
            // The operator may have begun editing one of the branches' files
            // during the proof. git refused for that, and it clears itself.
            const late =
              where === undefined
                ? undefined
                : yield* collision(
                    where,
                    accepted.commits.map(({ task }) => task).join(", "),
                    "HEAD",
                    finalCommit,
                  );
            if (late) return landing(late);
            return landing({
              _tag: "Held",
              detail:
                applied.stderr.trim() ||
                applied.stdout.trim() ||
                `git ${where === undefined ? "update-ref" : "merge"} exited ${applied.exitCode}`,
            });
          }
          for (const landed of accepted.commits) {
            settled.set(landed.task, {
              _tag: "Merged",
              commit: landed.commit,
              base: landed.base,
              verified: accepted.verified,
            });
          }
          return settled;
        }),
    };

    /**
     * Whether the checkout is free for foreman to work against, and if not,
     * why.
     *
     * Busy means the checkout has no branch for a landing to move — a
     * detached HEAD. Uncommitted work does not hold it: tasks branch from the
     * committed tip, and a landing is a fast-forward, which git refuses only
     * when it would overwrite a dirty or untracked path. So the operator's
     * edits stop exactly the branches that change the same files, and `merge`
     * finds those per branch. `detail` names the cause, so the operator can see
     * whether the hold clears itself or needs a hand-run command.
     *
     * A checkout with a task's branch out is `busy`: that task works in the
     * checkout itself (branch mode), so no other agent starts there and no
     * other landing moves it, until its own landing checks the operator's
     * branch out again.
     */
    const isFree = (directory: string): Effect.Effect<Hold, RepositoryError> =>
      Effect.gen(function* () {
        const head = yield* headBranch(directory);
        if (head === undefined) return { _tag: "Held", reason: "noBranch", detail: DETACHED };
        if (head.startsWith(ours)) {
          const upstream = yield* upstreamOf(directory, head);
          return {
            _tag: "Held",
            reason: "busy",
            branch: head,
            detail:
              upstream === undefined
                ? `${noTarget(head)}; it is checked out here, so other work waits until it lands or ends`
                : `${head} is checked out here; other work waits until its task lands or ends`,
          };
        }
        return { _tag: "Clean" };
      });

    /**
     * Whether a directory's tree is the task's: a linked worktree foreman made
     * for it, or the operator's checkout while it has the task's branch out.
     *
     * The operator's checkout is the task's only while it is on the task's
     * branch. Landing switches it back before it proves anything, and an
     * operator can switch by hand, and after either the edits there are the
     * operator's. Reading them as the agent's work would commit them.
     */
    const ownsTree = (directory: string, branch: string) =>
      Effect.gen(function* () {
        if ((yield* headBranch(directory)) === branch) return true;
        const [own, common] = yield* Effect.all([
          gitOutput(directory, "rev-parse", "--path-format=absolute", "--git-dir"),
          gitOutput(directory, "rev-parse", "--path-format=absolute", "--git-common-dir"),
        ]);
        return own !== common;
      });

    /**
     * Checks the operator's branch out again in a checkout that has `branch`
     * out, and says what it found. A checkout on any other branch, or a linked
     * worktree, is left as it is.
     *
     * `dirty` leaves it on the task's branch: git would carry the leftover
     * edits onto the operator's branch.
     */
    const leaveBranch = (directory: string, branch: string) =>
      Effect.gen(function* () {
        if ((yield* headBranch(directory)) !== branch) return "elsewhere" as const;
        if ((yield* status(directory, "all")) !== "") return "dirty" as const;
        // Branch-only mode set the branch it left as the upstream, which is
        // also the branch the task lands on.
        yield* gitOutput(directory, "checkout", "--quiet", yield* landsOn(directory, branch));
        return "left" as const;
      });

    /**
     * The checkout's gates, then the proof, for a set of branches that land on
     * one project's target. A branch that fails a gate (dirty, no target, a
     * target the others do not share) is held alone; the rest go on.
     */
    const mergeBatch = (
      directory: string,
      branches: ReadonlyArray<LandingBranch>,
      proving: string,
      reuse?: Reuse,
      red?: string,
      inspected?: { readonly target: string; readonly base: string },
      verifying?: Verifying,
    ): Effect.Effect<ReadonlyMap<string, Landing>, RepositoryError> =>
      Effect.gen(function* () {
        const results = new Map<string, Landing>();
        const byTarget = new Map<string, Array<LandingBranch>>();
        for (const branch of branches) {
          // A branch-mode task has its branch out in this checkout. Landing it
          // starts by checking the operator's branch out again, so every step
          // below runs against the operator's branch exactly as for a
          // worktree. The switch needs a clean tree: git would carry leftover
          // edits onto the operator's branch. The branch is left by its name;
          // only the commit is merged.
          if ((yield* leaveBranch(directory, branch.branch)) === "dirty") {
            results.set(branch.task, {
              _tag: "Held",
              reason: "dirty",
              detail: `uncommitted changes on ${branch.branch}, which must be checked out of this checkout to land`,
            });
            continue;
          }
          const target = yield* upstreamOf(directory, branch.branch);
          if (target === undefined) {
            results.set(branch.task, {
              _tag: "Held",
              reason: "noBranch",
              detail: noTarget(branch.branch),
            });
            continue;
          }
          byTarget.set(target, [...(byTarget.get(target) ?? []), branch]);
        }

        for (const [target, group] of byTarget) {
          const ref = `refs/heads/${target}`;
          if ((yield* git(directory, "rev-parse", "--verify", "--quiet", ref)).exitCode !== 0) {
            for (const { task } of group) {
              results.set(task, {
                _tag: "Held",
                reason: "noBranch",
                detail: missingTarget(target),
              });
            }
            continue;
          }

          // Asked before the clean gate, because a target that already has
          // the commits is not going to be written to and the checkout's
          // cleanliness is beside the point. Holding here would strand the
          // task exactly as long as the operator kept editing.
          const active: Array<LandingBranch> = [];
          for (const branch of group) {
            if (yield* contains(directory, branch.commit, ref)) {
              results.set(branch.task, { _tag: "Present" });
            } else {
              active.push(branch);
            }
          }
          if (active.length === 0) continue;

          const gate = yield* isFree(directory);
          if (gate._tag !== "Clean") {
            for (const { task } of active) results.set(task, gate);
            continue;
          }
          const landed = yield* gitCheckout.merge(
            directory,
            target,
            active,
            proving,
            reuse,
            red,
            inspected,
            verifying,
          );
          for (const [task, landing] of landed) results.set(task, landing);
        }
        return results;
      });

    return {
      isFree,
      leaveBranch,

      /**
       * The paths with uncommitted changes, untracked files included; empty
       * when the tree is clean. A task starts in the operator's checkout only
       * from a clean tree: git carries edits across a branch switch, and an
       * agent on the operator's branch would commit them as its own.
       */
      changes: (directory: string) =>
        gitRaw(directory, "status", "--porcelain", "-z", "--untracked-files=all").pipe(
          Effect.map(dirtyPaths),
        ),

      /**
       * What `directory`'s working tree holds beyond `base`, committed and
       * uncommitted together: `numstat` is `git diff --numstat -z` of `base`
       * against the working tree (tracked files only), `uncommitted` the paths
       * `git status` lists, and `untracked` the new files with their line
       * counts (null for a binary or a file too large to count), which no diff
       * of tracked files sees. A read: no lock, nothing written under `.git`.
       */
      workingChanges: (directory: string, base: string) =>
        Effect.gen(function* () {
          const [numstat, status] = yield* Effect.all(
            [
              gitRaw(directory, "diff", "--numstat", "-z", "--no-renames", base),
              gitRaw(directory, "status", "--porcelain", "-z", "--untracked-files=all"),
            ],
            { concurrency: 2 },
          );
          const untracked = yield* Effect.forEach(
            untrackedPaths(status),
            (file) =>
              countLines(path.join(directory, file)).pipe(
                Effect.map((added) => ({ path: file, added })),
              ),
            { concurrency: 8 },
          );
          return { numstat, uncommitted: dirtyPaths(status), untracked };
        }),

      /** `git diff --numstat -z` between two commits: what `ref` holds beyond `base`. */
      committedChanges: (directory: string, base: string, ref: string) =>
        gitRaw(directory, "diff", "--numstat", "-z", "--no-renames", base, ref),

      /**
       * One file's diff from `base` as git prints it: against the working tree
       * when `ref` is undefined, else against that ref. An untracked file is
       * diffed against nothing.
       */
      fileDiff: (
        directory: string,
        base: string,
        file: string,
        ref: string | undefined,
        untracked: boolean,
      ) =>
        Effect.gen(function* () {
          const args = untracked
            ? ["diff", "--no-index", "--no-color", "--", "/dev/null", file]
            : [
                "diff",
                "--no-color",
                "--no-renames",
                base,
                ...(ref === undefined ? [] : [ref]),
                "--",
                file,
              ];
          const result = yield* git(directory, ...args);
          // `--no-index` exits 1 when the files differ, which is the answer here.
          if (result.exitCode === 0 || (untracked && result.exitCode === 1)) return result.stdout;
          return yield* new RepositoryError({
            directory,
            detail: result.stderr.trim() || `git diff exited ${result.exitCode}`,
          });
        }),

      /** The commit HEAD names: the operator's branch tip, where a direct task works. */
      head: (directory: string) => gitOutput(directory, "rev-parse", "HEAD"),

      /** Whether any path `pathspecs` names differs between commits `from` and `to`. */
      differs: (directory: string, from: string, to: string, pathspecs: ReadonlyArray<string>) =>
        git(directory, "diff", "--quiet", from, to, "--", ...pathspecs).pipe(
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.succeed(false)
              : result.exitCode === 1
                ? Effect.succeed(true)
                : output(directory, "git", result, "diff").pipe(Effect.as(true)),
          ),
        ),

      /**
       * Pushes `commit` to `branch` on `remote`, `origin` unless named. git refuses a push
       * that would drop commits the remote branch has, so a branch somebody
       * else pushed to fails here rather than losing their work.
       */
      push: (directory: string, commit: string, branch: string, remote = "origin") =>
        gitOutput(directory, "push", remote, `${commit}:refs/heads/${branch}`).pipe(Effect.asVoid),

      /**
       * Takes `branch` from the `origin` remote into the local branch of the
       * same name, where it is checked out when it is: a fetch into a branch
       * that a worktree has out is refused, so the worktree fast-forwards
       * instead. `Diverged` means the remote branch does not descend from the
       * local one (it was rewritten), and nothing changed.
       */
      fetchBranch: (directory: string, branch: string) =>
        Effect.gen(function* () {
          const where = (yield* worktreeWith(directory, branch))?.path ?? directory;
          yield* gitOutput(where, "fetch", "origin", `refs/heads/${branch}`);
          const fetched = yield* gitOutput(where, "rev-parse", "FETCH_HEAD");
          if (!(yield* contains(where, `refs/heads/${branch}`, fetched)))
            return "Diverged" as const;
          const out = (yield* headBranch(where)) === branch;
          yield* out
            ? gitOutput(where, "merge", "--ff-only", fetched)
            : gitOutput(where, "update-ref", `refs/heads/${branch}`, fetched);
          return "Updated" as const;
        }),

      /** Whether `descendant` has `ancestor`. A commit git does not hold is no ancestor. */
      descends: (directory: string, ancestor: string, descendant: string) =>
        contains(directory, ancestor, descendant).pipe(Effect.orElseSucceed(() => false)),

      /**
       * Deletes a branch whether or not the checkout holds its commits. Only
       * for a branch whose work landed somewhere else, such as a pull request
       * merged on the remote: `remove` keeps any branch the checkout has not
       * merged.
       */
      dropBranch: (directory: string, branch: string) =>
        gitOutput(directory, "branch", "-D", branch).pipe(Effect.asVoid),

      /**
       * The name of the branch a task's branch lands on (`landsOn`), which a
       * pull request names as its base.
       */
      trunkBranch: landsOn,

      /** The branch the checkout has out, or nothing for a detached HEAD. */
      checkedOut: headBranch,

      /**
       * The commit a branch points at, or nothing when the branch does not
       * exist. A reviewer reads this commit and an approval is bound to it.
       */
      tip: (directory: string, branch: string) =>
        git(directory, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : undefined)),
        ),

      /**
       * Whether a task worktree holds anything the agent that lived in it made.
       *
       * Untracked files count, unlike in the operator's checkout, which holds
       * untracked build output and scratch notes. A task worktree starts
       * empty, so anything git does not follow arrived with the agent: a new
       * module it wrote, or the leavings of a test run it started. Either way
       * the agent was working, which is the question — and the two mistakes
       * are not the same size. A worktree kept for nothing costs disk; a
       * worktree deleted wrongly costs the work.
       *
       * Always git: `addWorktree` makes these with `git worktree add`, so a worktree is
       * git's whatever the project checkout it came from is.
       */
      holdsWork: (directory: string, branch: string) =>
        Effect.gen(function* () {
          if (!(yield* ownsTree(directory, branch))) return false;
          return (yield* status(directory, "all")) !== "";
        }),

      /**
       * Commits everything a stopped agent left in its worktree onto the branch
       * the worktree holds, so the work outlives the agent and the next author
       * starts from it. Called only in a worktree foreman made: an attached
       * checkout is the operator's, and is never committed to.
       */
      commitWork: (directory: string, branch: string, message: string) =>
        Effect.gen(function* () {
          if (!(yield* ownsTree(directory, branch))) {
            return yield* new RepositoryError({
              directory,
              detail: `not committing: the checkout is not on ${branch}`,
            });
          }
          yield* git(directory, "add", "--all");
          yield* git(directory, "commit", "--quiet", "-m", message);
        }).pipe(Effect.asVoid),

      /**
       * The commit a task's branch was cut from, so a reviewer can read the
       * author's work without going near the operator's checkout.
       *
       * With this revision the reviewer diffs entirely inside its own
       * worktree. A git process in the operator's checkout, such as `git
       * diff`, refreshes the index: it can collide with a landing mid-merge,
       * leave `index.lock` behind, and make the branch look at fault.
       *
       * A commit rather than the trunk's name, because the operator's branch
       * moves while a review runs, and the question is what this author wrote.
       * The trunk is the branch the task lands on (`landsOn`), so the work is
       * never measured against another branch. Always git: worktrees are
       * git's whatever records the project.
       */
      base: (directory: string, branch: string) =>
        trunkOf(directory, branch).pipe(
          Effect.flatMap((trunk) => gitOutput(directory, "merge-base", trunk, branch)),
          Effect.map((sha) => (sha === "" ? undefined : sha)),
          Effect.orElseSucceed(() => undefined),
        ),

      /**
       * The commits from `base` to `tip`, oldest first, each with its patch id
       * (absent for a merge commit). With `since`, only commits committed at or
       * after it (to the second): a run wrote the commits its range encloses
       * that did not exist when it started.
       */
      commitsBetween: (directory: string, base: string, tip: string, since?: Date) =>
        Effect.gen(function* () {
          const dated = yield* lines(
            directory,
            "log",
            "--reverse",
            "--format=%H %ct",
            `${base}..${tip}`,
          );
          const floor = since === undefined ? 0 : Math.floor(since.getTime() / 1000);
          const hashes = dated
            .map((line) => line.split(" "))
            .filter(([, committed]) => Number(committed) >= floor)
            .map(([commit]) => commit!);
          if (hashes.length === 0) return [];
          const ids = yield* patchIds(directory, `${base}..${tip}`);
          return hashes.map((commit) => ({ commit, patchId: ids.get(commit) }));
        }),

      /** When `commit` was committed, or nothing when this repository has no such commit. */
      committedAt: (directory: string, commit: string) =>
        git(directory, "log", "-1", "--format=%ct", commit).pipe(
          Effect.map((result) => {
            const seconds = Number(result.stdout.trim());
            return result.exitCode === 0 && Number.isFinite(seconds)
              ? new Date(seconds * 1000)
              : undefined;
          }),
        ),

      /** The patch id of one commit; absent for a merge commit. */
      patchIdOf: (directory: string, commit: string) =>
        patchIds(directory, "-1", commit).pipe(Effect.map((ids) => ids.get(commit))),

      /**
       * The full hash `revision` names in this repository, or nothing when it
       * names no commit here (a prefix that matches none, or two).
       */
      resolve: (directory: string, revision: string) =>
        git(directory, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`).pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : undefined)),
        ),

      /**
       * Where `ref` forked from `target`: their merge base. For a worktree that
       * has no task branch of its own, `ref` is its HEAD.
       */
      forkPoint: (directory: string, ref: string, target: string) =>
        gitOutput(directory, "merge-base", target, ref).pipe(
          Effect.map((sha) => (sha === "" ? undefined : sha)),
          Effect.orElseSucceed(() => undefined),
        ),

      /**
       * Whether `commit` reached `target`: `merged` when the target has the
       * commit, `equivalent` when it has a commit with the same patch (a squash
       * or a rebase put it there), `unmerged` when it has neither.
       */
      reached: (directory: string, commit: string, target: string) =>
        Effect.gen(function* () {
          if (yield* contains(directory, commit, target)) return "merged" as const;
          const cherry = yield* gitOutput(directory, "cherry", target, commit, `${commit}^`).pipe(
            Effect.orElseSucceed(() => ""),
          );
          return cherry.startsWith("-") ? ("equivalent" as const) : ("unmerged" as const);
        }),

      /**
       * Whether a commit in `base..tip` reverses `commit`: a `git revert` of
       * it. Read from the patch, not the message, and with no diff context:
       * a revert restores the lines `commit` added and removed, but an
       * intervening commit may have changed a line near the hunk, so the
       * revert's context need not match the reverse of `commit`'s diff.
       */
      reverses: (directory: string, commit: string, base: string, tip: string) =>
        Effect.gen(function* () {
          const reverse = yield* reversePatchId(directory, commit);
          if (reverse === undefined) return false;
          const ids = yield* patchIds(directory, "-U0", `${base}..${tip}`);
          return [...ids.values()].includes(reverse);
        }),

      /**
       * What `branch` holds beyond `base`, as git prints it: `log` is one
       * `sha<US>subject` line per commit, newest first, and `numstat` the
       * NUL-ended `added<TAB>removed<TAB>path` records of the change. Both
       * compare two commits, so neither touches the index of the checkout.
       */
      history: (directory: string, base: string, branch: string) =>
        Effect.all(
          [
            gitOutput(directory, "log", "--format=%H%x1f%s", `${base}..refs/heads/${branch}`),
            gitRaw(
              directory,
              "diff",
              "--numstat",
              "-z",
              "--no-renames",
              base,
              `refs/heads/${branch}`,
            ),
          ],
          { concurrency: 2 },
        ).pipe(Effect.map(([log, numstat]) => ({ log, numstat }))),

      /**
       * How many commits `branch` has taken since `since`, or nothing when git
       * cannot say (no such branch, or no commit on it that old).
       *
       * Counted from the commit the branch's first-parent line stood at then,
       * not with `--since`: `--since` filters by each commit's own date, so a
       * month-old commit merged yesterday would be left out of what the branch
       * took after the date. A fast-forward of old commits onto the line can
       * still undercount, since those commits keep their own dates.
       */
      commitsSince: (directory: string, branch: string, since: Date) =>
        Effect.gen(function* () {
          const ref = `refs/heads/${branch}`;
          const then = yield* gitOutput(
            directory,
            "rev-list",
            "-1",
            "--first-parent",
            `--before=${since.toISOString()}`,
            ref,
          );
          if (then === "") return undefined;
          return Number(yield* gitOutput(directory, "rev-list", "--count", `${then}..${ref}`));
        }).pipe(Effect.orElseSucceed(() => undefined)),

      /**
       * Brings a task's branch up to its target in the task's own worktree,
       * before an author starts there, and says what it did.
       *
       * An author on a branch cut weeks ago works against code that has moved,
       * and its branch is likelier to conflict at landing the longer it waits.
       * Taking the target in has one right answer when git can do it alone, so
       * foreman does it, and only hands the author what needs judgement:
       *
       * - A branch with commits of its own takes the target as a merge commit.
       *   Never a rebase: a rebase writes commits nobody reviewed. The merge
       *   moves the branch's fork point to the target's tip, so the reviewer's
       *   `git diff <base> HEAD` still shows only the task's own change.
       * - A branch with no commits the target lacks is cut again at the
       *   target's tip. Deleting it
       *   first starts a new reflog, so `branches` still reads it as `empty`:
       *   a fast-forward would move the tip off the commit the reflog says it
       *   was created at, and an untouched branch would read as work.
       * - A merge that would conflict is not started (`merge-tree` reads no
       *   index and takes no lock), and neither is one over uncommitted work:
       *   both come back for the author's prompt, with the worktree untouched.
       *
       * Called only on a worktree foreman made; the operator's checkout is
       * never merged into here.
       */
      catchUp: (worktree: string, branch: string) =>
        Effect.gen(function* () {
          const target = yield* landsOn(worktree, branch);
          const trunk = `refs/heads/${target}`;
          const behind = Number(
            yield* gitOutput(worktree, "rev-list", "--count", `${branch}..${trunk}`),
          );
          if (behind === 0) return { _tag: "Current" } as const;
          if ((yield* status(worktree, "all")) !== "") {
            return { _tag: "Uncommitted", target, behind } as const;
          }
          const ahead = Number(
            yield* gitOutput(worktree, "rev-list", "--count", `${trunk}..${branch}`),
          );
          if (ahead === 0) {
            yield* gitOutput(worktree, "switch", "--quiet", "--detach", trunk);
            yield* gitOutput(worktree, "branch", "--quiet", "-D", branch);
            // `--track` records the target as upstream in the same command,
            // so the branch never stands without one.
            yield* gitOutput(worktree, "switch", "--quiet", "--create", branch, "--track", trunk);
            return { _tag: "Recut", target, behind } as const;
          }
          const trial = yield* git(worktree, "merge-tree", "--write-tree", branch, trunk);
          if (trial.exitCode === 1) {
            return {
              _tag: "Conflicts",
              target,
              behind,
              paths: conflictsOf(trial.stdout).paths,
            } as const;
          }
          const merged = yield* git(
            worktree,
            "merge",
            "--no-ff",
            "-m",
            `Merge ${target} into ${branch}`,
            trunk,
          );
          if (merged.exitCode !== 0) {
            // merge-tree said it merges, so this is the machine or a hook, not
            // the content. Leave the worktree as the author would find it.
            yield* git(worktree, "merge", "--abort");
            return {
              _tag: "Refused",
              target,
              behind,
              detail: (merged.stderr || merged.stdout).trim(),
            } as const;
          }
          return {
            _tag: "Merged",
            target,
            behind,
            commit: yield* gitOutput(worktree, "rev-parse", "HEAD"),
          } as const;
        }),

      /**
       * Every branch foreman owns in this checkout, and the three facts git
       * can prove about each one.
       *
       * The branches are the only record that survives everything else. A
       * workspace can be closed, a claim reclaimed, a task marked done or
       * deleted outright, and the commits are still sitting on the branch — so
       * git, not the task store, is what foreman asks to find work it has lost track of.
       *
       * Each branch is measured against its trunk: the branch it lands on
       * (`landsOn`), read from its upstream, so a task whose record is gone is
       * still measured against the branch it was cut for.
       *
       * `empty` is a separate fact from `merged`. A branch nobody committed to
       * and a branch whose commits are already on its trunk are both reachable
       * from the trunk, so reachability alone does not say whether an author
       * wrote anything. What separates them is where the tip sits: an untouched
       * branch still points at the trunk commit it was cut from, while a merged
       * branch's tip arrives through a merge commit's second parent. A
       * fast-forward landing puts the branch's own commits on the first-parent
       * line, so a tip on that line is empty only when the branch's reflog
       * says it was created there.
       *
       * `stale` is the third: whether a branch the checkout has not taken
       * would still merge into the current tip. Every author cuts from the
       * trunk's tip, so a conflict means the trunk moved — the branch was
       * overtaken, and a review of it could never be applied. Asked with
       * `merge-tree`, which reads no index, takes no lock and cannot disturb
       * the operator's checkout. Only the branches with commits of their own
       * are asked: a merged one is already in, and an empty one still points
       * at a trunk commit, so both merge trivially.
       */
      branches: (directory: string) =>
        Effect.gen(function* () {
          const refs = (yield* lines(
            directory,
            "for-each-ref",
            "--format=%(objectname) %(refname:short) %(upstream:short)",
            `refs/heads/${ours}`,
          )).flatMap((line) => {
            const [tip, branch, upstream = ""] = line.split(" ");
            return tip && branch ? [{ tip, branch, upstream }] : [];
          });
          // Each branch is measured against the branch it lands on, so the
          // refs are read once per target rather than once per branch.
          const measured = yield* Effect.forEach(
            Object.entries(Arr.groupBy(refs, (ref) => ref.upstream)),
            ([upstream, group]) => measure(directory, upstream, group),
          );
          const byBranch = new Map(measured.flat().map((ref) => [ref.branch, ref] as const));
          return refs.flatMap((ref) => byBranch.get(ref.branch) ?? []);
        }),

      /**
       * Deletes a merged branch and the linked worktree still holding it, and
       * says whether the branch went.
       *
       * git refuses to delete a branch a worktree has checked out, and nothing
       * else takes that worktree down: a landing whose teardown failed leaves
       * it behind with a merged branch. So the worktree goes first, and only
       * when it is clean. The non-forced remove refuses uncommitted or untracked
       * work, which is then kept, and the refusal comes back as `false`.
       * `--delete` without `--force` still refuses commits the checkout lacks.
       * A refusal is an answer, not a failure, so it is never an error.
       */
      remove: (directory: string, branch: string) =>
        Effect.gen(function* () {
          yield* git(directory, "worktree", "prune");
          const listed = yield* gitOutput(directory, "worktree", "list", "--porcelain");
          // The main checkout is always listed first, and git refuses to
          // remove it, so only the linked worktrees after it are candidates.
          const linked = worktreesOf(listed)
            .slice(1)
            .find((worktree) => worktree.branch === branch);
          if (linked) {
            const removed = yield* git(directory, "worktree", "remove", linked.path);
            if (removed.exitCode !== 0) return false;
          }
          const deleted = yield* git(directory, "branch", "--delete", branch);
          return deleted.exitCode === 0;
        }),

      /**
       * Every worktree git has registered for the checkout, with the branch
       * each one has out.
       *
       * Always git: a task worktree is a git worktree, and this is the durable
       * record a task's work is found by once nothing is running in it.
       */
      worktrees: (directory: string) =>
        gitOutput(directory, "worktree", "list", "--porcelain").pipe(Effect.map(worktreesOf)),

      /**
       * The linked worktrees under any of `folders` with no branch out, which no
       * branch sweep can reach: nothing names them but their path.
       */
      detachedWorktrees: (directory: string, folders: ReadonlyArray<string>) =>
        gitOutput(directory, "worktree", "list", "--porcelain").pipe(
          Effect.map((listed) =>
            worktreesOf(listed)
              .slice(1)
              .filter(
                (worktree) =>
                  worktree.branch === undefined &&
                  !worktree.prunable &&
                  folders.some((folder) => worktree.path.startsWith(`${folder}/`)),
              )
              .map((worktree) => worktree.path),
          ),
        ),

      /**
       * Removes a detached worktree, and says whether it went. It stays when
       * it holds uncommitted or untracked work (the non-forced remove
       * refuses), or when its HEAD is on no branch: those commits would be
       * reachable from nothing but the reflog. A refusal is an answer, never
       * an error.
       */
      removeIfSpent: (directory: string, path: string) =>
        Effect.gen(function* () {
          const head = yield* git(path, "rev-parse", "HEAD");
          if (head.exitCode !== 0) return false;
          const held = yield* git(directory, "branch", "--all", "--contains", head.stdout.trim());
          if (held.exitCode !== 0 || held.stdout.trim() === "") return false;
          const removed = yield* git(directory, "worktree", "remove", path);
          return removed.exitCode === 0;
        }),

      /**
       * Makes a task's worktree at `path` with `branch` out, cutting the
       * branch when it does not exist yet from the tip of its target: `onto`,
       * the branch its route lands on, else the branch the checkout has out.
       * The target becomes its upstream, so it is fixed when the branch is cut.
       *
       * The upstream is how every later step finds where the task lands
       * (`landsOn`), even after its task is gone, with nothing kept outside
       * git. A branch that already exists is checked out as it is, upstream
       * included, because its commits are an earlier attempt's work and the
       * next agent is sent to read them: a branch lands where it was cut for.
       * Pruning first is what lets a path whose directory was deleted by hand
       * be made again.
       */
      addWorktree: (directory: string, branch: string, path: string, onto: string | undefined) =>
        Effect.gen(function* () {
          yield* git(directory, "worktree", "prune");
          const exists = yield* git(
            directory,
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${branch}`,
          );
          yield* clearFor(path);
          if (exists.exitCode === 0) {
            yield* gitOutput(directory, "worktree", "add", path, branch);
            return;
          }
          const head = yield* headBranch(directory);
          const target = onto ?? (head === undefined || head.startsWith(ours) ? undefined : head);
          if (target === undefined) {
            return yield* new RepositoryError({
              directory,
              detail: `the checkout has ${head ?? "no branch"} out, which is no branch ${branch} can land on`,
            });
          }
          yield* gitOutput(directory, "worktree", "add", "-b", branch, path, target);
          yield* gitOutput(directory, "branch", "--quiet", `--set-upstream-to=${target}`, branch);
        }),

      /**
       * Puts the operator's checkout itself on a task's branch, for a project
       * in branch mode, cutting the branch from HEAD when it does not exist.
       *
       * The branch HEAD was on becomes the task branch's upstream. That is how
       * every later step finds where the task lands (`landsOn`), and how
       * landing returns the checkout to it, with nothing kept outside git. So
       * a route that lands on `onto` starts only from a checkout with `onto`
       * out, and foreman never moves the checkout to a branch the operator
       * was not on. Refuses a dirty tree, because git would carry the
       * operator's edits onto the task's branch and into the agent's commits.
       */
      checkoutBranch: (directory: string, branch: string, onto: string | undefined) =>
        Effect.gen(function* () {
          const head = yield* headBranch(directory);
          if (head === undefined || head.startsWith(ours)) {
            return yield* new RepositoryError({
              directory,
              detail: `cannot put the checkout on ${branch}: it is on ${head ?? "no branch"}`,
            });
          }
          if (onto !== undefined && head !== onto) {
            return yield* new RepositoryError({
              directory,
              detail: wrongBranch(onto, head),
            });
          }
          if ((yield* status(directory, "all")) !== "") {
            return yield* new RepositoryError({
              directory,
              detail: `cannot put the checkout on ${branch}: it has uncommitted changes`,
            });
          }
          const exists = yield* git(
            directory,
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${branch}`,
          );
          yield* gitOutput(
            directory,
            ...(exists.exitCode === 0
              ? ["checkout", "--quiet", branch]
              : ["checkout", "--quiet", "-b", branch]),
          );
          yield* gitOutput(directory, "branch", "--quiet", `--set-upstream-to=${head}`, branch);
        }),

      /**
       * Deletes a task's worktree and its registration, uncommitted edits
       * included. The branch survives, so what was committed is kept.
       */
      removeWorktree: (directory: string, path: string) =>
        gitOutput(directory, "worktree", "remove", "--force", path).pipe(
          Effect.andThen(git(directory, "worktree", "prune")),
          Effect.asVoid,
        ),

      /**
       * Puts a task's worktree back on its branch: one at foreman's path that
       * was left detached or on another branch.
       *
       * Refuses when the worktree's HEAD holds commits the branch does not
       * have, because switching away would leave them reachable from nothing
       * but the reflog. Uncommitted edits travel with the switch, and git
       * refuses one they would conflict with.
       */
      restoreBranch: (path: string, branch: string) =>
        Effect.gen(function* () {
          const exists = yield* git(
            path,
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${branch}`,
          );
          if (exists.exitCode !== 0) {
            yield* gitOutput(path, "switch", "--create", branch);
            return;
          }
          const contained = yield* git(path, "merge-base", "--is-ancestor", "HEAD", branch);
          if (contained.exitCode !== 0) {
            return yield* new RepositoryError({
              directory: path,
              detail: `HEAD holds commits ${branch} does not; move them onto it by hand`,
            });
          }
          yield* gitOutput(path, "switch", branch);
        }),

      /**
       * Makes a fresh worktree usable, and says whether it worked.
       *
       * A worktree does not share the checkout's installed dependencies, so
       * something has to install them. Foreman runs it, not the agent's
       * prompt, because a model can skip a prompt step and misread the
       * resulting failure as the task's.
       *
       * The project records the command, not foreman's config — a checked-in
       * script is a fact about the project that foreman reads back like every
       * other, and a project that gains one is picked up with no config edit.
       * Absent is a valid answer: most projects need nothing.
       *
       * Run before every dispatch rather than only into a worktree foreman just
       * made, because nothing in the world says "this directory is already set
       * up" and foreman remembers nothing. So the script must be safe to re-run
       * — which is what a package manager's install already is, and what a
       * clone needs a guard to become. Re-running is also what repairs a
       * worktree whose dependencies were removed or half-written.
       */
      setup: (directory: string) =>
        Effect.gen(function* () {
          const script = `${directory}/${SETUP_SCRIPT}`;
          const present = yield* fs.exists(script).pipe(Effect.orElseSucceed(() => false));
          if (!present) return undefined;
          return reported(yield* check(directory, `./${SETUP_SCRIPT}`));
        }),

      /** Whether a registered checkout is on disk. A path that cannot be read counts as absent. */
      present: (directory: string) => fs.exists(directory).pipe(Effect.orElseSucceed(() => false)),

      /**
       * The commands the project keeps, each when its script exists: `verify`
       * decides whether the project works, and `preview` serves a task's
       * worktree for the operator to look at.
       *
       * Scripts in the project for the same reason as `setup`: how a project
       * is checked or served is a fact about the project. Only the path is
       * read here, from the checkout. A landing does not use it: the target's and
       * the merged commit's own copies decide (`gitProveBatch`).
       */
      scriptsOf: (directory: string) => {
        const scriptIn = (script: string) =>
          fs.exists(`${directory}/${script}`).pipe(
            Effect.orElseSucceed(() => false),
            Effect.map((present): string | undefined => (present ? `./${script}` : undefined)),
          );
        return Effect.all({ verify: scriptIn(VERIFY_SCRIPT), preview: scriptIn(PREVIEW_SCRIPT) });
      },

      /**
       * The main checkout a folder sits in, or undefined when it is in none.
       *
       * The common git directory rather than the top level, because a folder
       * inside a linked worktree — a task's own space — belongs to the
       * project's checkout, not to a project of its own.
       */
      checkoutOf: (folder: string) =>
        git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir").pipe(
          Effect.map((result) =>
            result.exitCode === 0 ? path.dirname(result.stdout.trim()) : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        ),

      /** Copies a submitted commit to its task branch and records the local landing target. */
      submitBranch: (
        directory: string,
        branch: string,
        commit: string,
        target: string,
        replace: boolean,
      ) =>
        Effect.gen(function* () {
          const current = yield* gitMaybe(
            directory,
            "rev-parse",
            "--verify",
            `refs/heads/${branch}`,
          );
          if (current !== commit) {
            yield* gitOutput(
              directory,
              "branch",
              replace ? "--force" : "--no-track",
              "--",
              branch,
              commit,
            );
          }
          yield* gitOutput(
            directory,
            "branch",
            `--set-upstream-to=refs/heads/${target}`,
            "--",
            branch,
          );
        }).pipe(Effect.asVoid),

      /** The branch `branch` lands on (its upstream), or undefined when it records none. */
      upstream: upstreamOf,

      /**
       * Every URL a push to `remote` is sent to, including `pushurl` and
       * `pushInsteadOf` rewrites, or undefined when the checkout has no such
       * remote. A remote's fetch URL says nothing about where its pushes go.
       */
      pushUrls: (directory: string, remote: string) =>
        git(directory, "remote", "get-url", "--push", "--all", remote).pipe(
          Effect.map((result) =>
            result.exitCode === 0
              ? result.stdout
                  .split("\n")
                  .map((line) => line.trim())
                  .filter((line) => line !== "")
              : undefined,
          ),
          Effect.orElseSucceed(() => undefined),
        ),

      /** The URL of the `origin` remote, or undefined when the checkout has none. */
      remoteUrl: (directory: string) =>
        git(directory, "remote", "get-url", "origin").pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : undefined)),
          Effect.orElseSucceed(() => undefined),
        ),

      /**
       * Lands approved branches of one project onto the branch they land on
       * (`landsOn`), without trusting the reviewer with the shared checkout,
       * and without testing anything in it. One branch is a batch of one.
       *
       * `proving` is a scratch checkout of the same project — see
       * `verifyIn`. The merges are made there, one merge commit per branch
       * that brings work of its own, and the project's own `scripts/verify`,
       * read from the target and from the merged commit (never from the
       * checkout), is run there on the combined tree; only a clean answer is applied to the target, and only if its
       * tip has not moved in the meantime. So the target is written exactly
       * once per batch, by one command, and there is nothing to undo when a
       * branch turns out to break the project. Each task gets its own
       * verdict, and a branch that fails the checkout's gates is held alone.
       *
       * A merge onto a target that is red on its own is not landed: the answer
       * is `Red`, with both outputs and the tip it was proved against, and the
       * checkout is left untouched. A red base hides new breakage, so landing
       * through it would let a branch's own failure past the one gate built to
       * stop it. Whose failure it is, the landing decides.
       *
       * Each branch's `message` is the subject of its merge commit. Without it
       * git names the commit after the detached HEAD the proof runs on, which
       * reads as noise in the operator's history. Its `commit` is what lands:
       * the commit the reviewer approved, merged by its id. Its `branch` is
       * the task's branch, which a branch-mode checkout has out and must
       * leave first.
       *
       * `reuse` lets a green run on record for the merged tree stand for verify.
       *
       * `red` is a target tip already found red on its own. A target still at
       * that commit answers `StillRed` without a proof: the proof would cost
       * the full suite four times, and the caller has chosen to wait for the
       * target to move. It is asked after `Present`, so a branch the target
       * already contains still completes.
       */
      mergeBatch,

      /** Read protection and the branch patch from immutable Git commits. */
      protectedPatch: (
        directory: string,
        branch: string,
        tip: string,
        pullRequest?: { readonly base: string | undefined },
      ) =>
        Effect.gen(function* () {
          const target = pullRequest?.base ?? (yield* landsOn(directory, branch));
          const ref = `refs/heads/${target}`;
          const base =
            pullRequest === undefined
              ? yield* gitOutput(directory, "rev-parse", "--verify", ref)
              : (yield* gitOutput(directory, "ls-remote", "--exit-code", "origin", ref)).split(
                  "\t",
                )[0]!;
          if (pullRequest !== undefined) {
            // Read the named object without moving the checkout or a tracking ref.
            const present = yield* git(directory, "cat-file", "-e", `${base}^{commit}`);
            if (present.exitCode !== 0) {
              yield* gitOutput(
                directory,
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--refmap=",
                "origin",
                base,
              );
            }
          }
          const file = "protected-paths";
          const treeEntry = yield* gitOutput(directory, "ls-tree", base, "--", file);
          const list = treeEntry === "" ? "" : yield* gitRaw(directory, "show", `${base}:${file}`);
          const globs = list
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== "" && !line.startsWith("#"))
            .map((line) => new Bun.Glob(line));
          const range = `${base}...${tip}`;
          const options = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-color",
            "--ignore-submodules=none",
          ];
          const paths = (yield* gitRaw(directory, ...options, "--name-only", "-z", range, "--"))
            .split("\0")
            .filter(
              (path) => path === file || (path !== "" && globs.some((glob) => glob.match(path))),
            );
          const patch =
            paths.length === 0
              ? ""
              : yield* gitRaw(
                  directory,
                  "--literal-pathspecs",
                  ...options,
                  "--binary",
                  "--full-index",
                  "--src-prefix=a/",
                  "--dst-prefix=b/",
                  range,
                  "--",
                  ...paths,
                );
          return { target, base, tip, patch };
        }),

      /**
       * The move of `branch`'s target that brought `commit` in: the tip the
       * move left the target at, and the tip it moved it from, which are what
       * a landing's `Merged` names. The target's reflog records each move, so
       * this reads it newest first back to the first entry that lacks
       * `commit`. Undefined when the reflog does not reach back that far.
       */
      arrival: (directory: string, branch: string, commit: string) =>
        Effect.gen(function* () {
          const target = yield* landsOn(directory, branch);
          const moves = yield* lines(
            directory,
            "reflog",
            "show",
            "--format=%H",
            `refs/heads/${target}`,
            "--",
          );
          // A batch moves the target once, so the reflog names the batch's
          // last commit for every task in it. The merge that brought the
          // commit in names its own move: the oldest commit on the target's
          // first-parent line that descends from it, entered through a side
          // parent. That is the task's own merge, or an earlier branch's
          // merge that carried it. A fast-forward has no such merge: there
          // the commit is that merge's first parent.
          const range = `${commit}..refs/heads/${target}`;
          const descendants = new Set(
            yield* lines(directory, "rev-list", "--ancestry-path", range, "--"),
          );
          const line = yield* lines(
            directory,
            "log",
            "--first-parent",
            "--reverse",
            "--format=%H %P",
            range,
            "--",
          );
          const [merge, first, ...others] =
            line.find((entry) => descendants.has(entry.split(" ")[0] ?? ""))?.split(" ") ?? [];
          if (merge !== undefined && first !== undefined && first !== commit && others.length > 0) {
            return { commit: merge, base: first };
          }
          for (const [index, tip] of moves.entries()) {
            if (yield* contains(directory, commit, tip)) continue;
            const after = moves[index - 1];
            return after === undefined ? undefined : { commit: after, base: tip };
          }
          return undefined;
        }),

      /**
       * Runs a check block's `command` on `commit`, a commit of `directory`'s
       * repository, in the proving ground `proving` that landings use. Writes
       * nothing to `directory`. A failure the base shares does not count
       * against the commit: it passes unverified, as a landing would hold on
       * it. `base` is the commit the work started from: a branch's fork point,
       * or a direct task's first author base. A `launch` starts each run of
       * the command inside the heavy queue's slot and measuring scope
       * (`docs/heavy.md`).
       */
      check: (
        directory: string,
        commit: string,
        base: string,
        command: string,
        proving: string,
        launch?: Launch,
      ) => gitCheck(proving, directory, commit, base, command, launch),

      treeOf,
      heavyFacts,

      /**
       * Runs `body` holding a slot of the machine's heavy queue
       * (`withHeavySlot`). It is a method of the repository so a test world
       * can answer it without a queue on disk.
       */
      heavy: withHeavySlot,
    } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make).pipe(Layer.provide(BunServices.layer));
}

/**
 * Says whether a green run of the verify command is already on record for the
 * tree the proving ground holds, so the landing does not run it again.
 */
export type Reuse = (proving: string) => Effect.Effect<boolean>;

/**
 * Wraps the runs of a landing's verification, and only those: a landing that
 * ends before it verifies (the target already has the commit, a conflict, a
 * target known red) never calls it. The caller takes the machine's heavy slot
 * in it. `launch` is absent when nothing wraps the runs.
 */
export type Verifying = <A extends { readonly _tag: string }, E>(
  body: (launch?: Launch) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | RepositoryError>;

/**
 * How a landing puts the approved commit onto the trunk: a merge commit, or
 * the commit itself when it already has the trunk tip below it.
 */
export type How = "merge" | "fast-forward";

/** One reviewed branch in a local landing batch. */
export interface LandingBranch {
  readonly task: string;
  readonly branch: string;
  readonly commit: string;
  readonly message: string;
  readonly how: How;
}

type BatchProof =
  | {
      readonly _tag: "Passed";
      /**
       * Each landing task's merge commit and the tree it merged onto, in order.
       * A task an earlier branch carried in names that branch's merge.
       */
      readonly commits: ReadonlyArray<{
        readonly task: string;
        readonly commit: string;
        readonly base: string;
      }>;
      /** The proved tree's commit, which the target moves to. */
      readonly tip: string;
      /** Branches set aside: already present, conflicting, or not fast-forwardable. */
      readonly aside: ReadonlyMap<string, Landing>;
      readonly verified: boolean;
    }
  | { readonly _tag: "Broke"; readonly output: string }
  | { readonly _tag: "Failed"; readonly landing: Landing };

/** What became of a branch foreman tried to put into the operator's checkout. */
export type Landing =
  /**
   * Deferred. The checkout cannot accept a landing yet, which is a fact about
   * the checkout — so the verdict stays on the task and a later tick tries
   * again. `reason` is present when the cleanliness gate itself said no, and
   * `detail` names the obstacle when it was not simply the operator working
   * there.
   */
  | { readonly _tag: "Held"; readonly reason?: HoldReason; readonly detail: string | undefined }
  /**
   * The merged tree fails the project's verify, and so does the target at
   * `base`, the tip the merge was proved against: nothing lands, and the
   * checkout is untouched. `target` is the target's own output and `merged`
   * the merged tree's. Whose failure it is depends on the task, so the
   * landing decides: a task filed to make the target green answers for it,
   * any other task waits for the target to move.
   */
  | {
      readonly _tag: "Red";
      readonly base: string;
      readonly target: string;
      readonly merged: string;
    }
  /**
   * The target is still at `base`, the tip the caller named as red on its
   * own, so nothing was proved and nothing landed.
   */
  | { readonly _tag: "StillRed"; readonly base: string }
  /**
   * The checkout already holds the commits, so nothing is merged and nothing
   * is verified. Distinct from `Merged` because no write happens: foreman
   * cannot claim to have landed the branch, and cannot claim the checkout is
   * green either. What it can do is finish the task, which is the step an
   * interrupted landing still owes after its merge.
   */
  | { readonly _tag: "Present" }
  | { readonly _tag: "Rejected"; readonly detail: string }
  /**
   * The branch is in the target, whose tip moved from `base` to `commit`: the
   * merge commit, or the approved commit itself after a fast-forward.
   * `verified` is false only when the project names no verification command;
   * a merge that fails the project's verify is never landed — it is `Red` or
   * refused (`Broke`).
   */
  | {
      readonly _tag: "Merged";
      readonly commit: string;
      readonly base: string;
      readonly verified: boolean;
    }
  | { readonly _tag: "Broke"; readonly output: string };

/** What a check block's command said about one commit. */
export type Checked =
  /** The proving ground could not be made ready, which is no evidence about the commit. */
  | { readonly _tag: "Held"; readonly detail: string }
  /** `verified` is false when the command fails on the commit's base as well. */
  | { readonly _tag: "Passed"; readonly verified: boolean }
  | { readonly _tag: "Failed"; readonly output: string };

/** One of foreman's branches, as git sees it against the branch it lands on. */
export interface Branch {
  /** Why git could not measure this branch against its landing target. */
  readonly targetError?: string;
  readonly branch: string;

  /** The commit the branch points at. */
  readonly tip: string;

  /** The branch it lands on already has these commits, so the ref is free to delete. */
  readonly merged: boolean;

  /** Nothing was ever committed here: the tip is still a trunk commit. */
  readonly empty: boolean;

  /**
   * Whether the branch would still merge into the tip of the branch it lands on.
   *
   * undefined means it would, so the fleet is free to spend a review on it.
   * Present means the trunk moved and the branch cannot land, with the
   * conflicting paths and whether trunk deleted what the branch patches — the
   * fact the same sweep reads every tick, remembered nowhere.
   */
  readonly stale: Stale | undefined;
}

/** Why an unmerged branch would not land, and the problem that blocks it. */
/**
 * What `catchUp` did to a task's branch before an author started on it.
 * `behind` is how many of the target's commits the branch lacked.
 */
export type CatchUp =
  | { readonly _tag: "Current" }
  | {
      readonly _tag: "Merged";
      readonly target: string;
      readonly behind: number;
      readonly commit: string;
    }
  | { readonly _tag: "Recut"; readonly target: string; readonly behind: number }
  | {
      readonly _tag: "Conflicts";
      readonly target: string;
      readonly behind: number;
      readonly paths: ReadonlyArray<string>;
    }
  | { readonly _tag: "Uncommitted"; readonly target: string; readonly behind: number }
  | {
      readonly _tag: "Refused";
      readonly target: string;
      readonly behind: number;
      readonly detail: string;
    };

export interface Stale {
  /** The paths both branches change, which a rebase would have to reconcile. */
  readonly paths: ReadonlyArray<string>;

  /**
   * Whether any conflict is trunk having deleted what the branch patches.
   *
   * A modify/delete conflict needs a different answer from a content conflict:
   * the target deleted a path the branch changed, so the branch's change is
   * either overtaken or must be carried onto what takes the path's place.
   */
  readonly modifyDelete: boolean;
}

/**
 * What a conflicted `merge-tree --write-tree` run actually said, read from the
 * stable conflicted-file-info section rather than the human messages.
 *
 * Each conflicting file is one `<mode> <object> <stage> <path>` line per side
 * that still exists. A content conflict records all three stages, while a
 * modify/delete has the base and exactly one side — the other side deleted the
 * file — which is the structural fact that names it. The first line of the
 * output is the merged tree's object and is skipped.
 */
export const conflictsOf = (output: string): Stale => {
  const stages = new Map<string, Set<string>>();
  for (const line of output.split("\n").slice(1)) {
    const entry = /^[0-7]{6} [0-9a-f]+ ([123])\t(.*)$/.exec(line);
    if (!entry) continue;
    const present = stages.get(entry[2]!) ?? new Set<string>();
    present.add(entry[1]!);
    stages.set(entry[2]!, present);
  }
  return {
    paths: [...stages.keys()],
    modifyDelete: [...stages.values()].some((present) => present.size === 2 && present.has("1")),
  };
};

/** One worktree git has registered: where it is and which branch it has out. */
export interface Worktree {
  readonly path: string;

  /** The short branch name, absent for a detached worktree. */
  readonly branch: string | undefined;

  /** Registered at a directory that is gone: nothing to adopt or remove. */
  readonly prunable: boolean;
}

/**
 * Reads `git worktree list --porcelain`: one blank-line-separated record per
 * worktree, the main checkout first.
 */
export const worktreesOf = (output: string): ReadonlyArray<Worktree> =>
  output
    .split(/\n\s*\n/)
    .map((record) => record.split("\n"))
    .flatMap((lines) => {
      const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      if (path === undefined) return [];
      const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return [
        {
          path,
          branch: ref?.replace(/^refs\/heads\//, ""),
          prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
        },
      ];
    });
