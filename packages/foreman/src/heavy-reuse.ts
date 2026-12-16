/**
 * A green heavy run is not repeated on the tree it passed on, in the directory
 * it passed in (`docs/heavy.md`). A tree is the content of a checkout: the
 * commit's files with uncommitted and untracked edits applied, ignored files
 * left out (`Repository.treeOf`).
 */
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { heavyRow, type HeavyRunRow } from "./heavy.ts";
import { lastRunOnTree, recordHeavyRun } from "./heavy-records.ts";
import { Repository } from "./repository.ts";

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
 * Finds a green run of `argv` on the tree `cwd` holds now, in the same directory
 * of a checkout of the same repository, and records the reuse. Only an exit of 0 is reused, and
 * only when it is the last run on that tree: a red run after a green one means
 * the command is flaky there, and runs again. A store that does not answer
 * gives no reuse, never a failed run.
 */
export const reuseGreen = (input: {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly label: string | null;
}): Effect.Effect<Reuse | undefined, never, SqlClient.SqlClient | Repository> =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const tree = yield* repository.treeOf(input.cwd);
    const facts = yield* repository.heavyFacts(input.cwd);
    if (tree === undefined || facts.prefix === null) return undefined;
    const command = input.argv.join(" ");
    const earlier = yield* lastRunOnTree(facts.project, spellings(command), tree, facts.prefix);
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
        prefix: facts.prefix,
      }),
      reused: true,
    };
    yield* recordHeavyRun(row);
    return { earlier, row };
  }).pipe(Effect.orElseSucceed(() => undefined));

/** The line a reuse prints. */
export const reuseMessage = (reuse: Reuse): string =>
  `heavy: reused the green run of \`${reuse.row.command}\` on this tree (passed ${reuse.earlier.endedAt} in ${reuse.earlier.cwd}); --force runs it again`;
