/**
 * The wire shapes of the published reading: what `state.json` holds and what
 * the UI contract sends. Schemas only, with no I/O, so the page can import them.
 */
import { Schema as S } from "effect";
import { BOARD_COLUMNS } from "./board-columns.ts";
import { MODES, Policy, TRACKERS } from "./policy.ts";
import { WireRef } from "./pipeline.ts";
import { Power } from "./power-view.ts";
import { VIEWS } from "./view-names.ts";

/**
 * Bumped whenever a field a reader relies on changes meaning or goes away.
 * The herdr-app Foreman pane (`packages/foreman-herdr/foreman/main.js`) checks it.
 */
export const PUBLISHED_VERSION = 12;

/**
 * The views the file carries: foreman's own. The queue is read on demand, not
 * stored here: it is the task store's ready list as foreman ranks it, read
 * with `foreman queue` or `queueOf`, so a reader shows it for the project it
 * is looking at.
 */
export const PUBLISHED_VIEWS = VIEWS.filter((view) => view !== "queue");

/**
 * A task's pull request as a reader sees it (`pullRequestView`): `waiting`
 * names what holds the merge, `checks` sums up its required checks.
 */
export const PublishedPullRequest = S.Struct({
  number: S.Int,
  url: S.String,
  state: S.Literals(["open", "merged", "closed"]),
  checks: S.NullOr(S.Literals(["pending", "passing", "failing"])),
  waiting: S.NullOr(S.Literals(["checks", "github"])),
});
export type PublishedPullRequest = typeof PublishedPullRequest.Type;

/** Where a task lives on the web: its page in its tracker, and its pull request. */
const Links = {
  url: S.NullOr(S.String),
  pr: S.NullOr(PublishedPullRequest),
};

export const PublishedRow = S.Struct({
  view: S.Literals(VIEWS),
  key: S.String,
  label: S.String,
  detail: S.NullOr(S.String),
  project: S.NullOr(S.String),
  /** The epic the row's task sits under, so a reader can group a queue by it. */
  parent: S.NullOr(S.String),
  /** Whether the row is an epic, which takes no launch: an epic has no branch and no worker. */
  epic: S.Boolean,
  /** The one-shot subcommands this row takes: `foreman <action> <key>`. */
  actions: S.Array(S.String),
  /** One-based place in the work queue for a task or epic entry; null for any other row. */
  queued: S.NullOr(S.Number),
  protectedHold: S.optional(S.String),
  ...Links,
});
export type PublishedRow = typeof PublishedRow.Type;

/**
 * The stages a view groups a pipeline's blocks into, in display order. A
 * block's kind and role name its stage (`stageOf`), and the queue is the
 * stage of a source. The order says nothing about a route: a drawing may put
 * a check before a review or after a land, so which stage hands work to which
 * comes from the placement (`handedBy`).
 */
export const BLOCK_STAGES = ["author", "review", "proof", "landing"] as const;
export const BlockStage = S.Literals(BLOCK_STAGES);
export type BlockStage = typeof BlockStage.Type;
export const STAGES = ["queue", ...BLOCK_STAGES] as const;
export const Stage = S.Literals(STAGES);
export type Stage = typeof Stage.Type;

/**
 * What the dispatcher's plan does with a task it was offered (`stepsOf`):
 * `moves` this tick, waits with `no-power` on the named accounts until
 * `freeAt` (ISO, null when no known reset frees it), or is `held` by the
 * rule `why` names.
 */
export const PublishedStep = S.Union([
  S.TaggedStruct("moves", {}),
  S.TaggedStruct("no-power", { accounts: S.Array(S.String), freeAt: S.NullOr(S.String) }),
  S.TaggedStruct("held", { why: S.String }),
]);
export type PublishedStep = typeof PublishedStep.Type;

/**
 * Where one task stands at a block of its project's pipeline. `state` is the
 * run's state at a work block, or `parked` at a park block; `gates` are the
 * gates that hold it before that block, in route order.
 */
export const PublishedPlacement = S.Struct({
  key: S.String,
  label: S.String,
  project: S.String,
  /** The epic the task sits under; `epics` describes it while it is being driven. */
  parent: S.NullOr(S.String),
  node: S.String,
  /** The block a board draws the task on (`stands` on a placement); `node` is the block it waits for or runs at. */
  stands: S.String,
  /** The wire it arrived at `stands` by (a `WireView`'s `from` and `port`), or null when none leads there. */
  via: S.NullOr(WireRef),
  /** `gone`: its last exit is one the drawing lacks (`ExitGone`), so it waits for the operator. */
  state: S.Literals(["waiting", "running", "ended", "parked", "gone", "idle"]),
  gates: S.Array(S.Struct({ id: S.String, step: S.String })),
  /** The board column the task shows in (`columnOf`). */
  column: S.Literals(BOARD_COLUMNS),
  /** The stage of `node`; null for a task parked, idle or whose exit is gone. */
  stage: S.NullOr(BlockStage),
  /**
   * The stage that handed the task on to `node` and waits for it to be taken:
   * the queue for a task its source took. Null when it was sent back, runs, or
   * stands at no work block.
   */
  handedBy: S.NullOr(Stage),
  /** What the plan does with the task this reading; null when it was not offered one. */
  step: S.NullOr(PublishedStep),
  ...Links,
  /**
   * The hc terminal of the task's live agent: the role its block runs, else
   * the author's, else any. Null while no agent of the task has a terminal.
   */
  terminal: S.NullOr(S.String),
  /**
   * ISO instant its open run started, or null when none is open or the run
   * kept no start. The floor's elapsed time and time left count from it.
   */
  startedAt: S.NullOr(S.String),
  /**
   * The task's runs, oldest first: the block each ran at, its role, its rung,
   * whether it is still open, and how it ended. A closed run that foreman did
   * not settle has no ending; a run stored without a block has no block.
   */
  runs: S.Array(
    S.Struct({
      node: S.NullOr(S.String),
      role: S.Literals(["author", "review", "check", "land"]),
      rung: S.NullOr(S.String),
      open: S.Boolean,
      ending: S.NullOr(S.String),
    }),
  ),
});
export type PublishedPlacement = typeof PublishedPlacement.Type;

