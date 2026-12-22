import { DateTime, Option } from "effect";
import type { AgentRole, WaitStep, Worker } from "../fleet.ts";
import { authoredBy, reviewerNamed, reviewedBy, roleAtWork, submissionOf } from "../lap.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import { isAgentLog, isResearch, type Item } from "../records.ts";
import { blockedOf } from "../run-step.ts";
import { isNamed, type Charge, type Run } from "tasks";
import { aggregate } from "../hc.ts";
import { claimsAlreadyDone } from "./placement.ts";
import type { Active, Owned } from "./model.ts";

/**
 * Whether a claimed task is the fleet's: foreman recorded an author, accepted
 * a submitted patch, or opened a worker for it. Any other claim was made by hand:
 * it is work in progress that foreman cannot see, so it shows as working, and
 * `decisionsOf` never asks about it — nothing foreman could do would continue
 * the work on that session's own branch.
 */
export const isFleetWork = (claimed: Active): boolean =>
  claimed.worker !== undefined || hasPipelineAuthor(claimed.task);

const hasPipelineAuthor = (task: Item): boolean =>
  authoredBy(task) !== undefined || submissionOf(task) !== undefined;

/**
 * What the dashboard must ask about.
 *
 * Three kinds, and each answers differently. A claimed task of the fleet's
 * with no worker in its workspace is an author that vanished and can be
 * retried; a
 * reviewing task with an open review run and an empty workspace is a reviewer
 * that vanished mid-verdict; a workspace whose task is neither claimed nor
 * under review is residue — the task is unclaimed, so nobody owns the
 * workspace — and the only answer is to close it.
 *
 * Residue is only asked about when foreman cannot prove it is spent, and a role
 * is that proof: dispatch opens a workspace, claims the task, and only then
 * spawns the agent that labels the pane, so a role on an unclaimed task's
 * workspace means the claim happened and was given up — settle sweeps those. A
 * workspace with no role is either a dispatch in flight, which resolves itself
 * within the tick, or one that died between opening and spawning, which nothing
 * else clears if the task is never offered again.
 */
export const decisionsOf = (
  claimed: ReadonlyArray<Active>,
  reviewing: ReadonlyArray<Active>,
  owned: ReadonlyArray<Owned>,
): ReadonlyArray<Active> => [
  // A hand-started worker that exited is its coordinator's to answer, not a
  // vanished worker foreman must decide about.
  ...claimed.filter(
    (claim) =>
      isFleetWork(claim) &&
      (claim.worker === undefined ||
        (claim.worker.owner === "foreman" && claim.worker.state === "gone")),
  ),
  ...reviewing.filter(
    ({ task, worker }) =>
      reviewedBy(task) !== undefined &&
      // A reviewer that named its exit did not vanish, it finished: the task
      // waits on the checkout being clean, not on an answer, and its pane is
      // gone precisely because there was nothing left for it to do.
      !reviewerNamed(task) &&
      (worker === undefined || worker.state === "gone"),
  ),
  ...owned.filter(({ task, worker }) => task.status !== "in_progress" && worker.roles.size === 0),
];

/**
 * The tally of a task's run of failed dispatches: the latest error, how many
 * failures in a row it has had, and how many failures the run has had
 * whatever their text. `isHeld` says when the run stops the task being offered.
 */
export interface DispatchFailure {
  readonly detail: string;
  readonly count: number;
  readonly tries: number;
}

/**
 * How many failed dispatches a run may have, whatever their text, before the
 * task is held. Each failure writes a task-log line, and that write wakes the
 * dispatcher, so an error whose text differs on every try (a temp path, a pid)
 * would otherwise write a line per try without end. It stays well under the
 * comments a remote tracker's snapshot holds, so a reading sees the cap reached.
 */
export const FAILURE_CAP = 3;

/**
 * Whether a run of failures holds its task out of the queue as a decision:
 * two identical failures in a row, or `FAILURE_CAP` of any text.
 */
export const isHeld = (failure: DispatchFailure): boolean =>
  failure.count >= 2 || failure.tries >= FAILURE_CAP;

/**
 * What one dispatch failure means, from the failures already tallied.
 *
 * The failure that holds the task is a decision: logged once with the error,
 * and from there the task is held out of the queue rather than re-attempted.
 * Before that, a failure with a new error is news and is logged. Anything
 * else is quiet, since nothing has changed to report.
 */
export type FailureReport = "first" | "held" | "quiet";

/** The task-log line a failed dispatch writes: the tally is read back from these. */
export const FAILURE_LINE = "foreman: dispatching failed: ";

/** The task-log line a retry writes: it ends a run of failures. */
export const FAILURE_CLEARED_LINE = "foreman: dispatch failures cleared by retry";

