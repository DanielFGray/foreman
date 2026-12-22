import { DateTime, Match } from "effect";
import { clockLabel } from "../format.ts";
import type { BlockSeat } from "../agent-rung.ts";
import type { Seat } from "../ladder.ts";
import type { Spends } from "../account.ts";
import type { AgentRole, Worker } from "../fleet.ts";
import type { SendBack } from "../lap.ts";
import type { Project } from "../projects.ts";
import { DEFAULT_POLICY, type Policy } from "../policy.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import type { Step } from "./steps.ts";
import type { PullRequestReading } from "../pull-request-landing.ts";
import type { EpicProgress, Item } from "../records.ts";
import type { ProjectHoldReason, Stale } from "../repository.ts";
import type { AgentNode, CommandNode, DoneNode, LandNode, Placement } from "../pipeline.ts";
import type { Break, Usage } from "../quota.ts";
import type { WallHold } from "../wall-hold.ts";
import type { Power } from "../power-view.ts";
import type { Idleness } from "./idle.ts";

/** Everything the dashboard draws, and everything the loop decided from. */
export interface FleetState {
  /**
   * The projects this reading covers (`src/projects.ts`), with those whose
   * tracker did not answer, which are also held `unreachable`.
   */
  readonly projects: ReadonlyArray<Project>;
  /** Ready work in dispatch order. */
  readonly queue: ReadonlyArray<Item>;

  /**
   * Tasks parked at the operator's rung, above the last model in the ladder.
   *
   * They arrive by climbing off the top — nothing configured could finish them
   * — or by being pinned there by hand, which is what work that was never
   * specified needs: dispatching it once to discover that wastes a run. Either
   * way the answer is a person writing the decision into the task and then
   * removing the label.
   */
  readonly yours: ReadonlyArray<Item>;

  readonly working: ReadonlyArray<Active>;
  readonly review: ReadonlyArray<Active>;
  readonly landed: ReadonlyArray<Item>;
  readonly decisions: ReadonlyArray<Active>;
  readonly committed: ReadonlySet<string>;
  readonly resumable: ReadonlySet<string>;
  /** Why a task at a landing did not land on its last attempt, by task id. */
  readonly landingHolds: ReadonlyMap<string, string>;

  /**
   * The end of what each project's landing target prints when it fails its
   * verification on its own, by project.
   *
   * A merge onto a red target does not land, and the branch is not blamed;
   * the target's redness is the project's own problem, so it is named here
   * for the operator. A verification that shows the target green takes the
   * entry out again.
   */
  readonly targetRed: ReadonlyMap<string, string>;

  /** Each project whose last push to its forge failed, by project, with the reason. */
  readonly forgeStalled: ReadonlyMap<string, string>;

  /**
   * Branches holding commits the project never took, that no reviewer is
   * going to read on its own.
   */
  readonly unreviewed: ReadonlyArray<Unreviewed>;

  /**
   * Branches whose task is under review but that the trunk has moved past, so
   * a review of them could never be applied.
   *
   * The review pass holds these tasks out — the branch is why — and settle
   * returns each to its author in the same tick, so a row lasts one tick.
   */
  readonly stale: ReadonlyArray<StaleRow>;

  /**
   * Workspaces in a project foreman manages whose tasks are absent from the store.
   *
   * A task can be deleted while its workspace is open, and after that nothing
   * in the pipeline mentions the workspace: no column shows it, no slot counts
   * it, and no tick will ever dispatch into it — so left alone it stays open
   * forever holding a worktree. Asked about rather than swept, because the
   * worktree may still hold uncommitted work and no task remains to record
   * what it was.
   */
  readonly orphans: ReadonlyArray<Worker>;

  /**
   * Projects whose checkout is not free to work against, and why.
   *
   * The operator is working there, or the checkout has no branch a landing
   * could move. Their tasks stay in the queue until the checkout is free
   * again. Naming them and the reason is the point: a queue that stops moving
   * for a cause nobody can see reads as a broken dispatcher.
   */
  readonly held: ReadonlyArray<Held>;

