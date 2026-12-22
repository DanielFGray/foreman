// Which writes an event on a task makes: one row of the joint table in
// `docs/task-and-run-machines.md`, decided from the task and foreman's rules
// alone. The dispatcher observes an event, asks `stepOf` for its row, has
// `Records.write` write it, and then does its own I/O. The pipeline tracer
// folds the same rows over a task held in memory with `applyRow`, so both read
// one copy of the rules.
import { Option } from "effect";
import {
  type BlockedReason,
  blockedReasonOf,
  type Charge,
  type CheckRun,
  type CommitRangeInput,
  type Ending,
  type LandRun,
  type NewRunInput,
  type Run,
  type VerdictRun,
  type SubmissionRun,
} from "tasks";
import { authoredBy, isRound, lapOf, reviewedBy, reviewFailedBy, submissionOf } from "./lap.ts";
import {
  authorFor,
  type Choice,
  type Ladder,
  levelSpent,
  levelPeers,
  startFloorFor,
} from "./ladder.ts";
import { drawnBy, reviewerFor, type Reviewer, type Seats } from "./reviewers.ts";
import type { AgentNode, CommandNode, Exit, Pipeline } from "./pipeline.ts";
import { exitAt, QUEUE, returnsToAuthor } from "./pipeline.ts";
import {
  attemptsOf,
  countOf,
  failuresOf,
  isResearch,
  type Item,
  SIZE,
  type TaskStatus,
} from "./records.ts";
import { type FeedLine, oneLine } from "./fleet-events.ts";
import type { AgentRole } from "./fleet.ts";

/** What happened to a task: what the dispatcher observed, or what the tracer pretends. */
export type RunEvent =
  | { readonly _tag: "Submitted"; readonly run: SubmissionRun; readonly park?: string | undefined }
  /** An author starts at its block: the task is claimed and its run opens. */
  | { readonly _tag: "AuthorStarted"; readonly run: NewRunInput }
  /**
   * The lap's author starts a correction round: a run of its own. The task
   * keeps its status. The reviewer that sent the findings stays open, unless
   * the round takes its slot (`takesReviewSlot`): then that reviewer's run
   * closes `released` in the same write, with no verdict and no charge. The
   * author's exit still stands the task at its review, so a fresh review
   * follows the round.
   */
  | {
      readonly _tag: "RoundStarted";
      readonly run: NewRunInput;
      readonly takesReviewSlot: boolean;
    }
  /** A new author replaces one whose pane vanished, whose run ends `vanished`. */
  | { readonly _tag: "AuthorReplaced"; readonly run: NewRunInput }
  /**
   * A reviewer starts, reading the tip its run records. The author's run
   * closes `done` at that tip, and a review run still open belongs to a
   * reviewer this one replaces, so it ends `released`.
   */
  | {
      readonly _tag: "ReviewStarted";
      readonly run: NewRunInput;
      /** What the author wrote, which closes with it when it named no exit. */
      readonly range?: CommitRangeInput | undefined;
    }
  /**
   * The agent of the open run names the exit with id `exit`, on the commit the
   * task's tip is at, with the notes it wrote for the next agent.
   */
  | {
      readonly _tag: "ExitNamed";
      readonly exit: string;
      readonly commit: string | undefined;
      readonly notes: Option.Option<string>;
      /** What an author's exit leaves: its commits, fork point to tip. Absent for a reviewer's. */
      readonly range?: CommitRangeInput | undefined;
      /** The caller's role: the exit lands on its own open run, whichever is newest. */
      readonly role?: AgentRole | undefined;
    }
  /**
   * The pane of an agent that named an exit is idle: its exit is charged and
   * its run closes, an author's that named none at the task's tip. Only the
   * run of `role` closes: a correction round's author hands off while the
   * reviewer that sent it is still reading.
   */
  | {
      readonly _tag: "HandedOff";
      readonly role: AgentRole;
      readonly tip: string | undefined;
      readonly range?: CommitRangeInput | undefined;
    }
  /** A reviewer's exit sent the task back to the queue. */
  | { readonly _tag: "ReviewReturned" }
  /**
   * The task a blocked run waited on closed, so the tracker lists the task as
   * ready again: its park (`unblockedOf`) clears, and it is queued work.
   */
  | { readonly _tag: "Unblocked"; readonly park: string }
  /**
   * The task is back in the queue, and an agent's run is still open: an
   * author's exit wired to the queue, or a task reopened by hand.
   */
  | { readonly _tag: "Requeued" }
  /**
   * An agent sat idle past the stall grace without naming an exit. `who` names
   * it in the park reason, as the operator knows it. `conflicts` are the paths
   * an author's branch conflicts in with its target, absent when it merges.
   */
  | {
      readonly _tag: "Stalled";
      readonly role: "author" | "review";
      readonly who: string;
      readonly conflicts?: ReadonlyArray<string> | undefined;
    }
  /**
   * The author stopped with no exit and its block is not asked: its pane is
   * gone (`vanished`), or it handed back an empty branch (`stopped`).
   */
  | { readonly _tag: "Stopped"; readonly ending: "stopped" | "vanished" }
  /** An agent stopped on its account's usage wall. */
  | { readonly _tag: "Walled"; readonly role: "author" | "review" }
  /** A command block's command ran on the task's tip; `check` is the run it records. */
  | { readonly _tag: "Checked"; readonly block: CommandNode; readonly check: CheckRun }
  /**
   * The operator sent the task back where a reviewer's exit led it, naming
   * that exit at the review block with the findings the next author reads.
   */
  | { readonly _tag: "SentBack"; readonly verdict: VerdictRun }
  | { readonly _tag: "ProtectedHeld"; readonly reason: string }
  | {
      readonly _tag: "ProtectedDecided";
      readonly decision: "approve" | "return";
      readonly expectedPark: string;
      readonly verdict: VerdictRun;
    }
  /**
   * The task's work is in its target: merged, already present, or done. A land
   * whose route goes on past it (`landedExitOf`) passes `onward`, the land run
   * that names its exit: the task stays claimed and placement walks on from it.
   * Without it, the landing ends the route and completes the task.
   */
  | { readonly _tag: "Landed"; readonly onward?: LandRun | undefined }
  /** The branch would not merge because the trunk moved after the branch was cut from it. */
  | { readonly _tag: "Conflicted" }
  /**
   * The operator closed the task's pull request without a merge, and the
   * project returns such a task to the queue at the same rung.
   */
  | { readonly _tag: "Withdrawn" }
  /** The merged branch broke the project's verification. */
  | { readonly _tag: "Broke" }
  /** The operator moves the task one rung up for its next author. */
  | { readonly _tag: "Climbed" };