/**
 * What the dispatcher is doing: the policy's mode while it runs (`modeOf`), or
 * `failed` while its host waits to start it again, with why it stopped.
 */
export const DispatcherStatus = S.Union([
  S.Struct({ state: S.Literals(MODES) }),
  S.Struct({ state: S.Literal("failed"), detail: S.String }),
]);
export type DispatcherStatus = typeof DispatcherStatus.Type;

export const Published = S.Struct({
  version: S.Literal(PUBLISHED_VERSION),
  /**
   * The dispatcher that made this reading, or null for a one-shot
   * `foreman status`, which runs none and so cannot say what one is doing.
   */
  dispatcher: S.NullOr(DispatcherStatus),
  /** The policy the reading decided from; `foreman policy` changes it. */
  policy: Policy,
  /** Why the policy file could not be read, which pauses the fleet. */
  policyError: S.NullOr(S.String),
  /** ISO instant of the reading, or null before the first one completes. */
  observedAt: S.NullOr(S.String),
  /**
   * Bytes of free RAM (`MemAvailable`), or null when `/proc` could not be
   * read. The status line shows it beside the reading's age.
   */
  availableMemory: S.NullOr(S.Finite),
  /**
   * What each live terminal, task and project holds of the machine's RAM, the
   * processes left running outside any terminal, memory pressure and recent
   * kernel kills. Null when `/proc` could not be read or the multiplexer did
   * not answer. A hint for the operator, never a dispatch gate.
   */
  power: S.NullOr(Power),
  /**
   * The registered projects and their checkouts, for a reader that offers a
   * choice of project. `tracker` keeps the project's tasks, `repo` is the
   * GitHub repo they live in, and `unreachable` says why the tracker did not
   * answer this reading, which holds the project.
   */
  projects: S.Array(
    S.Struct({
      name: S.String,
      directory: S.String,
      tracker: S.Literals(TRACKERS),
      repo: S.NullOr(S.String),
      unreachable: S.NullOr(S.String),
    }),
  ),
  /**
   * Each account the ladder and the reviewers draw on, derived from the
   * harnesses' logins, with the rungs and the reviewers it pays for. The quota
   * rows describe the same accounts by `account`.
   */
  accounts: S.Array(
    S.Struct({
      /** The account's name, such as `anthropic subscription`, or the login that could not be read. */
      account: S.String,
      /** The vendor, or the provider id opencode names; null when the login could not be read. */
      vendor: S.NullOr(S.String),
      /** The kind of login (`subscription`, `key`, `go`, ...); null when the login could not be read. */
      login: S.NullOr(S.String),
      plan: S.NullOr(S.String),
      /** Why the account's usage could not be read; its windows are then empty. */
      unreadable: S.NullOr(S.String),
      /** Each usage window of the account: how much is spent, and when it resets (ISO). */
      windows: S.Array(
        S.Struct({ window: S.String, usedPercent: S.Finite, resetsAt: S.NullOr(S.String) }),
      ),
      /**
       * Set while the account's spend is ahead of its clock: no new author work
       * starts on it until `until` (ISO), and `windows` are the numbers that say so.
       */
      onBreak: S.NullOr(
        S.Struct({
          until: S.String,
          windows: S.Array(
            S.Struct({
              window: S.String,
              usedPercent: S.Finite,
              elapsedPercent: S.Finite,
              until: S.String,
            }),
          ),
        }),
      ),
      /**
       * The usage walls holding seats of an account with no readable quota: the
       * scope and end in `label`, and the wall's own text.
       */
      holds: S.Array(
        S.Struct({
          label: S.String,
          until: S.String,
          wall: S.String,
          rungs: S.Array(S.String),
          reviewers: S.Array(S.String),
        }),
      ),
      rungs: S.Array(S.String),
      reviewers: S.Array(S.String),
    }),
  ),
  rows: S.Array(PublishedRow),
  /**
   * Each live agent of the fleet, one per slot it holds (`freeSlots`): the
   * task and the role its pane runs.
   */
  agents: S.Array(S.Struct({ task: S.String, role: S.Literals(["author", "review"]) })),
  /**
   * Each task that stands at a block, in the order the dispatcher placed
   * them: the queue first, in dispatch order. A task outside any pipeline is
   * left out.
   */
  placements: S.Array(PublishedPlacement),
  /** The projects whose pipeline cannot run, and why. Such a project places no task. */
  stopped: S.Array(S.Struct({ project: S.String, problems: S.Array(S.String) })),
  /** The board's Landed column: tasks that landed in the last `LANDED_HOURS`, newest first. */
  landed: S.Array(
    S.Struct({
      key: S.String,
      label: S.String,
      project: S.String,
      parent: S.NullOr(S.String),
      landedAt: S.String,
    }),
  ),
  /**
   * The epics being driven that a queued or claimed task sits under, and how
   * many of their direct children are done, for a reader that groups tasks
   * by epic.
   */
  epics: S.Array(
    S.Struct({ key: S.String, label: S.String, project: S.String, done: S.Int, total: S.Int }),
  ),
});
export type Published = typeof Published.Type;
