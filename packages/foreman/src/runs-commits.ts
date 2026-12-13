/**
 * `foreman runs of|commits|attach|backfill`: trace commits to the runs, and so the
 * models, that wrote them. The ledger holds one `run_commits` row per commit an
 * author run wrote (`tasks/src/run-commits.ts`); these commands read it, and
 * seed it for runs recorded before it existed. Git is asked through
 * `Repository`, and only the hash and patch id of a commit are stored.
 */
import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option } from "effect";
import { AUTHOR_WORK, type CommitRangeInput, type CommitRun, type RunCommits } from "tasks";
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

/**
 * A range as `<base>..<tip>`, the two revisions it names. The three-dot form
 * is a symmetric difference, not a run's commits, so it is refused.
 */
export const parseRange = (spec: string) => {
  const [base, tip, ...rest] = spec.split("..");
  return base === undefined ||
    base === "" ||
    tip === undefined ||
    tip === "" ||
    tip.startsWith(".") ||
    rest.length > 0
    ? Effect.fail(
        new Refused({ detail: `--range must be <base>..<tip>, two revisions (got "${spec}")` }),
      )
    : Effect.succeed({ base, tip });
};

/**
 * The range a person names for a run whose worktree is gone: the commits from
 * `base` (exclusive) to `tip` in `directory`, fixed now, with the same time
 * bound a dispatcher-written range has. A range that holds no such commit is
 * refused, because writing it would leave the run without commits.
 */
export const rangeBetween = (directory: string, spec: string, since?: Date) =>
  Effect.gen(function* () {
    const { base, tip } = yield* parseRange(spec);
    const repository = yield* Repository;
    const [fork, head] = yield* Effect.all([
      repository.resolve(directory, base),
      repository.resolve(directory, tip),
    ]);
    if (fork === undefined || head === undefined) {
      return yield* new Refused({
        detail: `${fork === undefined ? base : tip} names no commit in ${directory}`,
      });
    }
    const commits = yield* repository.commitsBetween(directory, fork, head, since);
    if (commits.length === 0) {
      return yield* new Refused({
        detail: `${spec} holds no commits${since === undefined ? "" : ` committed since the run started (${since.toISOString()})`}`,
      });
    }
    return {
      forkPoint: fork,
      commits: commits.map(({ commit, patchId }) =>
        patchId === undefined ? { commit } : { commit, patchId },
      ),
    } satisfies CommitRangeInput;
  }).pipe(
    Effect.mapError((error) =>
      error instanceof Refused
        ? error
        : new Refused({ detail: `could not read ${spec}: ${String(error)}` }),
    ),
  );

/** `rangeBetween` in the checkout of a registered project. */
export const rangeNamed = (project: string, spec: string, since?: Date) =>
  Effect.gen(function* () {
    const directory = (yield* checkouts).get(project);
    if (directory === undefined) {
      return yield* new Refused({ detail: `${project} is not a registered project` });
    }
    return yield* rangeBetween(directory, spec, since);
  });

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

const range = Flag.String("range").pipe(
  Flag.withDescription(
    "The run's commits as <base>..<tip>, read in its project's checkout: base is excluded, tip included",
  ),
);

/**
 * What an existing run must be for a range to attach: an author run (the only
 * kind that writes commits) that holds no range yet. A run with commits and a
 * fork point keeps them. A fork point alone is no range: a run recorded after
 * its branch landed stores the tip as its fork point and no commits, and that
 * is the run this repairs. Gives the project and the time the range is bounded by.
 */
export const attachable = (id: number, recorded: Option.Option<RunCommits>) =>
  Effect.gen(function* () {
    if (Option.isNone(recorded)) return yield* new Refused({ detail: `no run ${id}` });
    const run = recorded.value;
    if (!AUTHOR_WORK.some((work) => work === run.work)) {
      return yield* new Refused({
        detail: `run ${id} is a ${run.work} run; only author runs (${AUTHOR_WORK.join(", ")}) hold commits`,
      });
    }
    if (Option.isSome(run.forkPoint) && run.commits.length > 0) {
      return yield* new Refused({
        detail: `run ${id} already has a range, forked from ${short(run.forkPoint.value)}; a recorded range is not replaced`,
      });
    }
    return { project: run.project, since: Option.getOrUndefined(run.startedAt) };
  });

/**
 * `foreman runs attach <run> --range <base>..<tip>`: gives a run recorded
 * without commits (its worktree was gone when it was recorded) the range it
 * wrote. The range keeps the ledger's rules: only commits committed since the
 * run started count, and a commit another run already recorded stays with that
 * run (the first run to record a commit keeps it).
 */
export const runsAttachCommand = Command.make("attach", { run, range }, (args) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const target = yield* attachable(args.run, yield* records.commitsOfRun(args.run));
    const named = yield* rangeNamed(target.project, args.range, target.since);
    yield* records.recordCommits(args.run, named);
    const held = new Set(
      Option.match(yield* records.commitsOfRun(args.run), {
        onNone: () => [],
        onSome: (now) => now.commits.map((c) => c.commit),
      }),
    );
    const mine = named.commits.filter(({ commit }) => held.has(commit)).length;
    const taken = named.commits.length - mine;
    yield* Console.log(
      `attached ${mine} commits since ${short(named.forkPoint)} to run ${args.run}` +
        (taken > 0 ? `; ${taken} already belong to another run, which keeps them` : ""),
    );
  }),
).pipe(
  Command.withDescription(
    "Attach the commits of <base>..<tip> to an author run that has none recorded",
  ),
);