/**
 * The rules a step reads: the ladder and the reviewers, the stop limit, and the
 * drawing the task runs in.
 */
export interface StepRules extends Seats {
  readonly attemptsPerLevel: number;
  readonly pipeline: Pipeline | undefined;
}

/** The status move a row makes, by the tracker's name for it. */
export type TrackerMove = "claim" | "reopen" | "complete";

/**
 * One row of the joint table: every write an event makes, which
 * `Records.write` makes in one transaction.
 */
export interface Row {
  readonly move: TrackerMove | undefined;
  /** Closes the open runs that have an ending for their role; an exit an agent named stands. */
  readonly close:
    | {
        readonly author?: Ending;
        readonly review?: Ending;
        /** The tip an author run that named no exit closes at. */
        readonly commit?: string | undefined;
        /** The commits that author run wrote, to that tip. */
        readonly range?: CommitRangeInput | undefined;
      }
    | undefined;
  /**
   * Names the exit of the open agent run by its id, with the commit it is
   * named on. `run` is the run the step was decided against: the store writes
   * the exit only while that run is still open, so a run that replaced it
   * between the read and the write never takes the exit.
   */
  readonly exit:
    | {
        readonly run: number | undefined;
        readonly ending: string;
        readonly commit: string | undefined;
        readonly notes: Option.Option<string>;
        readonly range?: CommitRangeInput | undefined;
        /** The role of the run it is named on; absent, the newest open agent run. */
        readonly role?: AgentRole | undefined;
      }
    | undefined;
  readonly submission?: SubmissionRun;
  /** A check run, written closed. */
  readonly check: CheckRun | undefined;
  /** A land run on a route that goes on past its land, written closed. */
  readonly landing: LandRun | undefined;
  /** An operator's verdict at a review block, written closed. */
  readonly verdict: VerdictRun | undefined;
  /** The rungs charged with failing the task. */
  readonly charges: ReadonlyArray<string>;
  /** Why the task is parked for the operator. */
  readonly park: string | undefined;
  /** The exact park to clear. A different park makes the write fail. */
  readonly clearPark: string | undefined;
  readonly open: NewRunInput | undefined;
  /** What landing made of the lap's author run. */
  readonly land: "committed" | "answered" | undefined;
  /** What the event's feed says happened (`feedOf`). */
  readonly feed: ReadonlyArray<FeedLine>;
}

/** A row, and what the dispatcher's log lines say about it. */
export interface RunStep {
  readonly row: Row;
  /** A climb: the rung charged for the work, and the author the ladder offers after it. */
  readonly climb: { readonly failed: string; readonly next: Choice } | undefined;
  /** A stop that retries: the rung it ran on and its attempts there, this one included. */
  readonly attempt: { readonly rung: string; readonly count: number } | undefined;
  /** A reviewer stop: the reviewer that read a voided approval, and the next reviewer, if any. */
  readonly reviewer:
    | {
        readonly ran: string | undefined;
        readonly said: boolean;
        readonly next: Reviewer | undefined;
      }
    | undefined;
}