  /**
   * What each account behind the ladder has left of its allowance.
   *
   * Read from the providers themselves every tick, like everything else, and
   * held nowhere: an allowance is the world's fact, not foreman's. A provider
   * foreman could not reach is carried with `unreadable` set rather than
   * reported as spent, so the dashboard can say why it is absent while the
   * gate — and the empty `allowances` — treat it as neither spent nor a wall.
   *
   * On the state rather than derived in the view because it is what the gate
   * decided from: a fleet that stops dispatching must be able to show the same
   * numbers it stopped on.
   */
  readonly providers: ReadonlyArray<Provider>;
  /** What the plan does with each task it was offered, by task id (`stepsOf`). */
  readonly steps: ReadonlyMap<string, Step>;
  /** The operator's policy as this reading found it. */
  readonly policy: Policy;
  /** The fleet's workspaces of known tasks: the roster slots are counted from. */
  readonly workers: ReadonlyArray<Worker>;
  /** Why the policy file could not be read, which is why the fleet is paused. */
  readonly policyError: string | undefined;
  /** Each project's pipeline as this reading found it; a stopped one says why. */
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  /**
   * Where each queued, claimed and reviewing task stands in its project's
   * pipeline: what the plan decided from. A task in a stopped project is
   * `Outside`.
   */
  readonly placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>;
  /** The epics being driven over the queued and claimed tasks, each with its direct children. */
  readonly epics: ReadonlyArray<EpicProgress>;
  /** The GitHub repo of each project whose checkout is on GitHub, whatever its tracker. */
  readonly repos: ReadonlyMap<string, string>;
  /** The web page of each queued and claimed task whose tracker has one. */
  readonly urls: ReadonlyMap<string, string>;
  /** What the pull request of each task at a pull-request land block reads. */
  readonly pullRequests: ReadonlyMap<string, PullRequestReading>;
  /** The tasks whose pull request the plan merges this reading. */
  readonly merging: ReadonlySet<string>;

  /**
   * When this reading of the world was taken.
   *
   * The only thing foreman knows about its own progress. A tick reads the
   * world, publishes it, and only then acts on it — and acting can take
   * minutes, because landing runs the project's verification command. Nothing
   * else records that foreman is mid-verify rather than wedged, so the age of
   * this timestamp is that signal: it counts up while a tick works and resets
   * when the next one reads. Seconds mean a moving fleet, minutes mean a tick
   * inside something long. `undefined` before the first read completes.
   */
  readonly observedAt: DateTime.Utc | undefined;

  /**
   * Why the fleet has sat idle for `idleGraceMinutes`, and since when:
   * no agent holds a slot and the plan starts nothing. `undefined` while work
   * is under way, the fleet is paused, or the idleness is younger than the
   * grace. The start is the dispatcher process's own memory, so a reading
   * taken by a one-shot command has none.
   */
  readonly idle: { readonly why: Idleness; readonly since: Date } | undefined;

  /**
   * Bytes of RAM the kernel still has for new work (`MemAvailable`), or
   * `undefined` when `/proc` could not be read. Shown beside the reading's age;
   * never a dispatch gate — the operator decides whether to open another slot.
   */
  readonly availableMemory: number | undefined;

  /**
   * What every live terminal, task and project holds of the RAM, and what runs
   * outside any terminal; `undefined` when it could not be read.
   */
  readonly power: Power | undefined;
}

/**
 * A branch carrying commits nobody has been sent to read.
 *
 * `title` and `status` are absent when the task itself is gone — the branch
 * the task store has stopped tracking, which is why git is asked rather than records. Such
 * a branch can be shown but not recovered: every workspace, prompt and merge
 * in foreman is addressed by task id, so there is nothing left to dispatch
 * against.
 */
