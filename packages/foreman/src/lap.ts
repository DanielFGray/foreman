import { Option } from "effect";
import { isExit, type Run } from "tasks";
import { type Exit, exitAt, type Pipeline } from "./pipeline.ts";

/**
 * What foreman reads off a task's runs.
 *
 * A **lap** is the task's latest author run and every run after it. Each review
 * fact reads only the current lap, so a new author run leaves everything the
 * last reviews said behind with no code that clears it. A task with no author
 * run (work launched by hand) has one lap: all its runs.
 */
interface Runs {
  readonly runs: ReadonlyArray<Run>;
}

/** Whether a run is a correction round: the lap's author answering a reviewer's findings. */
export const isRound = (run: Run): boolean => run.work === "correction";

/**
 * The runs of the current lap, oldest first. A correction round belongs to the
 * lap it answers and starts none, so the reviewer it was sent by stays in it.
 */
export const lapOf = ({ runs }: Runs): ReadonlyArray<Run> => {
  const start = runs.findLastIndex((run) => run.role === "author" && !isRound(run));
  return start < 0 ? runs : runs.slice(start);
};

/** The run that started the current lap: who authored its branch. Empty before any author ran. */
export const lapAuthor = (task: Runs): Option.Option<Run> =>
  Option.fromNullishOr(task.runs.findLast((run) => run.role === "author" && !isRound(run)));

/** The outside author of the current lap, if this branch entered through submit. */
export const submissionOf = (task: Runs): Run | undefined => {
  const author = Option.getOrUndefined(lapAuthor(task));
  return author?.submission === undefined ? undefined : author;
};

export const authoredBy = (task: Runs): string | undefined =>
  lapAuthor(task).pipe(
    Option.flatMap((run) => run.rung),
    Option.getOrUndefined,
  );

/**
 * Rounds a review allows: an author that cannot act on clear mechanical
 * findings by then is telling the reviewer its rung is too low, and only a
 * returned task records that.
 */
export const MAX_ROUNDS = 2;

/** The correction rounds the current author has been sent: the lap's correction runs. */
export const roundsOf = (task: Runs): number => lapOf(task).filter(isRound).length;

/**
 * The role of the agent run at work: the newest open agent run's, which is the
 * author's while it answers a correction round the open reviewer sent. With no
 * run open, the reviewer when the lap has one, else the author.
 */
export const roleAtWork = (task: Runs): "author" | "review" => {
  const open = task.runs.findLast((run) => run.open && run.role !== "check");
  return open === undefined
    ? reviewedBy(task) === undefined
      ? "author"
      : "review"
    : open.role === "review"
      ? "review"
      : "author";
};

/** The name of the lap's open review run: the reviewer that owns the task now. */
export const reviewedBy = (task: Runs): string | undefined =>
  Option.fromNullishOr(lapOf(task).find((run) => run.role === "review" && run.open)).pipe(
    Option.flatMap((run) => run.rung),
    Option.getOrUndefined,
  );

/**
 * The usage wall the harness reported on the task's open run of this role.
 * It lasts only while that run is open, so a later run starts with none.
 */
export const reportedWall = (task: Runs, role: Run["role"]): string | undefined =>
  Option.getOrUndefined(
    Option.fromNullishOr(task.runs.findLast((run) => run.role === role && run.open)).pipe(
      Option.flatMap((run) => run.wall),
    ),
  );

/**
 * When the harness last reported that the task's open run of this role ended
 * its turn. Cleared when the next turn starts; absent for a busy turn or a
 * harness that reports no turn hooks.
 */
export const reportedTurnEnd = (task: Runs, role: Run["role"]): Date | undefined =>
  Option.getOrUndefined(
    Option.fromNullishOr(task.runs.findLast((run) => run.role === role && run.open)).pipe(
      Option.flatMap((run) => run.turnEndedAt),
    ),
  );

/** The reviewers that stopped this lap without naming an exit. */
export const reviewFailedBy = (task: Runs): ReadonlyArray<string> =>
  lapOf(task).flatMap((run) =>
    run.role === "review" && Option.contains(run.ending, "stopped") ? Option.toArray(run.rung) : [],
  );

/**
 * The lap's last run that named an exit: the one that placed the task where it
 * is. A correction round's exit places nothing: the task stays at the review
 * its author's exit placed it at, the open one or, when the round took the
 * reviewer's slot, the one that follows the round.
 */
export const lastExit = (task: Runs): Run | undefined =>
  lapOf(task).findLast((run) => !isRound(run) && Option.exists(run.ending, isExit));

/**
 * Whether the lap's last exit is a review verdict named on `tip`: a verdict
 * no later commit has voided, so its own route settles the task.
 */