/** The task fields a step reads. */
export type Stepping = Pick<Item, "id" | "labels" | "runs" | "charges">;

/** The row `event` writes on `task`, and what it means for the logs. */
export const stepOf = (task: Stepping, event: RunEvent, rules: StepRules): RunStep => {
  const stepped = writesOf(task, event, rules);
  const feed = feedOf(event, stepped.row, openAgentOf(rules.pipeline, task));
  return { ...stepped, row: { ...stepped.row, feed } };
};

/** The writes `event` makes on `task`, all but the feed's. */
const writesOf = (task: Stepping, event: RunEvent, rules: StepRules): RunStep => {
  switch (event._tag) {
    case "Submitted":
      return step({ move: "claim", submission: event.run, clearPark: event.park });
    case "AuthorStarted":
      return step({ move: "claim", open: event.run });
    case "RoundStarted":
      return step({
        open: event.run,
        ...(event.takesReviewSlot ? { close: { review: "released" } } : {}),
      });
    case "AuthorReplaced":
      return step({ move: "claim", close: { author: "vanished" }, open: event.run });
    case "ReviewStarted":
      return step({
        close: {
          author: "done",
          review: "released",
          commit: event.run.commit,
          range: event.range,
        },
        open: event.run,
      });
    case "ExitNamed":
      return named(task, event, rules);
    case "HandedOff":
      if (blockedOf(task, event.role) !== undefined) return held(task, event.role);
      return adding(
        exitCharge(
          task,
          openAgentOf(rules.pipeline, task, event.role)?.run.rung ?? Option.none(),
          rules,
          event.role,
        ),
        {
          close:
            event.role === "author"
              ? { author: "done", commit: event.tip, range: event.range }
              : { review: "stopped" },
        },
      );
    case "ReviewReturned":
      // A reviewer is no rung, so a review exit charges only the author
      // (`fails: author`); validation refuses `fails: self` on a review block.
      return adding(exitCharge(task, Option.none(), rules), {
        close: { review: "released" },
        ...outsideReturn(task, "Review returned the submitted patch. Read the review findings."),
      });
    case "Requeued":
      return step({ close: { author: "released", review: "released" } });
    case "Unblocked":
      return step({ clearPark: event.park });
    case "Stalled":
      return stalled(task, event, rules);
    case "Stopped":
      return retry(task, event.ending, rules);
    case "Walled":
      return step(
        event.role === "author" ? releasing({ author: "walled" }) : { close: { review: "walled" } },
      );
    case "Checked":
      return checked(task, event, rules);
    case "SentBack":
      return sentBack(task, event, rules);
    case "ProtectedHeld":
      return step({ ...releasing({}), park: event.reason });
    case "ProtectedDecided":
      return step({
        move: event.decision === "approve" ? "claim" : "reopen",
        clearPark: event.expectedPark,
        verdict: event.verdict,
        ...(event.decision === "return"
          ? outsideReturn(
              task,
              "The operator returned the submitted patch from a protected landing. Read the task log.",
            )
          : {}),
      });
    case "Landed":
      return step({
        move: event.onward === undefined ? "complete" : undefined,
        close: { author: "released", review: "released" },
        landing: event.onward,
        land: isResearch(task) ? "answered" : "committed",
      });
    case "Conflicted":
      return step({
        ...releasing({}),
        ...outsideReturn(
          task,
          "The submitted patch conflicts with its target. Read the landing findings.",
        ),
      });
    case "Withdrawn":
      return step({
        ...releasing({}),
        ...outsideReturn(task, "The submitted patch’s pull request closed without a merge."),
      });
    case "Climbed":
      return climb(task, rules);
    case "Broke":
      return adding(climb(task, rules), {
        ...releasing({}),
        ...outsideReturn(
          task,
          "The submitted patch failed verification. Read the landing findings.",
        ),
      });
  }
};

/**
 * `task` after `row`, held in memory: what `Records.write` leaves in the
 * store. A new run's id is one above the task's newest, as the store's
 * autoincrement gives within one task.
 */
export const applyRow = <
  T extends Stepping & { readonly status: TaskStatus; readonly parked: string | undefined },