export interface Unreviewed {
  readonly project: string;
  readonly branch: string;
  readonly task: string;
  readonly title: string | undefined;
  readonly status: string | undefined;
  /** When its task last moved, which is the order these are recovered in. */
  readonly activity: Date | undefined;
}

/**
 * A branch the trunk has overtaken, under a task that is still in review.
 *
 * The task rides whole because settle acts on it: the task goes back to its
 * author instead of paying for a review that could never land. The row
 * exists only while the branch conflicts, so it ends with the review.
 * `paths` and `modifyDelete` are the fact `Branch.stale` carries, so the row
 * can say what the author has to merge.
 */
export interface StaleRow {
  readonly project: string;
  readonly branch: string;
  readonly task: Item;
  readonly paths: ReadonlyArray<string>;
  readonly modifyDelete: boolean;
}

/**
 * A project held out of the queue, with the reason it is held.
 *
 * `reason` is what the dashboard gates actions on — only a `dirty` hold has
 * uncommitted work for an onboarding agent to salvage. `detail` is what the
 * operator reads; it comes from the same probe the landing verdict reads, so
 * the two never disagree about why a checkout is busy. An `unreachable` hold is
 * the project's tracker, not its checkout: the tracker did not answer this
 * reading, and the project takes no step until it does.
 */
export interface Held {
  readonly project: string;
  /** `ladder`: the registry's ladder cannot dispatch, so every registered project is held. */
  readonly reason: ProjectHoldReason;
  readonly detail: string;
  /** For a `busy` hold, the task branch the checkout has out; that task is not held. */
  readonly branch?: string;
}

/**
 * One account behind the ladder, as the dashboard reads it.
 *
 * `Usage` is the probe's answer — what the provider says it has left. On top
 * of it the dispatcher adds the two things the probe never says: which rungs
 * draw on this account (read off the same ladder the gate reads), and why the
 * account could not be read at all when it could not. An unreadable account
 * carries empty `allowances`, so the gate's `exhausted` probe reads it as
 * neither spent nor a wall.
 */
export interface Provider extends Usage {
  /** The account read, as the seats derived it from their logins. */
  readonly spends: Spends;
  /** The rungs this account stops when spent (`rungsOn`). */
  readonly rungs: ReadonlyArray<string>;
  /** The reviewers this account stops when spent (`seatsOn`). */
  readonly reviewers: ReadonlyArray<string>;
  readonly unreadable: string | undefined;
  /** Set when the account's spend is ahead of its clock (`breakOf`), judged at the reading: until when, and why. */
  readonly onBreak: Break | undefined;
  /**
   * The usage walls holding seats of this account, which has no readable quota
   * to show them (`wallHoldsOf`). Each stops its own seats until its end.
   */
  readonly holds: ReadonlyArray<WallHold>;
}

/**
 * What starting a task's author by hand did: the rung it started on, or why it
 * started nothing. Every reason is a fact of the reading, so the same command
 * may start the author once the operator or an allowance reset changes it.
 */
export type Authored =
  | { readonly _tag: "Started"; readonly rung: string }
  /** The project has no pipeline drawn, so it takes no task. */
  | { readonly _tag: "Undrawn"; readonly project: string }
  /** The project's pipeline does not run: `problems` says why. */
  | { readonly _tag: "Stopped"; readonly project: string; readonly problems: ReadonlyArray<string> }
  /** The project's pipeline runs, and the task's route has no author block ahead. */
  | { readonly _tag: "NoAuthorBlock"; readonly project: string }
  /** The named rung is not one foreman can dispatch. */
  | { readonly _tag: "UnknownRung"; readonly rung: string; readonly rungs: ReadonlyArray<string> }
  /** No seat of the block can take the task now: `seat` says why. */
  | {
      readonly _tag: "NoSeat";
      readonly seat: Exclude<BlockSeat["_tag"], "Dispatch">;
      readonly model: string;
      /** When the earliest account holding this block's seats comes off its break, if one does. */
      readonly breakEnd?: Date | undefined;
    }
  /** The task's project is not registered, or its checkout is missing. */
  | { readonly _tag: "Unmanaged"; readonly project: string };

