import { DateTime, Match } from "effect";
import { clockLabel } from "../format.ts";
import type { BlockSeat } from "../agent-rung.ts";
import type { Spends } from "../account.ts";
import type { AgentRole, Worker } from "../fleet.ts";
import type { SendBack } from "../lap.ts";
import type { Project } from "../projects.ts";
import { DEFAULT_POLICY, type Policy, type ScopeChains, type Step } from "../policy.ts";
import type { ProjectPipeline } from "../pipeline-file.ts";
import type { StarvedBlock } from "../starved.ts";
import type { PullRequestReading } from "../pull-request-landing.ts";
import type { EpicProgress, Item } from "../records.ts";
import type { ProjectHoldReason } from "../repository.ts";
import type { AgentNode, CommandNode, DoneNode, LandNode, Placement } from "../pipeline.ts";
import type { Break, Usage } from "../quota.ts";
import type { Power } from "../power-view.ts";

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
   * What each project's landing target fails on its own, by project.
   *
   * A landing that compares the merged tree against the target's own run and
   * finds no failure the merge added still lands — the branch cannot be
   * blamed for damage that predates it — but the target's redness is its own
   * problem, so it is named here for the operator rather than spent silently
   * as a licence. A landing whose verification passes green takes the entry
   * out again.
   */
  readonly targetRed: ReadonlyMap<string, string>;

  /**
   * Branches holding commits the project never took, that no reviewer is
   * going to read on its own.
   */
  readonly unreviewed: ReadonlyArray<Unreviewed>;

  /**
   * Branches whose task is under review but that the trunk has moved past, so
   * a review of them could never be applied.
   *
   * The review pass holds these tasks out — the branch is why — and the
   * operator decides what to do with the work. So this column is where the
   * fleet says "about to spend a review that cannot land", before it happens.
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
  /** The agent blocks that cannot run now because every seat they may use is on a spent account. */
  readonly starved: ReadonlyArray<StarvedBlock>;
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
  /** Each task's scopes, most specific first: its own id, then each epic out to the root. */
  readonly scopeChains: ScopeChains;
  /** Steps the policy holds for one approval; see `Ask`. */
  readonly asks: ReadonlyArray<Ask>;
  /** The GitHub repo of each project whose checkout is on GitHub, whatever its tracker. */
  readonly repos: ReadonlyMap<string, string>;
  /** The web page of each queued and claimed task whose tracker has one. */
  readonly urls: ReadonlyMap<string, string>;
  /** What the pull request of each task at a pull-request land block reads. */
  readonly pullRequests: ReadonlyMap<string, PullRequestReading>;
  /** The tasks whose pull request the plan merges this reading: every land gate permits it. */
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
 * The task rides whole because the operator acts on it — releasing it is what
 * sends the work back to the queue instead of paying for a review that could
 * never land. `paths` and `modifyDelete` are the fact `Branch.stale` carries,
 * so the row can say what a rebase would have to face.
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
  const ends = providers.flatMap((provider) =>
    provider.onBreak !== undefined &&
    (model === "ladder" ||
      model === "reviewers" ||
      provider.rungs.includes(model) ||
      provider.reviewers.includes(model))
      ? [provider.onBreak.until.getTime()]
      : [],
  );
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
  | { readonly _tag: "LandingReturned"; readonly detail: string };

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
   * Tasks whose next agent would run on an account with nothing left.
   *
   * Not part of `FleetState`: the dashboard shows the accounts themselves,
   * which is what an operator can act on, while this is the same reading
   * folded onto the tasks fill would otherwise have started.
   */
  readonly outOfQuota: ReadonlySet<string>;

  /**
   * Tasks handed back for review whose branch holds no commits.
   *
   * Not part of `FleetState`: settle returns each of these to the queue on the
   * same tick that finds it, so it is a step's input rather than anything the
   * dashboard could draw.
   */
  readonly unbacked: ReadonlyArray<Active>;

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
 * Each task is placed in its project's pipeline. A task waiting at a work block
 * is a candidate when every gate on its route permits it, and candidates are
 * taken nearest the end of the pipeline first (fewest work blocks left), then
 * in the order given: the review column, then the queue. In an author,
 * review, land pipeline that is landings, then reviews, then new work.
 *
 * A task the policy does not allow is passed over and keeps no slot.
 *
 * A task whose gate is set to `ask` is listed in `asks` and takes no slot: a
 * slot is spent when a step runs, not when the operator is asked about it. So
 * review and climb asks are listed whatever the free count, and an ask ahead
 * in the queue never holds back a task the policy allows behind it. Author
 * asks are capped at the policy's `slots`, so an `ask` author step does not
 * list the whole queue. Approving an ask sets the task's own mode for the
 * step to `on`, and the allowed dispatch then waits for a free slot like any
 * other. A landing and a command run no agent, so neither takes a slot.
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
  unreviewed: [],
  stale: [],
  orphans: [],
  held: [],
  providers: [],
  starved: [],
  policy: DEFAULT_POLICY,
  workers: [],
  policyError: undefined,
  pipelines: new Map(),
  placed: [],
  epics: [],
  scopeChains: new Map(),
  asks: [],
  repos: new Map(),
  urls: new Map(),
  pullRequests: new Map(),
  merging: new Set(),
  observedAt: undefined,
  availableMemory: undefined,
  power: undefined,
};

export interface DispatchState {
  readonly workers: ReadonlyArray<Worker>;
  readonly outOfQuota: ReadonlySet<string>;
  readonly queue: ReadonlyArray<Item>;
  readonly held: ReadonlyArray<Held>;
  readonly review: ReadonlyArray<Pick<Active, "task" | "worker">>;
  readonly policy: Policy;
  readonly scopeChains: ScopeChains;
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

/** What one tick would start, land, check, and hold for the operator's approval. */
export interface Plan {
  readonly reviewHolds: ReadonlyMap<string, string>;
  readonly dispatches: ReadonlyArray<PlannedDispatch>;
  readonly checks: ReadonlyArray<PlannedCheck>;
  readonly lands: ReadonlyArray<PlannedLanding>;
  readonly asks: ReadonlyArray<Ask>;
}

/**
 * A step the policy holds for one approval. Derived from each reading and
 * stored nowhere: each reading derives the steps that need approval.
 *
 * `rung` is the rung the decision turns on: the author's for a review, the
 * reviewer's for a landing. An author's rung is chosen at dispatch, so it is
 * absent here.
 *
 * `sendBack` is where an operator can return the task to its author from this
 * gate, absent when the work waiting here came from no review.
 */
export interface Ask {
  readonly task: Pick<Item, "id" | "title" | "project">;
  readonly step: Step;
  readonly rung: string | undefined;
  readonly sendBack: SendBack | undefined;
}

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
  /** For a pull-request land block: what its PR reads, and whether the land step permits the merge. */
  readonly pullRequest: PullRequestLanding | undefined;
}

/** A pull-request landing's reading, and whether its land step permits the merge. */
export interface PullRequestLanding {
  readonly reading: PullRequestReading;
  readonly merge: boolean;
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