>(
  task: T,
  row: Row,
): T => {
  // A charge records the task's newest run when it is written: after the
  // check run, before the run the row opens.
  const ended = endedRuns(task, row);
  return {
    ...task,
    runs: landed(submitted(task, opened(task, ended, row.open), row.submission), row.land),
    status: row.move === undefined ? task.status : STATUS_AFTER[row.move],
    charges: [
      ...task.charges,
      ...row.charges.map((rung): Charge => ({
        rung,
        run: Option.fromNullishOr(ended.at(-1)?.id),
        forgiven: false,
      })),
    ],
    parked: row.park ?? (row.clearPark === undefined ? task.parked : undefined),
  };
};

/** What follows a stop with no exit at the block of the task's open run: `retry` unless it says `park`. */
export const stoppedAt = (
  pipeline: Pipeline | undefined,
  task: Pick<Item, "runs">,
  role?: AgentRole,
): "retry" | "park" => openAgentOf(pipeline, task, role)?.block.stopped ?? "retry";

/**
 * The exit the agent of the task's open run named, as the drawing declares it:
 * nothing when no agent named one, or the block or exit is gone.
 */
export const openExitOf = (
  pipeline: Pipeline | undefined,
  task: Pick<Item, "runs">,
  role?: AgentRole,
): Exit | undefined => {
  const open = openAgentOf(pipeline, task, role);
  return open?.block.exits.find((exit) => Option.contains(open.run.ending, exit.id));
};

/**
 * The task's open agent run and its block in the drawing, while that block is
 * still an agent: the newest, or the newest of `role` when it is given (a
 * reviewer's run and the author's correction round are open together).
 */
export const openAgentOf = (
  pipeline: Pipeline | undefined,
  task: Pick<Item, "runs">,
  role?: AgentRole,
): { readonly run: Run; readonly block: AgentNode } | undefined => {
  const run = task.runs.findLast(
    (candidate) =>
      candidate.open &&
      candidate.role !== "check" &&
      (role === undefined || candidate.role === role),
  );
  const block = pipeline?.nodes.find(
    (node) => run !== undefined && Option.contains(run.node, node.id),
  );
  return run !== undefined && block?.kind === "agent" ? { run, block } : undefined;
};

/**
 * The rung whose run has just ended, which is the one a verdict is about.
 *
 * Read from the task rather than recomputed: the author run says which model
 * actually ran, while the ladder would answer with whichever rung is available now —
 * and the two differ exactly when an account went spent mid-run, which is
 * when charging the wrong model would be worst. A task with no author
 * recorded has never been dispatched, so the rung it would get next is the
 * honest answer.
 */
export const ranAt = (task: Pick<Item, "labels" | "runs" | "charges">, ladder: Ladder): string => {
  const size = countOf(task, SIZE);
  const next = authorFor(ladder, failuresOf(task), size);
  // The first rung at the task's start level: the rung it would have started on.
  const start = ladder.find((rung) => rung.level >= startFloorFor(ladder, size));
  // A dispatch only reaches here with rungs to name, so an empty ladder is a caller's bug.
  if (start === undefined) throw new Error("ranAt read an empty ladder");
  return authoredBy(task) ?? (next._tag === "Dispatch" ? next.rung.name : start.name);
};

/** The row of an event that writes nothing. */
export const NO_WRITES: Row = {
  move: undefined,
  close: undefined,
  exit: undefined,
  check: undefined,
  landing: undefined,
  verdict: undefined,
  charges: [],
  park: undefined,
  clearPark: undefined,
  open: undefined,
  land: undefined,
  feed: [],
};

const step = (row: Partial<Row>): RunStep => ({
  row: { ...NO_WRITES, ...row },
  climb: undefined,
  attempt: undefined,
  reviewer: undefined,
});

/** `stepped` with more parts of a row. */
const adding = (stepped: RunStep, row: Partial<Row>): RunStep => ({
  ...stepped,
  row: { ...stepped.row, ...row },
});

/** Names the exit on the open agent run; an exit wired to the queue reopens the task. */
const named = (
  task: Stepping,
  event: Extract<RunEvent, { _tag: "ExitNamed" }>,
  rules: StepRules,
): RunStep => {
  const open = openAgentOf(rules.pipeline, task, event.role);
  const exit = open?.block.exits.find((candidate) => candidate.id === event.exit);
  return step({
    exit: {
      run: open?.run.id,
      ending: event.exit,
      commit: event.commit,
      notes: event.notes,
      range: event.range,
      role: event.role,
    },
    move: exit?.to === QUEUE ? "reopen" : undefined,
    ...(returnsOutside(exit, rules)
      ? outsideReturn(task, "Review returned the submitted patch. Read the review findings.")
      : {}),
  });
};

/**
 * The blocked ending the open run of `role` named, with its block and notes,
 * or nothing when it named none.
 */
export const blockedOf = (task: Pick<Item, "runs">, role: AgentRole): Blocked | undefined => {
  const run = task.runs.findLast((candidate) => candidate.open && candidate.role === role);
  return run === undefined ? undefined : blockedBy(run);
};