/**
 * Why a project offers a task no author block: it has no drawing, its drawing
 * does not run, or the task's route has none left.
 */
export const noAuthorBlock = (found: ProjectPipeline | undefined, project: string): Authored =>
  found?._tag === "Stopped"
    ? { _tag: "Stopped", project, problems: found.problems }
    : found?._tag === "Runs" && !found.drawn
      ? { _tag: "Undrawn", project }
      : { _tag: "NoAuthorBlock", project };

/** Why an author was not started, as one line. */
export const notAuthored = (authored: Exclude<Authored, { readonly _tag: "Started" }>): string =>
  Match.valueTags(authored, {
    Undrawn: ({ project }) =>
      `${project} has no pipeline drawn, so foreman starts none of its tasks: draw one on the floor or with foreman pipeline edit ${project}, or copy one from examples/blueprints`,
    Stopped: ({ project, problems }) => `${project}'s pipeline is stopped: ${problems.join("; ")}`,
    NoAuthorBlock: ({ project }) =>
      `the task's route in ${project}'s pipeline has no author block ahead of it`,
    UnknownRung: ({ rung, rungs }) => `no dispatchable rung ${rung}; rungs: ${rungs.join(", ")}`,
    NoSeat: ({ seat, model, breakEnd }) => noSeat("author", model, seat, breakEnd),
    Unmanaged: ({ project }) => `${project} is not a registered project`,
  });

/**
 * When the earliest account that supplies a seat of `model` comes off its
 * break; for the `ladder` and `reviewers` rules, any account on break. Nothing
 * when no such account is on break.
 */
export const breakEndFor = (
  providers: ReadonlyArray<Provider>,
  model: string,
): Date | undefined => {
  const ends = providers.flatMap((provider) => {
    const stops = (rungs: ReadonlyArray<string>, reviewers: ReadonlyArray<string>) =>
      model === "ladder" ||
      model === "reviewers" ||
      rungs.includes(model) ||
      reviewers.includes(model);
    return [
      ...(provider.onBreak !== undefined && stops(provider.rungs, provider.reviewers)
        ? [provider.onBreak.until.getTime()]
        : []),
      ...provider.holds.flatMap((hold) =>
        stops(hold.rungs, hold.reviewers) ? [hold.until.getTime()] : [],
      ),
    ];
  });
  return ends.length === 0 ? undefined : new Date(Math.min(...ends));
};

/** Why an agent block found no seat for a task. */
export const noSeat = (
  role: AgentRole,
  model: string,
  seat: Exclude<BlockSeat["_tag"], "Dispatch">,
  breakEnd?: Date,
): string =>
  seat === "Waiting"
    ? breakEnd === undefined
      ? `no account with room for ${model}`
      : `the account of ${model} is on break until ${clockLabel(breakEnd)}`
    : `no ${role === "author" ? "rung" : "reviewer"} of ${model} is left that has not failed it`;

/** A task and the workspace running it, if the multiplexer still has one. */
export interface Active {
  readonly reviewHold?: string;
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly kind: string | undefined;
  /**
   * What makes this row a decision when the task's status cannot say: a
   * dispatch that failed twice alike, or a last exit the drawing lost. Absent
   * for the other kinds.
   */
  readonly cause?: DecisionCause;
}

/** Why a task is a decision, with the detail the operator reads on its row. */
export type DecisionCause =
  | { readonly _tag: "DispatchFailed"; readonly detail: string }
  | { readonly _tag: "ExitGone"; readonly detail: string }
  | { readonly _tag: "LandingReturned"; readonly detail: string }
  | { readonly _tag: "Answered"; readonly detail: string };

