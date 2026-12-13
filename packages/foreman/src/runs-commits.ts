/**
 * `foreman runs of|commits|backfill`: trace commits to the runs, and so the
 * models, that wrote them. The ledger holds one `run_commits` row per commit an
 * author run wrote (`tasks/src/run-commits.ts`); these commands read it, and
 * seed it for runs recorded before it existed. Git is asked through
 * `Repository`, and only the hash and patch id of a commit are stored.
 */
import { Argument, Command } from "effect/cli";
import { Console, Effect, Option } from "effect";
import type { CommitRangeInput, CommitRun, RunCommits } from "tasks";
import { Refused } from "./errors.ts";
import { Paths } from "./paths.ts";
import { readPolicy } from "./policy-file.ts";
import { projectSet } from "./projects.ts";
import { Records } from "./records.ts";
import { Repository } from "./repository.ts";

/** The checkout of each registered project, by name. */
export const checkouts = Effect.gen(function* () {
  const { policy } = yield* readPolicy((yield* Paths).policy);
  return new Map(projectSet(policy).map((project) => [project.name, project.directory]));
});

/** What reading a worktree's commits gave: the range to record, or why there is none. */
export type WorktreeRange =
  | { readonly _tag: "Range"; readonly range: CommitRangeInput }
  | { readonly _tag: "None"; readonly reason: string };

/**
 * The commits a worktree holds beyond its project's target branch: from the
 * merge base of its HEAD with the branch the project's main checkout has out,
 * to its HEAD. A reason, not a failure, when that cannot be read: the run is
 * worth recording without its commits.
 */
export const rangeOfWorktree = (worktree: string | undefined, project: string, since?: Date) =>
  Effect.gen(function* () {
    const none = (reason: string): WorktreeRange => ({ _tag: "None", reason });
    if (worktree === undefined) return none("hc reports no directory for the terminal");
    const repository = yield* Repository;
    const checkout = (yield* checkouts).get(project);
    if (checkout === undefined) return none(`${project} is not a registered project`);
    const target = yield* repository.checkedOut(checkout);
    if (target === undefined) return none(`${checkout} has no branch out to measure against`);
    const fork = yield* repository.forkPoint(worktree, "HEAD", `refs/heads/${target}`);
    if (fork === undefined) return none(`${worktree} shares no history with ${target}`);
    const commits = yield* repository.commitsBetween(worktree, fork, "HEAD", since);
    const range: CommitRangeInput = {
      forkPoint: fork,
      commits: commits.map(({ commit, patchId }) =>
        patchId === undefined ? { commit } : { commit, patchId },
      ),
    };
    return { _tag: "Range", range } satisfies WorktreeRange;
  }).pipe(
    Effect.catch((error) => Effect.succeed({ _tag: "None", reason: String(error) } as const)),
  );

const SHORT = 8;
const short = (hash: string) => hash.slice(0, SHORT);

/** One line for a run that wrote a commit: what it was, which model, how it ended. */
export const commitRunLine = (found: CommitRun): string => {
  const parts = [
    `run ${found.run}`,
    `${found.task} (${found.project})`,
    found.work,
    `model ${Option.getOrElse(found.model, () => "-")}`,
    `rung ${Option.getOrElse(found.rung, () => "-")}`,
    `ending ${Option.getOrElse(found.ending, () => "-")}`,
    `outcome ${Option.getOrElse(found.outcome, () => "-")}`,
    `commit ${short(found.commit)}`,
  ];
  return found.matchedBy === "patch-id"
    ? `${parts.join("  ")}  (same patch, not the same commit)`
    : parts.join("  ");
};

const revision = Argument.String("commit").pipe(
  Argument.withDescription("A commit hash or a prefix of at least 4 hex digits"),
);

/**
 * `foreman runs of <commit>`: the run that wrote it. A hash is found first; a
 * commit the ledger has no hash for is found by its patch id, which a rebase or
 * a squash leaves unchanged, read from the project checkouts that hold it.
 */
export const runsOfCommand = Command.make("of", { revision }, ({ revision }) =>
  Effect.gen(function* () {
    if (!/^[0-9a-f]{4,40}$/i.test(revision)) {
      return yield* new Refused({
        detail: `${revision} is not a commit hash: give 4 to 40 hex digits`,
      });
    }
    const prefix = revision.toLowerCase();
    const records = yield* Records;
    const repository = yield* Repository;
    const byHash = yield* records.runsOfCommit(prefix, []);
    const found =
      byHash.length > 0
        ? byHash
        : yield* Effect.gen(function* () {
            const ids = yield* Effect.forEach([...(yield* checkouts).values()], (directory) =>
              Effect.gen(function* () {
                const full = yield* repository.resolve(directory, prefix);
                return full === undefined
                  ? undefined
                  : yield* repository.patchIdOf(directory, full);
              }).pipe(Effect.orElseSucceed(() => undefined)),
            );
            return yield* records.runsOfCommit(
              prefix,
              ids.filter((id): id is string => id !== undefined),
            );
          });
    if (found.length === 0) {
      process.exitCode = 1;
      return yield* Console.log(`no run recorded a commit ${prefix}`);
    }
    for (const one of found) yield* Console.log(commitRunLine(one));
  }),
).pipe(
  Command.withDescription(
    "Print the run, model, task and outcome that wrote a commit, by hash, else by patch id",
  ),
);