/**
 * The failure tally a task's log holds: the run of failure lines, counted past
 * any ordinary notes. Only a retry or a started dispatch ends the run; a note
 * (the operator's, an agent's) neither ends nor extends it, so a note saying
 * the cause is still there leaves the task held.
 */
export const failureInLog = (
  logs: ReadonlyArray<{ readonly message: string }>,
): DispatchFailure | undefined => {
  let tally: DispatchFailure | undefined;
  for (const { message } of logs) {
    if (message.startsWith(FAILURE_LINE))
      tally = nextFailure(tally, message.slice(FAILURE_LINE.length)).failure;
    else if (message === FAILURE_CLEARED_LINE || isAgentLog(message)) tally = undefined;
  }
  return tally;
};

/** The tally after one more failure with `detail`, and what that failure is worth reporting. */
export const nextFailure = (
  prior: DispatchFailure | undefined,
  detail: string,
): { readonly failure: DispatchFailure; readonly report: FailureReport } => {
  const same = prior !== undefined && prior.detail === detail;
  const failure = {
    detail,
    count: same ? prior.count + 1 : 1,
    tries: (prior?.tries ?? 0) + 1,
  };
  const holds = isHeld(failure) && (prior === undefined || !isHeld(prior));
  return { failure, report: holds ? "held" : !same ? "first" : "quiet" };
};

/**
 * The tasks whose run of dispatch failures holds them (`isHeld`).
 *
 * These are held out of the queue and surfaced as decisions instead of being
 * re-attempted every tick.
 */
export const failedTasks = (
  failures: ReadonlyMap<string, DispatchFailure>,
): ReadonlyArray<readonly [string, DispatchFailure]> =>
  [...failures].filter(([, failure]) => isHeld(failure));

/**
 * The text a dispatch-failure decision row shows: the error, and the action
 * that clears it. `retry` writes a line in the task's log that ends the tally,
 * from the CLI or the dashboard, with no restart.
 */
export const dispatchFailureDetail = (detail: string): string =>
  `${detail} — dispatch stopped after repeated failures. Fix the cause, then retry the task; the retry clears the count.`;

/**
 * The decision row for each task that failed twice. A task the store cannot
 * answer for was closed or deleted since it failed, so it has no row.
 */
export const failureDecisions = (
  failed: ReadonlyArray<readonly [string, DispatchFailure]>,
  items: ReadonlyMap<string, Item>,
): ReadonlyArray<Active> =>
  failed.flatMap(([task, failure]): ReadonlyArray<Active> => {
    const item = items.get(task);
    return item === undefined
      ? []
      : [
          {
            task: item,
            worker: undefined,
            kind: undefined,
            cause: { _tag: "DispatchFailed", detail: dispatchFailureDetail(failure.detail) },
          },
        ];
  });

/**
 * The statuses from which a task still reaches an agent on its own.
 *
 * `open` is the queue, which resumes the branch rather than reading it, and
 * orders by age already. `in_progress` is a claim — at any step of the drawing,
 * worked or vanished — and is reclaimed back to `open` when it goes stale.
 * Every one of them ends with the branch read.
 */
const REACHABLE: ReadonlySet<string> = new Set(["open", "in_progress"]);

/**
 * Whether a branch holds commits that nothing is ever going to pick up.
 *
 * Every other column is read from the task store, which stops mentioning a branch the
 * moment its task is closed, reclaimed or deleted — while the commits stay. So
 * this asks the branches, and two facts answer it.
 *
 * `merged` is the whole test for holding commits the checkout has not taken. An
 * untouched branch still points at the trunk commit it was cut from, so it is
 * reachable from `HEAD` and merged by definition; nothing empty survives here.
 *
 * The status is the whole test for whether anything will reach it. This is a
 * narrower question than "has anyone reviewed this", deliberately: a task in
 * the queue with commits behind it is not abandoned, it is next in line, and
 * the queue is already the bucket that works oldest first. Listing those would
 * name the ordinary case as an exception — and dispatching a reviewer at one
 * would read a diff its author is half way through.
 *
 * What is left is work that has fallen out of every mechanism foreman has: a
 * task marked done whose branch never landed, one canceled with commits still
 * on it, and one deleted outright, which has no status at all.
 */
export const isUnread = (branch: {
  readonly merged: boolean;
  readonly status: string | undefined;
}): boolean => !branch.merged && !REACHABLE.has(branch.status ?? "");

/**
 * How long an unread branch has been waiting, for the oldest-first order.
 *
 * A branch whose task is gone has no activity to read and sorts first: it is
 * the one nothing can recover on its own, so it is the one an operator should
 * see at the top rather than under everything foreman is already handling.
 */
export const waiting = (branch: { readonly activity: Date | undefined }): number =>
  branch.activity?.getTime() ?? 0;