export interface InterventionTarget {
  readonly task: Item | Item;
  readonly worker: Worker | undefined;
}

export interface Owned {
  readonly task: Item;
  readonly worker: Worker;
  readonly kind: string | undefined;
}

/**
 * Everything derived from one observation, for every consumer of it.
 *
 * An observation is what the sources said; this is what foreman makes of it.
 * Nothing here is read back from anywhere — a field that would need another
 * question asked belongs in the reading, not in what the reading implies.
 */
export interface Interpretation extends FleetState {
  readonly owned: ReadonlyArray<Owned>;

  /**
   * Why this reading's plan leaves the fleet idle, before the grace is
   * counted. Not part of `FleetState`: `idle` is the same fact once it has
   * lasted.
   */
  readonly idleness: Idleness | undefined;

  /**
   * Tasks whose next agent has no seat to run on now, each with the seats
   * that hold it back (`BlockSeat`'s `Waiting`): the quota reading folded
   * onto the tasks fill would otherwise have started.
   */
  readonly outOfQuota: DispatchState["outOfQuota"];

  /**
   * Tasks handed back for review whose branch holds no commits.
   *
   * Not part of `FleetState`: settle returns each of these to the queue on the
   * same tick that finds it, so it is a step's input rather than anything the
   * dashboard could draw.
   */
  readonly unbacked: ReadonlyArray<Active>;

  /**
   * What each task branch that no longer merges into its target conflicts
   * in, by task, whatever step the task stands at.
   *
   * Not part of `FleetState`: `stale` is the view of it a person reads. This
   * is what the exit refusal and an author's stop decide from.
   */
  readonly conflicting: ReadonlyMap<string, Stale>;

  /** The approved branches the plan lands; settle runs them. */
  readonly lands: ReadonlyArray<PlannedLanding>;

  /** The checks the plan runs on branch tips; settle runs them. */
  readonly checks: ReadonlyArray<PlannedCheck>;

  /** The merged branches no live task still points at, for the sweep. */
  readonly prunable: ReadonlyArray<{
    readonly project: string;
    readonly directory: string;
    readonly branch: string;
    readonly task: string;
  }>;
}

/**
 * Selects work for the free slots without performing any dispatch side effects.
 *
 * Each task is placed in its project's pipeline. A task waiting at a work
 * block is a candidate. Continuing work is taken nearest the end of its
 * pipeline first (fewest work blocks left); new starts then follow the order
 * given: the review column (a landing, a review, a returned task), then the
 * work queue in the operator's order, then fallback in the task list's score
 * order. Sorting a new start by pipeline length would make the operator's
 * order and the score only tie breakers.
 *
 * A landing and a command run no agent, so neither takes a slot.
 *
 * An agent block with `slots` runs at most that many of its tasks at once,
 * inside the fleet's own limit. The tasks running there are counted from
 * where `placed` stands them, and each dispatch this pass plans there counts
 * too.
 */

/** The state before the first reading: nothing read, under the default policy. */
export const EMPTY_FLEET: FleetState = {
  projects: [],
  queue: [],
  yours: [],
  working: [],
  review: [],
  landed: [],
  decisions: [],
  committed: new Set(),
  resumable: new Set(),
  landingHolds: new Map(),
  targetRed: new Map(),
  forgeStalled: new Map(),
  unreviewed: [],
  stale: [],
  orphans: [],
  held: [],
  providers: [],
  steps: new Map(),
  policy: DEFAULT_POLICY,
  workers: [],
  policyError: undefined,
  pipelines: new Map(),
  placed: [],
  epics: [],
  repos: new Map(),
  urls: new Map(),
  pullRequests: new Map(),
  merging: new Set(),
  observedAt: undefined,
  idle: undefined,
  availableMemory: undefined,
  power: undefined,
};