const run = Argument.Int("run").pipe(Argument.withDescription("A run's id"));

/** `reached` as a word an operator reads: where the commit stands against the target. */
const reachedWord = {
  merged: "reached the target",
  equivalent: "reached the target as an equivalent patch",
  unmerged: "not on the target",
  gone: "gone from the checkout",
} as const;

/**
 * `foreman runs commits <run>`: what a run wrote and whether each commit
 * reached the target, the branch its project's main checkout has out.
 */
export const runsCommitsCommand = Command.make("commits", { run }, ({ run }) =>
  Effect.gen(function* () {
    const recorded = yield* (yield* Records).commitsOfRun(run);
    if (Option.isNone(recorded)) {
      return yield* new Refused({ detail: `no run ${run}` });
    }
    yield* Console.log(runHeading(run, recorded.value));
    if (recorded.value.commits.length === 0) return yield* Console.log("  no commits recorded");
    const repository = yield* Repository;
    const checkout = (yield* checkouts).get(recorded.value.project);
    const target = checkout === undefined ? undefined : yield* repository.checkedOut(checkout);
    for (const { commit } of recorded.value.commits) {
      const standing =
        checkout === undefined || target === undefined
          ? "target unknown"
          : reachedWord[
              (yield* repository.resolve(checkout, commit)) === undefined
                ? "gone"
                : yield* repository.reached(checkout, commit, `refs/heads/${target}`)
            ];
      yield* Console.log(`  ${short(commit)}  ${standing}`);
    }
  }),
).pipe(
  Command.withDescription("Print the commits a run wrote and whether each reached the target"),
);

const runHeading = (id: number, recorded: RunCommits) =>
  `run ${id}  ${recorded.task} (${recorded.project})  ${recorded.work}  model ${Option.getOrElse(recorded.model, () => "-")}` +
  Option.match(recorded.forkPoint, {
    onNone: () => "",
    onSome: (fork) => `  forked from ${short(fork)}`,
  });

/**
 * `foreman runs backfill`: records the stored commit of each author run that
 * has none recorded yet. A run recorded before ranges were kept stored only
 * its tip, so each gets that one commit (with its patch id, while the commit
 * still exists in the project's checkout) and no fork point. A run whose
 * stored commit is older than the run is skipped and counted: that tip was
 * inherited, not written. Safe to repeat.
 */
export const runsBackfillCommand = Command.make("backfill", {}, () =>
  Effect.gen(function* () {
    const records = yield* Records;
    const repository = yield* Repository;
    const directories = yield* checkouts;
    const counts = { seeded: 0, withPatch: 0, gone: 0, unregistered: 0, predates: 0 };
    for (const { run, project, commit, startedAt } of yield* records.unrecordedCommits) {
      const directory = directories.get(project);
      if (directory === undefined) {
        counts.unregistered += 1;
        continue;
      }
      const full = yield* repository.resolve(directory, commit);
      // A stored commit older than its run is a tip the run inherited (it wrote
      // nothing, or stopped before committing), not its work.
      const committed =
        full === undefined ? undefined : yield* repository.committedAt(directory, full);
      if (committed !== undefined && Option.isSome(startedAt)) {
        if (Math.floor(committed.getTime() / 1000) < Math.floor(startedAt.value.getTime() / 1000)) {
          counts.predates += 1;
          continue;
        }
      }
      const patchId = full === undefined ? undefined : yield* repository.patchIdOf(directory, full);
      if (full === undefined) counts.gone += 1;
      if (patchId !== undefined) counts.withPatch += 1;
      yield* records.recordCommits(run, {
        commits: [patchId === undefined ? { commit } : { commit, patchId }],
      });
      counts.seeded += 1;
    }
    yield* Console.log(
      `seeded ${counts.seeded} runs (${counts.withPatch} with a patch id, ${counts.gone} whose commit is gone from its checkout); skipped ${counts.predates} whose stored commit predates the run; ${counts.unregistered} left for a project that is not registered`,
    );
  }),
).pipe(
  Command.withDescription(
    "Record the stored commit of each author run that has none recorded; safe to repeat",
  ),
);