/**
 * Whether foreman may put an unread branch back in front of a reviewer itself.
 *
 * `done` is the one status where it can. It says the task finished, so the
 * branch was work somebody meant to keep, and unmerged commits behind it mean
 * a landing that never completed — a state foreman's own pipeline produced and
 * can therefore correct without asking.
 *
 * `canceled` is not the same answer wearing a different word. Somebody decided
 * that work should not happen, and an automatic review would spend a rung
 * relitigating the decision; those branches are shown and left. A deleted task
 * has no id to dispatch against at all.
 */
export const recoverable = (branch: { readonly status: string | undefined }): boolean =>
  branch.status === "done";

/**
 * Shapes the dashboard's landed column out of every done task the task store returns.
 *
 * tasks list has no limit and no order foreman can rely on — it comes back
 * grouped by project in config order — so the window is applied here and the
 * survivors are put in landing order. `lastActivityAt` is when a done task
 * was last touched, which for a done task is when it landed.
 */
export const landedColumn = (
  landed: ReadonlyArray<Item>,
  now: DateTime.DateTime,
  windowDays: number,
): ReadonlyArray<Item> => {
  const cutoff = DateTime.subtract(now, { days: windowDays });
  return landed
    .filter((item) => DateTime.isGreaterThan(DateTime.fromDateUnsafe(item.lastActivityAt), cutoff))
    .sort((first, second) => second.lastActivityAt.getTime() - first.lastActivityAt.getTime());
};

/**
 * Splits work handed back for review by whether there is any work in it.
 *
 * Two proofs are needed, and the task store can only give one. The `by-*` label proves
 * foreman authored the branch; only a commit on that branch proves the author
 * produced something. An agent can hand off having written nothing, and then a
 * reviewer is paid to read an empty diff — or, on a task small enough to skip
 * review, an empty merge commit lands.
 *
 * `committed` holds the tasks whose branch carries commits of its own, which is
 * the same read that finds unread branches. Of its own, not merely of ones
 * the checkout lacks: a branch already merged — by foreman on an earlier tick,
 * or by hand — proves its author wrote something just as well, and reading that
 * as an empty branch sends finished work back to the queue.
 *
 * Two empty branches are worth a reviewer. One is the author's claim that the
 * trunk already does what the task asks — a finding about the codebase rather
 * than an absence of work, and the only ending that closes a task the backlog
 * has outlived. The other is a task labelled `research`, whose deliverable is a
 * report in the task log rather than commits. Both are claims, not verdicts:
 * the reviewer confirms the already-done one against the trunk and the research
 * one against its evidence, and an ordinary rejection sends a false one back.
 *
 * An author that named a blocked ending hands nothing on, so its empty branch
 * is no failure: its handoff parks the task (`held` in `run-step.ts`).
 */
export const reviewable = (
  reviewing: ReadonlyArray<Active>,
  committed: ReadonlySet<string>,
  pipelines: ReadonlyMap<string, ProjectPipeline>,
): {
  readonly review: ReadonlyArray<Active>;
  readonly unbacked: ReadonlyArray<Active>;
} => {
  const authored = reviewing.filter(({ task }) => hasPipelineAuthor(task));
  const readable = ({ task }: Active) =>
    committed.has(task.id) ||
    claimsAlreadyDone(pipelines, task) ||
    isResearch(task) ||
    blockedOf(task, "author") !== undefined;
  return {
    review: authored.filter(readable),
    unbacked: authored.filter((active) => !readable(active)),
  };
};

/**
 * The workspaces this dispatcher owns, out of a roster that shows every dispatcher's.
 *
 * The fleet lists every task's workers whoever started them. Two foremen
 * against different configs are not competing for the same slots, so the
 * fleet's own label is the only ownership a worker carries. A foreman worker's
 * checkout is what the config's project set scopes, and the fleet reports it,
 * so this is settled before the store is asked anything.
 *
 * The checkout rather than the task's project, because the checkout is what
 * foreman acts on — worktree, branch, landing — and it is still there after
 * the task is deleted, which is when ownership most needs an answer. A
 * foreman workspace with no worktree at all has no checkout to be scoped by and
 * is therefore nobody's: foreman never opens one.
 *
 * A hand worker has no checkout label, so it is kept whatever its checkout;
 * the caller scopes it by its task's project instead.
 */
export const ours = (
  roster: ReadonlyArray<Worker>,
  checkouts: ReadonlySet<string>,
): ReadonlyArray<Worker> =>
  roster.filter(
    (worker) =>
      worker.owner === "hand" ||
      (worker.repository !== undefined && checkouts.has(worker.repository)),
  );