export interface DispatchState {
  readonly workers: ReadonlyArray<Worker>;
  /**
   * The offered tasks whose agent block has no seat to run them on now, each
   * with the seats that hold it back (`BlockSeat`'s `Waiting`).
   */
  readonly outOfQuota: ReadonlyMap<string, ReadonlyArray<Seat>>;
  /** Queued ready tasks, expanded in the operator's order. */
  readonly queue: ReadonlyArray<Item>;
  /** Fallback ready tasks offered when no queued task is ready, in score order. */
  readonly fallback?: ReadonlyArray<Item>;
  /** How many of this pass's slots fallback may fill. */
  readonly fallbackLimit?: number;
  /** Fallback starts only when at least one account has spare allowance. */
  readonly fallbackOnHold?: boolean;
  readonly held: ReadonlyArray<Held>;
  readonly review: ReadonlyArray<Pick<Active, "task" | "worker">>;
  readonly policy: Policy;
  /** Each project's pipeline. A task whose project's pipeline is stopped or absent takes no step. */
  readonly pipelines: ReadonlyMap<string, ProjectPipeline>;
  /** Where every queued and owned task stands, from which each block's running tasks are counted. */
  readonly placed: ReadonlyArray<{ readonly task: Item; readonly placement: Placement }>;
  /**
   * The uncommitted paths of each checkout that has any. The start gate reads
   * this fact; the `dirty` hold is only its published view.
   */
  readonly changes: ReadonlyMap<string, ReadonlyArray<string>>;
  /** What the pull request of each task at a pull-request land block reads. */
  readonly pullRequests: ReadonlyMap<string, PullRequestReading>;
}

/** What one tick would start, land and check. */
export interface Plan {
  /** Steps that reached the quota gate with all other start conditions met. */
  readonly quotaHolds: ReadonlyArray<{
    readonly task: Item;
    readonly block: AgentNode | undefined;
    readonly fallback: boolean;
  }>;
  readonly reviewHolds: ReadonlyMap<string, string>;
  /**
   * Why each candidate the plan takes no step for this tick waits, by task
   * id, at the first rule that stopped it. A candidate the plan starts,
   * lands or checks has no entry.
   */
  readonly waits: ReadonlyMap<string, Wait>;
  readonly dispatches: ReadonlyArray<PlannedDispatch>;
  readonly checks: ReadonlyArray<PlannedCheck>;
  readonly lands: ReadonlyArray<PlannedLanding>;
}

/**
 * Why a candidate takes no step: it waits on quota (`Quota`), or another rule
 * holds it (`Held`). `seats` says which quota rule: the seats its block's own
 * choice waits on, or, when absent, only the fleet has no account with room
 * to spare for fallback work.
 */
export type Wait =
  | {
      readonly _tag: "Quota";
      readonly task: Item;
      readonly block: AgentNode | undefined;
      readonly fallback: boolean;
      readonly seats: ReadonlyArray<Seat> | undefined;
    }
  | { readonly _tag: "Held"; readonly why: string };

/**
 * An agent the plan starts, at the agent block the task waits at.
 */
export interface PlannedDispatch {
  readonly role: AgentNode["role"];
  readonly task: Item;
  readonly block: AgentNode;
}

/** An approved task the plan ends at its land or done block. */
export interface PlannedLanding {
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly block: LandNode | DoneNode;
  /** For a pull-request land block: what its PR reads. */
  readonly pullRequest: PullRequestLanding | undefined;
}

/** A pull-request landing's reading. */
export interface PullRequestLanding {
  readonly reading: PullRequestReading;
}

/** A command block the plan runs on the task's branch tip. */
export interface PlannedCheck {
  readonly task: Item;
  readonly block: CommandNode;
}

/** A task the tick hands to the operator, and the reason it gives them. */
export interface Park {
  readonly task: Item;
  readonly worker: Worker | undefined;
  readonly why: string;
}