export const judgedAt = (task: Runs, tip: string | undefined): boolean => {
  const run = lastExit(task);
  return run?.role === "review" && tip !== undefined && Option.contains(run.commit, tip);
};

/**
 * The commit a land or a done takes: the one the exit that routed the task
 * there was named on. Landing merges this commit by id, and refuses a tip that
 * has moved past it.
 */
export const routedCommit = (task: Runs): string | undefined =>
  Option.fromNullishOr(lastExit(task)).pipe(
    Option.flatMap((run) => run.commit),
    Option.getOrUndefined,
  );

/**
 * The lap's land run: the landing of a task whose route goes on past its land.
 * Its work is then in its target, so the commit the land run names is the
 * task's tip, and its base the target before the landing, for every block
 * after it; the branch and worktree are gone.
 */
export const landingOf = (task: Runs): Run | undefined =>
  lapOf(task).findLast((run) => run.role === "land");

/** The commit the task's work landed as, on a route that goes on past its land. */
export const landedCommit = (task: Runs): string | undefined =>
  Option.fromNullishOr(landingOf(task)).pipe(
    Option.flatMap((run) => run.commit),
    Option.getOrUndefined,
  );

/** The rung of the run that named the exit that placed the task where it is. */
export const routedRung = (task: Runs): string | undefined =>
  Option.fromNullishOr(lastExit(task)).pipe(
    Option.flatMap((run) => run.rung),
    Option.getOrUndefined,
  );

/** Whether the open reviewer named its exit, and settle has not yet closed its run. */
export const reviewerNamed = (task: Runs): boolean =>
  lapOf(task).some((run) => run.role === "review" && run.open && Option.isSome(run.ending));

/**
 * The commit a task working on the operator's branch started from: the base
 * its first such author run recorded. Every later author continues on top of
 * that work (a return has no undo there), so a reviewer reads all of it.
 */
export const directBase = (task: Runs): string | undefined =>
  Option.fromNullishOr(
    task.runs.find((run) => run.role === "author" && Option.isSome(run.base)),
  ).pipe(
    Option.flatMap((run) => run.base),
    Option.getOrUndefined,
  );

/**
 * The claim exit the lap's author named, as drawn now: its claim that the
 * trunk already does what the task asks, or nothing when it made none.
 *
 * A backlog outlives the code it describes: work gets done under another
 * task's branch, or by hand, and the entry for it stays open. An author sent
 * to one of those has nothing to write, and every ending it can reach says
 * something false. Committing anything at all fabricates work; stopping is
 * read as a crash, which costs a rung and dispatches the same discovery again
 * at a more expensive model, forever.
 *
 * So the finding is a claim the author records by naming its block's claim
 * exit (`empty: claim`, `already-done` in the example blueprints), and the
 * branch it hands over is legitimately empty. The property, not the name,
 * makes the claim, so a rename keeps it; the prompt explains the exit, under
 * its name as drawn, only to a block that declares one (`exitsSection` in
 * `src/prompt.ts`).
 *
 * It is a claim: "it is already done" is exactly what a model too weak for the
 * task would say to escape it, so a reviewer confirms it against the trunk
 * like any other diff, and only the reviewer's approval closes the task.
 */
export const authorClaim = (task: Runs, pipeline: Pipeline): Exit | undefined => {
  const author = lapOf(task).find((run) => run.role === "author");
  const exit = exitAt(
    pipeline,
    Option.getOrUndefined(author?.node ?? Option.none()),
    Option.getOrUndefined(author?.ending ?? Option.none()),
  );
  return exit?.empty === "claim" ? exit : undefined;
};

/** The review block's exit that returns a task to its author, and the block that declares it. */
export interface SendBack {
  readonly node: string;
  readonly exit: Exit;
}

/**
 * The exit an operator names to send a task back, as the drawing declares it:
 * the one exit of the review block that placed the task where it waits which
 * charges the author (`fails: author`). The property, not the name, makes the
 * return, so a renamed exit stays one. Nothing when the task's last exit came
 * from no review block, or that block has no such exit or several.
 */
export const sendBackOf = (task: Runs, pipeline: Pipeline): SendBack | undefined => {
  const last = lastExit(task);
  const node = Option.getOrUndefined(last?.node ?? Option.none());
  const block = pipeline.nodes.find((candidate) => candidate.id === node);
  if (block?.kind !== "agent" || block.role !== "review") return undefined;
  const returns = block.exits.filter((exit) => exit.fails === "author");
  const [only] = returns;
  // A task a return already sent back waits for its author: nothing to send back again.
  if (
    returns.length !== 1 ||
    only === undefined ||
    Option.contains(last?.ending ?? Option.none(), only.id)
  ) {
    return undefined;
  }
  return { node: block.id, exit: only };
};