/** A run's blocked ending, with the block it named it at and its notes. */
interface Blocked {
  readonly reason: BlockedReason;
  readonly node: string;
  readonly notes: string;
}

const blockedBy = (run: Run): Blocked | undefined => {
  const ending = Option.getOrUndefined(run.ending);
  const reason = ending === undefined ? undefined : blockedReasonOf(ending);
  return reason === undefined
    ? undefined
    : {
        reason,
        node: Option.getOrElse(run.node, () => run.role),
        notes: Option.getOrElse(run.notes ?? Option.none(), () => ""),
      };
};

/**
 * Closes the run of an agent that named a blocked ending: the task is
 * released and parked with the reason and the agent's notes, and no rung is
 * charged. A released task keeps its branch, and when it moves again it walks
 * from its pipeline's source, as any released task does. The park of
 * `decision` and `prerequisite` clears itself once no open task blocks this
 * one (`unblockedOf`); `stale-brief` and `environment` name no task, so their
 * park waits for the operator.
 */
const held = (task: Stepping, role: AgentRole): RunStep =>
  step({ ...releasing({}), park: blockedPark(blockedOf(task, role)!) });

/** What a blocked run's park says: its reason, its block and the agent's notes. */
const blockedPark = ({ reason, node, notes }: Blocked): string =>
  `blocked (${reason}) at ${node}${notes === "" ? "" : `: ${notes}`}`;

/**
 * The park to clear on a task the tracker lists as ready again: the one its
 * newest blocked run wrote by naming `blocked-decision` or
 * `blocked-prerequisite`, while that park still stands as written. Nothing for
 * any other park, so a park the operator or a later step wrote stays. The
 * blocked run need not be the last: a correction round open beside a
 * reviewer closes `released` in the same write.
 */
export const unblockedOf = (task: Pick<Item, "runs" | "parked" | "status">): string | undefined => {
  if (task.status !== "open") return undefined;
  const run = task.runs.findLast((candidate) => !candidate.open && blockedBy(candidate));
  const blocked = run === undefined ? undefined : blockedBy(run);
  if (blocked?.reason !== "decision" && blocked?.reason !== "prerequisite") return undefined;
  const park = blockedPark(blocked);
  return task.parked === park ? park : undefined;
};

/** Charges what the exit the open agent run named says, `self` being `rung`. */
const exitCharge = (
  task: Stepping,
  rung: Option.Option<string>,
  rules: StepRules,
  role?: AgentRole,
): RunStep => charge(task, openExitOf(rules.pipeline, task, role)?.fails, rung, rules);

/**
 * An agent idle past the stall grace with no exit: parked when its block says
 * `park`, else a reviewer stop or an author retry. An author whose branch
 * still conflicts with its target is parked too, whatever its block says: the
 * merge is the work outstanding, a conflict says nothing about the model, so
 * a retry or a climb would buy the same stop again
 * (`docs/design/review-gate.md`).
 */
const stalled = (
  task: Stepping,
  event: Extract<RunEvent, { _tag: "Stalled" }>,
  rules: StepRules,
): RunStep => {
  const stop = `${event.who} stopped without naming an exit`;
  if (event.conflicts !== undefined) {
    return step({
      ...releasing({ author: "stopped", review: "stopped" }),
      park: `${stop} while its branch conflicts with its target in ${event.conflicts.join(", ")}`,
    });
  }
  if (stoppedAt(rules.pipeline, task, event.role) === "park") {
    return step({
      ...releasing({ author: "stopped", review: "stopped" }),
      park: `${stop}, and its block parks such a task`,
    });
  }
  return event.role === "review" ? reviewerStop(task, rules) : retry(task, "stopped", rules);
};

/**
 * A check run, written closed. A failure charges what the block's `failed`
 * exit says, and a `failed` wire to the queue releases the task; a wire
 * elsewhere moves it with no write at all.
 */
const checked = (
  task: Stepping,
  event: Extract<RunEvent, { _tag: "Checked" }>,
  rules: StepRules,
): RunStep => {
  if (event.check.ending === "passed") return step({ check: event.check });
  const failed = event.block.exits.find((candidate) => candidate.id === "failed");
  return adding(charge(task, failed?.fails, Option.none(), rules), {
    check: event.check,
    ...(failed?.to === QUEUE ? releasing({}) : {}),
    ...(returnsOutside(failed, rules)
      ? outsideReturn(
          task,
          `Check ${event.check.node} returned the submitted patch. Read its output.`,
        )
      : {}),
  });
};

