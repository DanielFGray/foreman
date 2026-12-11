/**
 * A green heavy run is not repeated on the tree it passed on (`docs/heavy.md`).
 * A tree is the content of a checkout: the commit's files with uncommitted and
 * untracked edits applied, ignored files left out.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { heavyRow, taskOfBranch, type HeavyRunRow } from "./heavy.ts";
import { lastRunOnTree, recordHeavyRun } from "./heavy-records.ts";
import { projectOf } from "./projects.ts";

const git = (cwd: string, env: Record<string, string>, ...args: string[]) => {
  const done = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, ...env },
  });
  return done.exitCode === 0 ? done.stdout.toString().trim() : undefined;
};

/**
 * The hash of the tree `cwd` holds now, or undefined when git cannot say.
 * Built in a temporary index, so the checkout's own index is never written;
 * the tree's objects go to the repository's object store, where git prunes
 * them when nothing refers to them.
 */
export const treeOf = (cwd: string): string | undefined => {
  const scratch = mkdtempSync(join(tmpdir(), "foreman-tree-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    if (git(cwd, env, "read-tree", "HEAD") === undefined) return undefined;
    if (git(cwd, env, "add", "-A") === undefined) return undefined;
    return git(cwd, env, "write-tree");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/** The project and the task a working directory belongs to, from git. */
export const gitFacts = (cwd: string) => {
  const common = git(cwd, {}, "rev-parse", "--path-format=absolute", "--git-common-dir");
  return {
    project: common === undefined ? null : projectOf(common),
    task: taskOfBranch(git(cwd, {}, "symbolic-ref", "--short", "-q", "HEAD") ?? undefined),
  };
};

/** `./scripts/verify` and `scripts/verify` name one command. */
const spellings = (command: string): ReadonlyArray<string> => {
  const bare = command.replace(/^\.\//, "");
  return [...new Set([command, bare, `./${bare}`])];
};

export interface Reuse {
  /** The earlier green run this one copies. */
  readonly earlier: { readonly endedAt: string; readonly cwd: string };
  readonly row: HeavyRunRow;
}

/**
 * Finds a green run of `argv` on the tree `cwd` holds now, in a checkout of the
 * same repository, and records the reuse. Only an exit of 0 is reused, and
 * only when it is the last run on that tree: a red run after a green one means
 * the command is flaky there, and runs again. A store that does not answer
 * gives no reuse, never a failed run.
 */
export const reuseGreen = (input: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly label: string | null;
}): Effect.Effect<Reuse | undefined, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const tree = treeOf(input.cwd);
    if (tree === undefined) return undefined;
    const facts = gitFacts(input.cwd);
    const command = input.argv.join(" ");
    const earlier = yield* lastRunOnTree(facts.project, spellings(command), tree);
    if (earlier === undefined || earlier.exitCode !== 0) return undefined;
    const now = new Date();
    const row: HeavyRunRow = {
      ...heavyRow({
        startedAt: now,
        endedAt: now,
        waitedMs: 0,
        exitCode: 0,
        peakBytes: null,
        cwd: input.cwd,
        project: facts.project,
        task: facts.task,
        argv: input.argv,
        label: input.label,
        tree,
      }),
      reused: true,
    };
    yield* recordHeavyRun(row);
    return { earlier, row };
  }).pipe(Effect.orElseSucceed(() => undefined));

/** The line a reuse prints. */
export const reuseMessage = (reuse: Reuse): string =>
  `heavy: reused the green run of \`${reuse.row.command}\` on this tree (passed ${reuse.earlier.endedAt} in ${reuse.earlier.cwd}); --force runs it again`;