/**
 * The workspaces this dispatcher may act on, split out of a roster that shows
 * every dispatcher's.
 *
 * The caller has already scoped the roster to the checkouts the config names,
 * which is the ownership the world records. What is left here is the join to
 * the store: a workspace whose task the store denies is an orphan the caller
 * surfaces, and it must not eat a slot nothing will ever free.
 *
 * Both shapes come back from the same pass so they cannot disagree: `owned` is
 * what settle and the dashboard may touch, and `workers` is the roster shape
 * slots are counted from.
 */
export const scopeRoster = (
  roster: ReadonlyArray<Worker>,
  tasks: ReadonlyMap<string, Item>,
): {
  readonly owned: ReadonlyArray<Owned>;
  readonly workers: ReadonlyArray<Worker>;
} => {
  const owned: Array<Owned> = [];
  const kept = new Set<string>();
  const scoped = new Map<string, Worker>();
  for (const listed of roster) {
    const task = tasks.get(listed.task);
    if (!task) continue;
    const worker = withoutSpentPanes(listed, task);
    kept.add(worker.task);
    scoped.set(worker.task, worker);
    // The pane judged is the agent at work: the author's while it answers a
    // correction round, though the reviewer that sent it is still open.
    const role = roleAtWork(task);
    const pane = worker.roles.get(role);
    owned.push({
      task,
      worker: { ...worker, state: pane?.state ?? "gone", since: pane?.since },
      kind: role === "review" ? reviewedBy(task) : authoredBy(task),
    });
  }
  return {
    owned,
    workers: roster.flatMap((worker) => (kept.has(worker.task) ? [scoped.get(worker.task)!] : [])),
  };
};

/**
 * The worker with every pane whose run is over read as `settled`.
 *
 * A run is over when it named its exit or closed: the agent's turn has
 * nothing left that foreman waits on, and the run record is what foreman knows
 * first-hand. The pane's status is the harness's report, and a harness can
 * keep saying `working` after its run finished (an opencode pane did). Reading
 * that report would keep the role busy for good: the slot stays taken, the
 * run never closes, and the next agent never starts. A role with no run (a
 * hand terminal, or a pane started before its run was recorded) keeps the
 * pane's own state.
 */
const withoutSpentPanes = (worker: Worker, task: Item): Worker => {
  const roles = new Map(
    [...worker.roles].map(([role, pane]) => {
      const spent = worker.owner === "foreman" && runOf(task, role) === "over";
      return [
        role,
        spent && pane.state === "working" ? { ...pane, state: "settled" as const } : pane,
      ];
    }),
  );
  const pane = aggregate([...roles.values()]);
  return { ...worker, roles, state: pane?.state ?? "gone", since: pane?.since };
};

/**
 * What a wait on a task's agents does next, for one role or every role.
 *
 * A working pane is waited on until its turn ends (`turn`), whatever its run
 * says: a reviewer waits this way on the correction round it sent, whose
 * author run is open beside the reviewer's own. An idle pane whose run is open and has named no exit
 * is still at work, because an agent's turn can end mid-task (a retry, a turn
 * that ends before its next tool call) and only settle may call that a stop;
 * it waits for the next store write (`idle`), which an exit or settle's stop
 * makes. A blocked pane needs a person, and a gone one has no agent, so
 * neither is waited on. A role with no run (a hand terminal, or a pane
 * started before its run was recorded) has only its pane to go by.
 */
export const waitStepOf = (
  worker: Worker | undefined,
  task: Pick<Item, "runs">,
  role: AgentRole | undefined,
): WaitStep => {
  const steps = [...(worker?.roles ?? [])]
    .filter(([candidate]) => role === undefined || candidate === role)
    .map(([candidate, pane]): WaitStep => {
      if (pane.state === "working") return "turn";
      const run = worker!.owner === "foreman" ? runOf(task, candidate) : "none";
      return pane.state === "settled" && run === "open" ? "idle" : "done";
    });
  return steps.includes("turn") ? "turn" : steps.includes("idle") ? "idle" : "done";
};

/**
 * Where a role's newest run stands. It is over when it named its exit or
 * closed: the agent's turn has nothing left that foreman waits on, and the run
 * record is what foreman knows first-hand.
 */
const runOf = (task: Pick<Item, "runs">, role: AgentRole): "none" | "open" | "over" => {
  const run = task.runs.findLast((candidate) => candidate.role === role);
  if (run === undefined) return "none";
  return !run.open || Option.exists(run.ending, isNamed) ? "over" : "open";
};

/**
 * What a climb reads off a task: which rung it is on, and how to name it.
 *
 * Written structurally because both a queued task and a claimed one climb, and
 * they are different shapes — a queued task has no status yet.
 */
export interface Climbing {
  readonly id: string;
  readonly project: string;
  readonly title: string;
  readonly labels: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<Run>;
  readonly charges: ReadonlyArray<Charge>;
  readonly parked: string | undefined;
}

/** History read above a stopped agent's screen when looking for a usage wall. */