/**
 * An operator's verdict, which has the effect of the exit it names: that exit's
 * `fails` is charged and its wire to the queue reopens the task, as for an agent
 * that named it. The verdict is written as a run of its own, because the
 * reviewer's run is closed and a closed run keeps its exit.
 */
const sentBack = (
  task: Stepping,
  event: Extract<RunEvent, { _tag: "SentBack" }>,
  rules: StepRules,
): RunStep => {
  const { node, ending } = event.verdict;
  const exit = rules.pipeline && exitAt(rules.pipeline, node, ending);
  return adding(charge(task, exit?.fails, Option.none(), rules), {
    verdict: event.verdict,
    move: exit?.to === QUEUE ? "reopen" : undefined,
    ...(returnsOutside(exit, rules)
      ? outsideReturn(task, "The operator returned the submitted patch. Read the findings.")
      : {}),
  });
};

/** The status each tracker move leaves. */
const STATUS_AFTER: Record<TrackerMove, TaskStatus> = {
  claim: "in_progress",
  reopen: "open",
  complete: "done",
};

/** The task's runs after the row closes runs, names an exit and records a check. */
const endedRuns = (task: Stepping, row: Row): ReadonlyArray<Run> => {
  const closedRuns =
    row.close === undefined ? task.runs : task.runs.map((run) => closed(run, row.close!));
  const named = row.exit === undefined ? closedRuns : namedExit(closedRuns, row.exit);
  const { verdict } = row;
  const judged =
    verdict === undefined
      ? named
      : [
          ...named,
          {
            id: nextId(named),
            task: task.id,
            role: "review" as const,
            work: "review" as const,
            session: Option.none(),
            rung: Option.none(),
            node: Option.some(verdict.node),
            commit: Option.some(verdict.commit),
            base: Option.none(),
            ending: Option.some(verdict.ending),
            notes: Option.some(verdict.notes),
            rounds: Option.none(),
            open: false,
            landed: false,
            startedAt: Option.none(),
            wall: Option.none(),
            turnEndedAt: Option.none(),
          },
        ];
  const checked =
    row.check === undefined
      ? judged
      : [
          ...judged,
          {
            id: nextId(judged),
            task: task.id,
            role: "check" as const,
            work: "check" as const,
            session: Option.none(),
            rung: Option.none(),
            node: Option.some(row.check.node),
            commit: Option.some(row.check.commit),
            base: Option.none(),
            ending: Option.some(row.check.ending),
            rounds: Option.none(),
            open: false,
            landed: false,
            startedAt: Option.none(),
            wall: Option.none(),
            turnEndedAt: Option.none(),
          },
        ];
  if (row.landing === undefined) return checked;
  return [
    ...checked,
    {
      id: nextId(checked),
      task: task.id,
      role: "land",
      work: "land",
      session: Option.none(),
      rung: Option.none(),
      node: Option.some(row.landing.node),
      commit: Option.some(row.landing.commit),
      base: Option.some(row.landing.base),
      ending: Option.some(row.landing.ending),
      rounds: Option.none(),
      open: false,
      landed: false,
      startedAt: Option.none(),
      wall: Option.none(),
      turnEndedAt: Option.none(),
    },
  ];
};

/**
 * Writes the exit and its commit on the newest open agent run. `exit.run` is
 * the store's id for that run and is not read here: a folded task numbers its
 * own runs, so only the store can check the id.
 */
const namedExit = (runs: ReadonlyArray<Run>, exit: NonNullable<Row["exit"]>) => {
  const open = runs.findLast(
    (run) =>
      run.open && run.role !== "check" && (exit.role === undefined || run.role === exit.role),
  );
  return runs.map((run) => {
    if (run !== open) return run;
    // The store replaces the notes, and reads a run without notes with none.
    const { notes: _replaced, ...rest } = run;
    return {
      ...rest,
      ending: Option.some(exit.ending),
      commit: Option.orElse(Option.fromNullishOr(exit.commit), () => run.commit),
      ...(Option.isSome(exit.notes) ? { notes: exit.notes } : {}),
    };
  });
};

/** `runs` with the run `open` describes, open. */
const opened = (task: Stepping, runs: ReadonlyArray<Run>, open: NewRunInput | undefined) =>
  open === undefined
    ? runs
    : [
        ...runs,
        {
          id: nextId(runs),
          task: task.id,
          role: open.work === "review" ? ("review" as const) : ("author" as const),
          work: open.work,
          session: Option.fromNullishOr(open.session),
          rung: Option.fromNullishOr(open.rung),
          node: Option.some(open.node),
          commit: Option.fromNullishOr(open.commit),
          base: Option.fromNullishOr(open.base),
          ending: Option.none(),
          rounds: Option.fromNullishOr(open.rounds),
          open: true,
          landed: false,
          startedAt: Option.none(),
          wall: Option.none(),
          turnEndedAt: Option.none(),
        },
      ];

const submitted = (
  task: Stepping,
  runs: ReadonlyArray<Run>,
  run: SubmissionRun | undefined,
): ReadonlyArray<Run> =>
  run === undefined
    ? runs
    : [
        ...runs,
        {
          id: nextId(runs),
          task: task.id,
          role: "author",
          work: "build",
          submission: run.mode,
          node: Option.some(run.node),
          ending: Option.some(run.ending),
          commit: Option.some(run.commit),
          rung: Option.none(),
          base: Option.none(),
          session: Option.none(),
          rounds: Option.none(),
          open: false,
          landed: false,
          startedAt: Option.none(),
          wall: Option.none(),
          turnEndedAt: Option.none(),
        },
      ];

/** Marks the newest author run landed, when it has closed. */
const landed = (runs: ReadonlyArray<Run>, land: Row["land"]) => {
  if (land === undefined) return runs;
  const author = runs.findLast((run) => run.role === "author" && !isRound(run));
  return runs.map((run) => (run === author && !run.open ? { ...run, landed: true } : run));
};

/** A new run's id: one above the task's newest, as the store's autoincrement gives within one task. */
const nextId = (runs: ReadonlyArray<Run>) => (runs.at(-1)?.id ?? 0) + 1;

/** Closes the open runs, `released` unless `endings` names another, and requeues the task. */
const releasing = (endings: {
  readonly author?: Ending;
  readonly review?: Ending;
}): Partial<Row> => ({
  move: "reopen",
  close: { author: endings.author ?? "released", review: endings.review ?? "released" },
});

/** A return hands an outside patch to its operator instead of charging a model. */
const outsideReturn = (task: Stepping, reason: string): Partial<Row> =>
  submissionOf(task) === undefined ? {} : { move: "reopen", park: reason };

const returnsOutside = (exit: Exit | undefined, rules: StepRules): boolean =>
  exit !== undefined && returnsToAuthor(rules.pipeline, exit);

/**
 * Charges the rung a named exit's `fails` names: `author` the task's last
 * author run's rung, as a climb does; `self` the rung of the block that named
 * it, `rung`. An exit with no `fails`, or a `self` with no rung (a check),
 * charges nothing.
 */
const charge = (
  task: Stepping,
  fails: Exit["fails"],
  rung: Option.Option<string>,
  rules: StepRules,
): RunStep =>
  fails === "author"
    ? climb(task, rules)
    : fails === "self" && Option.isSome(rung)
      ? step({ charges: [rung.value] })
      : step({});

/** Charges the rung that just ran with failing the task, and reads the author the ladder offers next. */
const climb = (task: Stepping, rules: StepRules): RunStep => {
  if (submissionOf(task) !== undefined) return step({});
  const failed = ranAt(task, rules.ladder);
  return {
    ...step({ charges: [failed] }),
    climb: {
      failed,
      next: authorFor(rules.ladder, [...failuresOf(task), failed], countOf(task, SIZE)),
    },
  };
};

/**
 * An author that stopped without finishing, which has said nothing about its
 * rung: the task returns to the queue at the same level, where the next turn
 * may fall to a peer, until the stop that spends the level's
 * `attemptsPerLevel`, which charges the rung that ran and climbs. The release
 * closes the run with `ending`, which is what counts it (`attemptsOf`), and
 * the climb's charge ends the count.
 */
const retry = (task: Stepping, ending: Ending, rules: StepRules): RunStep => {
  const rung = ranAt(task, rules.ladder);
  const count = attemptsOf(task, levelPeers(rules.ladder, rung)) + 1;
  const spent = levelSpent(count, rules.attemptsPerLevel);
  const climbed = spent ? climb(task, rules) : step({});
  return { ...adding(climbed, releasing({ author: ending })), attempt: { rung, count } };
};

/**
 * A reviewer that stopped without a verdict, which is the reviewer's failure,
 * not the author's: the task stays in review for the next reviewer of its
 * block (`reviewerFor`), passing over every reviewer that stopped this lap.
 * With none left, the task is released and parked. A reviewer that named an
 * exit has not failed, even when a later commit voided it: the same reviewer
 * may read the new tip.
 */
const reviewerStop = (task: Stepping, rules: StepRules): RunStep => {
  const ran = reviewedBy(task);
  const said = lapOf(task).some(
    (run) => run.role === "review" && run.open && Option.isSome(run.ending),
  );
  const failed = [...reviewFailedBy(task), ...(ran === undefined || said ? [] : [ran])];
  const rule = openAgentOf(rules.pipeline, task, "review")?.block.model ?? "reviewers";
  const author = rules.ladder.find((rung) => rung.name === authoredBy(task));
  const choice = reviewerFor(drawnBy(rules.reviewers, rule), author, new Set(), failed);
  const next = choice._tag === "Dispatch" ? choice.reviewer : undefined;
  const row: Partial<Row> =
    next === undefined
      ? {
          ...releasing({ review: "stopped" }),
          park: `reviewer ${ran ?? "the reviewer"} stopped without a verdict, and no reviewer is left`,
        }
      : { close: { review: "stopped" } };
  return { ...step(row), reviewer: { ran, said, next } };
};

/** A run after `close`: closed with its role's ending, keeping an exit its agent named. */
const closed = (run: Run, close: NonNullable<Row["close"]>): Run => {
  const ending =
    run.role === "review" ? close.review : run.role === "author" ? close.author : undefined;
  if (!run.open || ending === undefined) return run;
  const named = Option.isSome(run.ending);
  return {
    ...run,
    open: false,
    ending: Option.orElse(run.ending, () => Option.some(ending)),
    commit:
      !named && run.role === "author"
        ? Option.orElse(Option.fromNullishOr(close.commit), () => run.commit)
        : run.commit,
  };
};

/**
 * What the feed says `event` did to the task (`docs/design/events.md`): the
 * line names neither the task nor the kind, which the event carries.
 * `dispatched` is an agent starting; `decided` an exit named by an agent, a
 * check or the operator; `returned` the task sent back for more work; `landed`
 * its work in the target; `wall` an agent stopped on its account's usage wall;
 * `parked` the task handed to the operator, which replaces `returned` when one
 * row does both. An agent's exit that sends the task back returns it in the
 * step after it (`ReviewReturned`, `Requeued`); a check's and the operator's
 * have no such step, so their own row returns it.
 */
const feedOf = (
  event: RunEvent,
  row: Row,
  open: { readonly run: Run; readonly block: AgentNode } | undefined,
): ReadonlyArray<FeedLine> => {
  const who = open === undefined ? "the agent" : Option.getOrElse(open.run.rung, () => "the agent");
  const at = open === undefined ? "" : ` at ${open.block.id}`;
  const line = (kind: FeedLine["kind"], text: string): FeedLine => ({ kind, text: oneLine(text) });
  const back = (why: string): ReadonlyArray<FeedLine> =>
    row.park !== undefined ? [line("parked", row.park)] : [line("returned", why)];
  switch (event._tag) {
    case "Submitted":
      return [line("decided", `outside patch submitted at ${event.run.commit.slice(0, 8)}`)];
    case "AuthorStarted":
    case "AuthorReplaced":
    case "RoundStarted":
    case "ReviewStarted":
      return [line("dispatched", `to ${event.run.rung ?? event.run.model} at ${event.run.node}`)];
    case "ExitNamed": {
      const exit = open?.block.exits.find((candidate) => candidate.id === event.exit);
      return [line("decided", `${who}${at} named ${exit?.name ?? event.exit}`)];
    }
    case "Checked":
      return [
        line("decided", `check ${event.check.node} ${event.check.ending}`),
        ...(event.check.ending === "failed" ? back(`check ${event.check.node} failed`) : []),
      ];
    case "ProtectedHeld":
      return [line("parked", "protected changes need the operator's approval")];
    case "ProtectedDecided":
      return [
        line("decided", `the operator chose ${event.decision} for the protected changes`),
        ...(row.park === undefined ? [] : [line("parked", row.park)]),
      ];
    case "SentBack":
      return [
        line("decided", `the operator named ${event.verdict.ending} at ${event.verdict.node}`),
        ...back("the operator sent it back"),
      ];
    case "Walled":
      return [line("wall", `${who}${at} stopped on a usage wall`)];
    case "Landed":
      return [
        line(
          "landed",
          event.onward === undefined
            ? "its work is in its target"
            : `its work is in its target at ${event.onward.commit.slice(0, 8)}, and its route goes on past ${event.onward.node}`,
        ),
      ];
    case "ReviewReturned":
      return back(`${who} sent it back`);
    case "Requeued":
      return back(`${who}${at} handed it back`);
    case "Stopped":
      return back(`${who}${at} ${event.ending}`);
    case "Stalled":
      return row.park !== undefined || row.move === "reopen"
        ? back(`${event.who} stopped without naming an exit`)
        : [];
    case "Conflicted":
      return back("the branch would not merge");
    case "Withdrawn":
      return back("its pull request closed without a merge");
    case "Broke":
      return back("the merge broke verification");
    case "HandedOff":
      return row.park !== undefined ? [line("parked", row.park)] : [];
    case "Unblocked":
      return [line("returned", "the task it waited on closed")];
    case "Climbed":
      return [];
  }
};
