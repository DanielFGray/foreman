import { FAILURE_CAP, FAILURE_CLEARED_LINE, FAILURE_LINE } from "./dispatcher/fleet-state.ts";
import { refusalOf } from "./run-fence.ts";
import { protectedHoldOf } from "./protected-hold.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  Cause,
  Console,
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Stream,
  SubscriptionRef,
  Tracer,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { lastPublished, publishedOf, writePublished } from "./published.ts";
import { factoryOf } from "./factory.ts";
import { HEAVY_FOLDER, holderText, ticketName } from "./heavy.ts";
import { Command } from "effect/cli";
import { statusReading, subcommands, taskOverrule, taskRetry } from "./commands.ts";
import { holdLock, lockPath } from "./serve-lock.ts";
import { SqlClient } from "effect/sql";
import { policyPath, updatePolicy } from "./policy-file.ts";
import { projectRemove } from "./project-command.ts";
import { Dispatcher, type DecisionCause } from "./dispatcher/index.ts";
import {
  performCancel,
  performIntervene,
  performRequeueFresh,
  performRetry,
  rowFor,
} from "./actions.ts";
import { actionsFor, rowsForView, type ColumnRow } from "./view.ts";
import { EMPTY_FLEET, type FleetState } from "./dispatcher/model.ts";
import type { Action } from "./view-names.ts";
import { Fleet, type AgentRole, type CallerRole, type Worker, type WorkerState } from "./fleet.ts";
import { FleetError, PathsError, RepositoryError } from "./errors.ts";
import {
  directoryFor,
  legacyWorktreeFolder,
  Paths,
  resolve,
  scratchIn,
  worktreeIn,
} from "./paths.ts";
import { Settings } from "./config.ts";
import { hcSignals, Signals } from "./signals.ts";
import {
  attemptsOf,
  failuresOf,
  Records,
  walledBy,
  type Endings,
  type Item,
  type Subject,
} from "./records.ts";
import { applyRow, NO_WRITES, openAgentOf, type Row } from "./run-step.ts";
import { Tracker } from "./tracker.ts";
import { TrackerError } from "./errors.ts";
import { store, RED_TARGET_LABEL, type Run } from "tasks";
import { type AgentRun, Prompts } from "./prompt.ts";
import { Machine } from "./machine.ts";
import type { Power } from "./power-view.ts";
import { DEFAULT_PACE, Quota, QuotaError, walledSeats } from "./quota.ts";
import {
  Repository,
  type Branch,
  type CatchUp,
  type Checked,
  type Hold,
  type Landing,
  type Verifying,
} from "./repository.ts";
import type { Ending, NewRunInput, Role, RunRecord } from "tasks";
import { authoredBy, reviewFailedBy } from "./lap.ts";
import {
  authorRun,
  authorDone,
  checkRun,
  landRun,
  charged,
  reviewRun,
  roundRun,
  stoppedRun,
  withRuns,
} from "./task-fixture.ts";
import { authorFor, type Ladder } from "./ladder.ts";
import type { Reviewer } from "./reviewers.ts";
import { pipelineCommand } from "./pipeline-command.ts";
import {
  type AgentNode,
  LANDED_EXIT,
  type Pipeline,
  type PipelineNode,
  place,
} from "./pipeline.ts";
import { factsOf } from "./pipeline-facts.ts";
import { traceOf, type TraceEvent } from "./pipeline-trace.ts";
import { registryOf, ScratchStore, spendsUnder, testLoginsLayer } from "./scratch-store.ts";
import { Registry } from "./registry.ts";
import { spendsName, type Spends } from "./account.ts";
import { breakNotes } from "./host.ts";
import { fakeGh } from "./github-fixture.ts";
import type { GhOptions, GhResult } from "./github.ts";
import { countOf, ONBOARD, scheduleLabel, SIZE, VERIFY_REQUEST_LABEL } from "./records.ts";
import { slotAtOrBefore } from "./cron-time.ts";
import { scheduleCommand } from "./schedule-command.ts";
import { logCommand } from "./store-commands.ts";
import { callerFleet } from "./fleet-fixture.ts";
import type { withHeavySlot } from "./heavy-queue.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { HANG_GUARD, quiet, waitFor } from "./test-wait.ts";
import { DecisionJudge } from "./decision-judge.ts";

const now = new Date();

/** A rung for these tests: dispatchable and metered unless `extra` says otherwise. */
const testRung = (name: string, extra: Partial<Ladder[number]> = {}): Ladder[number] => {
  const harness = extra.harness ?? "test";
  return {
    name,
    harness,
    level: 0,
    model: undefined,
    spends: spendsUnder(harness, extra.model),
    enabled: true,
    author: true,
    unmetered: false,
    ...extra,
  };
};

/** A reviewer for these tests: metered, thinking high, unless `extra` says otherwise. */
const testReviewer = (name: string, extra: Partial<Reviewer> = {}): Reviewer => {
  const harness = extra.harness ?? "test";
  return {
    name,
    harness,
    model: name,
    spends: spendsUnder(harness, extra.model ?? name),
    thinking: "high",
    unmetered: false,
    ...extra,
  };
};

/** Poll/window numbers shared by every dispatcher layer in this file. */
const testSettings = () =>
  ({
    otlpEndpoint: "http://localhost:4318",
    pollInterval: 60,
    debounce: 200,
    minGap: 1000,
    staleAfter: 24,
    stallGrace: 5,
    idleGrace: 10,
    landedWindow: 7,
    wallHold: 24,
    attemptsPerLevel: 2,
    paceOf: () => DEFAULT_PACE,
  }) as const;

/** Settings, and the registry holding these rungs and reviewers as a tick reads them. */
const seatsLayer = (ladder: Ladder, reviewers: ReadonlyArray<Reviewer> = []) =>
  Layer.merge(Layer.succeed(Settings, testSettings()), registryOf(ladder, reviewers));

const item = (
  id: string,
  status: Item["status"],
  labels: ReadonlyArray<string>,
  project = "test",
  runs: ReadonlyArray<Run> = [],
): Item =>
  withRuns(
    {
      id,
      title: id,
      status,
      project,
      type: "task",
      priority: 1,
      labels: [...labels],
      description: "",
      parent: Option.none(),
      lastActivityAt: now,
      closedAt: Option.none(),
      createdAt: now,
      updatedAt: new Date(0),
      definitionOfDone: Option.none(),
      runs: [],
      charges: [],
      parked: undefined,
      tip: undefined,
    },
    runs,
  );

/**
 * The id of the task's newest run; none when it has no runs. A new run takes
 * the next id, so ids order runs the way the store's do, which charges and
 * walls read.
 */
const newestRun = (task: Item): number | undefined =>
  task.runs.length === 0 ? undefined : Math.max(...task.runs.map((run) => run.id));

/** The rung of the task's open review run, if a reviewer is assigned. */
const reviewerOf = (world: World, id: string) =>
  Option.fromNullishOr(
    world.tasks.get(id)?.runs.find((run) => run.open && run.role === "review"),
  ).pipe(
    Option.flatMap((run) => run.rung),
    Option.getOrUndefined,
  );

const worker = (task: string, role: "author" | "review", state: WorkerState): Worker => ({
  task,
  repository: "/build/test",
  directory: `/worktree/${task}`,
  worktree: `/worktree/${task}`,
  state,
  since: undefined,
  owner: "foreman",
  roles: new Map([[role, { state, since: undefined }]]),
});

class World {
  /** What `commitsBetween` answers: the commits a branch holds past its fork point. */
  branchCommits: Array<{ commit: string; patchId: string | undefined }> = [];

  readonly tasks = new Map<string, Item>();
  /** How many of the next `tracker.blocks` calls refuse, as a tracker that will not take the write. */
  blocksRefuses = 0;
  /** The tracker's dependency edges: `item` waits for `dependsOn`. */
  readonly edges: Array<{ readonly item: string; readonly dependsOn: string }> = [];

  /** As the store says: a task waits while a task it depends on is neither done nor canceled. */
  blockedNow(id: string): boolean {
    return this.edges.some(
      (edge) =>
        edge.item === id &&
        !["done", "canceled"].includes(this.tasks.get(edge.dependsOn)?.status ?? "done"),
    );
  }
  readonly hiddenFromList = new Set<string>();
  readonly workers = new Map<string, Worker>();
  readonly branches = new Map<string, Branch>();
  readonly closed: string[] = [];
  readonly stopped: Array<[string, string]> = [];
  readonly spawned: Array<[string, string]> = [];
  /** The most agents the fleet held live at once, counted after each spawn. */
  peakLive = 0;
  /** A tracker log containing this text fails, as a tracker that will not take the write. */
  logRefusing: string | undefined = undefined;
  /** The round count fails, as a store that will not take the write. */
  countRoundFails = false;
  /** The session each spawn resumed or was given, in spawn order. */
  readonly spawnSessions: Array<{ resume: string | undefined; session: string | undefined }> = [];
  /** The run each spawned agent was launched for, in spawn order. */
  readonly spawnRuns: Array<number | undefined> = [];
  /** The harness session id a worker's live author reports (`Fleet.sessionOf`). */
  readonly sessions = new Map<string, string>();
  /** Tasks whose next spawn fails, as when a harness will not start. */
  readonly spawnFails = new Set<string>();
  /** Tasks whose workspace open fails, and how many opens each was tried. */
  readonly openFails = new Set<string>();
  /** Of those, the tasks whose open fails with a different error each try, as one naming a temp path. */
  readonly openFailsVarying = new Set<string>();
  readonly openTries: Array<string> = [];
  /** Work-queue ids whose lookup fails, as one tracker that cannot answer for an entry. */
  readonly lookupFails = new Set<string>();
  /**
   * How many times the next `tracker.add` refuses, as a tracker that will
   * not take the write; a schedule's failure report is filed through it.
   */
  addRefuses = 0;
  /**
   * Tasks whose next completion fails after the records are written, as on a
   * tracker that shares no transaction with them.
   */
  readonly completeFails = new Set<string>();
  /** Projects whose tracker does not answer, as GitHub does when it cannot be reached. */
  readonly unreachable = new Set<string>();
  /** Checkouts that are no longer on disk. */
  readonly absent = new Set<string>();
  /** A repository whose foreman branch refs cannot be read this tick. */
  branchReadError: string | undefined = undefined;
  /** The project's `scripts/verify`; absent, foreman files a task asking for one. */
  verify: string | undefined = "./scripts/verify";
  readonly removed: string[] = [];
  /** Detached worktrees the fake checkout lists, and the ones the sweep removed. */
  readonly detached: string[] = [];
  readonly removedDetached: string[] = [];
  readonly notifications: string[] = [];
  readonly logs: Array<[string, string]> = [];
  /** The ref each proof merged, in order: the approved commit, never a branch name. */
  readonly merged: string[] = [];
  /** Tips a branch took after the tick observed it, as when an author commits during a landing. */
  readonly movedTips = new Map<string, string>();
  /** The worktrees holding uncommitted work, which `holdsWork` reports. */
  readonly dirty = new Set<string>();
  /** Worktrees whose status git cannot read. */
  readonly unreadable = new Set<string>();
  /** The linked worktrees git has registered, by path, with the branch each has out. */
  readonly linkedWorktrees = new Map<string, string | undefined>();
  /** The commit message of every work commit a tick made, in order. */
  readonly commits: string[] = [];
  /** The text each task's author terminal shows, which `screen` reads back. */
  readonly screens = new Map<string, string>();
  /** The name of every write any fake made, in order. */
  readonly writes: string[] = [];
  /** The rows `records.write` received, oldest first. */
  readonly rows: Row[] = [];
  /** Closed runs `closedSince` answers, oldest first. */
  readonly closedRuns: RunRecord[] = [];
  /** Heavy commands `heavyEndedSince` answers, by folder and end time. */
  readonly heavyEnded: Array<{ readonly cwd: string; readonly endedAt: Date }> = [];
  /** How many times a tick read the roster. */
  rosterReads = 0;
  /**
   * Runs once, during the next roster read: what another process does to the
   * world between a command's read of a task and its write.
   */
  duringRosterRead: (() => void) | undefined = undefined;
  /** How many tasks `tracker.add` has filed in this world. */
  private filed = 0;
  clean: "clean" | "held" = "clean";
  /** The task branch the project's checkout has out (branch mode), if any. */
  checkedOut: string | undefined = undefined;
  /** Whether the checkout has uncommitted changes, which a start in the checkout refuses. */
  treeDirty = false;
  /** What git says when it refuses `branch -D`, for a delete that fails whatever the checkout holds. */
  dropRefusal: string | undefined = undefined;
  /** The commit the checkout's HEAD names. */
  headCommit = "h0";
  /** Each push a landing made: the branch and the commit. */
  readonly pushed: Array<[string, string]> = [];
  /** The push URLs of each remote the checkout has, by remote name. */
  readonly remotes = new Map<string, Array<string>>();
  /** Each push to a remote other than `origin`: the remote, the branch and the commit. */
  readonly forgePushes: Array<[string, string, string]> = [];
  /** How many of the next pushes to a remote other than `origin` are refused. */
  forgeRefusals = 0;
  /** Whether reading the branch a landing lands on fails. */
  upstreamFails = false;
  /** The head of each branch on the remote, which a fetch takes. */
  readonly remoteHeads = new Map<string, string>();
  /** The `ancestor..descendant` pairs git would say descend. */
  readonly ancestors = new Set<string>();
  /** Fix commits a later commit in the landed range reverses. */
  readonly reversed = new Set<string>();
  /** Every `gh` call the dispatcher made, with its options at the same index. */
  readonly ghCalls: Array<ReadonlyArray<string>> = [];
  readonly ghOptions: Array<GhOptions> = [];
  /** How `gh` answers. With no GitHub in the world, every call fails. */
  answerGh: (args: ReadonlyArray<string>) => GhResult = () => ({
    exitCode: 1,
    stdout: "",
    stderr: "no GitHub in this world",
  });

  /** A `Github` over this world's `gh`. */
  get github() {
    return fakeGh((args, options) => {
      this.ghCalls.push(args);
      this.ghOptions.push(options);
      return this.answerGh(args);
    }).layer;
  }
  /** Every prompt an agent was started with, in order. */
  readonly prompts: string[] = [];
  /** The directory of every workspace `open` was asked for, in order. */
  readonly opened: string[] = [];
  /** The earlier worktree path every `Fleet.open` was told of. */
  readonly earlier: Array<string | undefined> = [];
  /** The branch every `open` was told its task lands on, in order. */
  readonly ontos: Array<string | undefined> = [];
  /** What a landing answers: one verdict for every commit, or one per approved commit. */
  landing: Landing | ((commit: string) => Landing) = {
    _tag: "Merged",
    commit: "m1",
    base: "t0",
    verified: false,
  };
  /** The target move a reflog shows bringing a commit in, for every commit asked about. */
  arrived: { readonly commit: string; readonly base: string } | undefined = undefined;
  /** What every check block's command answers. */
  checking: Checked = { _tag: "Passed", verified: true };
  /** The commit and command of every check run, in order. */
  readonly checked: Array<[string, string]> = [];
  /** The base each check run judged its commit against, in order. */
  readonly checkBases: string[] = [];
  /** While set, `Repository.mergeBatch` waits for it before answering: a proof that is still running. */
  proofGate: Deferred.Deferred<void> | undefined = undefined;
  /** How many runs took a heavy slot. */
  heavyRuns = 0;
  /** The request of every run that took a heavy slot, in order. */
  readonly heavyRequests: Array<{ readonly argv: ReadonlyArray<string>; readonly cwd: string }> =
    [];
  /** The commit of every `Repository.mergeBatch` call that began, in order. */
  readonly proofsStarted: string[] = [];
  /** The commit message each landing passed to `Repository.mergeBatch`. */
  readonly mergeMessages: string[] = [];
  /** How many proofs began, a batch or a single branch counting once. */
  proofRuns = 0;
  /** The branch of every tip read, in order. */
  readonly tipsRead: string[] = [];
  /** What every `catchUp` answers, and the worktree of every call, in order. */
  catchingUp: CatchUp = { _tag: "Current" };
  readonly caughtUp: string[] = [];
  /** What `commitsSince` answers: how far every trunk moved since any date. */
  trunkMoved: number | undefined = undefined;

  constructor(...items: ReadonlyArray<Item>) {
    for (const task of items) this.tasks.set(task.id, task);
  }

  /** The worker of a task in `directory`, made when it has none. */
  private workerIn(task: string, repository: string, directory: string): Worker {
    this.opened.push(directory);
    const current = this.workers.get(task);
    if (current) return current;
    const created: Worker = {
      task,
      repository,
      directory,
      worktree: directory === repository ? undefined : directory,
      state: "gone",
      since: undefined,
      owner: "foreman",
      roles: new Map(),
    };
    this.workers.set(task, created);
    return created;
  }

  /** git's `leaveBranch`: a clean checkout with `branch` out takes the operator's branch back. */
  private leave(branch: string) {
    if (this.checkedOut === branch && !this.treeDirty) this.checkedOut = undefined;
  }

  readonly fleet = {
    // Opening the checkout itself checks the task's branch out there, as
    // `Repository.checkoutBranch` does.
    open: (options: {
      task: string;
      repository: string;
      branch: string;
      directory: string;
      earlier?: string | undefined;
      onto: string | undefined;
    }) =>
      Effect.suspend(() => {
        this.openTries.push(options.task);
        this.earlier.push(options.earlier);
        return this.openFails.has(options.task)
          ? Effect.fail(
              new FleetError({
                operation: "open",
                detail: this.openFailsVarying.has(options.task)
                  ? `worktree-setup failed in /tmp/wt-${this.openTries.length}`
                  : "worktree-setup failed",
              }),
            )
          : this.write("fleet.open", () => {
              this.ontos.push(options.onto);
              if (options.directory === options.repository) this.checkedOut = options.branch;
              return this.workerIn(options.task, options.repository, options.directory);
            });
      }),
    attach: (options: { task: string; repository: string }) =>
      this.write("fleet.attach", () =>
        this.workerIn(options.task, options.repository, options.repository),
      ),
    spawn: (
      target: Worker,
      options: {
        role: AgentRole;
        kind: string;
        model: string | undefined;
        prompt: string;
        resume?: string | undefined;
        session?: string | undefined;
        run?: number | undefined;
      },
    ) =>
      this.spawnFails.has(target.task)
        ? Effect.fail(new FleetError({ operation: "spawn", detail: "harness would not start" }))
        : this.write("fleet.spawn", () => {
            this.spawned.push([target.task, options.role]);
            this.prompts.push(options.prompt);
            this.spawnSessions.push({ resume: options.resume, session: options.session });
            this.spawnRuns.push(options.run);
            const roles = new Map(target.roles).set(options.role, {
              state: "working",
              since: undefined,
            });
            this.workers.set(target.task, { ...target, roles, state: "working" });
            this.peakLive = Math.max(
              this.peakLive,
              [...this.workers.values()].reduce(
                (live, worker) =>
                  live + [...worker.roles.values()].filter((role) => role.state !== "gone").length,
                0,
              ),
            );
            return { kind: options.kind, model: options.model };
          }),
    roster: Effect.sync(() => {
      this.rosterReads += 1;
      const meanwhile = this.duringRosterRead;
      this.duringRosterRead = undefined;
      meanwhile?.();
      return [...this.workers.values()];
    }),
    // The dispatcher never waits on a turn; only `foreman wait` does.
    awaitTurn: () => Effect.void,
    focus: () => this.write("fleet.focus", () => undefined),
    preview: (target: Worker) => this.write("fleet.preview", () => `preview-${target.task}`),
    sessionOf: (target: Worker) =>
      Effect.succeed(Option.fromNullishOr(this.sessions.get(target.task))),
    say: () => this.write("fleet.say", () => undefined),
    intake: () => this.write("fleet.intake", () => ({ address: "intake", started: true })),
    checkup: () => this.write("fleet.checkup", () => ({ address: "checkup", started: true })),
    screen: (target: Worker) =>
      this.write("fleet.screen", () => Option.fromNullishOr(this.screens.get(target.task))),
    stop: (target: Worker, role: AgentRole) =>
      this.write("fleet.stop", () => {
        this.stopped.push([target.task, role]);
        // Read the live worker, as hc does: a spawn since the caller's snapshot
        // may have added another role's terminal, which must survive this stop.
        const live = this.workers.get(target.task) ?? target;
        const roles = new Map(live.roles);
        roles.delete(role);
        // hc removes a stopped terminal's record, so a task with none left
        // has no worker in the roster.
        if (roles.size === 0) this.workers.delete(target.task);
        else this.workers.set(target.task, { ...live, roles, state: "settled" });
      }),
    close: (options: { task: string; repository: string | undefined }) =>
      this.write("fleet.close", () => {
        this.closed.push(options.task);
        this.workers.delete(options.task);
        this.leave(`foreman/${options.task}`);
      }),
    notify: (title: string) =>
      this.write("fleet.notify", () => void this.notifications.push(title)),
    callerRole: Effect.sync(() => this.callerRole),
    terminals: Effect.succeed([]),
  };

  /** The tracker's status moves and log, the calls the dispatcher makes on it directly. */
  readonly tracker: Tracker["Service"] = {
    refresh: (project) =>
      this.unreachable.has(project)
        ? Effect.fail(
            new TrackerError({ command: `read ${project}`, detail: "tracker unreachable" }),
          )
        : Effect.void,
    lookup: (id) => Effect.sync(() => Option.fromNullishOr(this.tasks.get(id))),
    list: (filter) =>
      Effect.sync(() =>
        [...this.tasks.values()].filter(
          (task) =>
            !this.hiddenFromList.has(task.id) &&
            (filter.project === undefined || task.project === filter.project),
        ),
      ),
    openOrClosedSince: () => Effect.die("the dispatcher reads no closed work"),
    labeled: (project, label) =>
      Effect.sync(() =>
        [...this.tasks.values()].filter(
          (task) => task.project === project && task.labels.includes(label),
        ),
      ),
    dependencies: (project) =>
      Effect.sync(() =>
        this.edges.filter((edge) => this.tasks.get(edge.item)?.project === project),
      ),
    blocks: (first, second) =>
      Effect.suspend(() => {
        if (this.blocksRefuses === 0) {
          return Effect.sync(() => {
            this.edges.push({ item: second, dependsOn: first });
          });
        }
        this.blocksRefuses -= 1;
        return Effect.fail(
          new TrackerError({ command: "blocks", detail: "the tracker refused the write" }),
        );
      }),
    blocked: (id) => Effect.sync(() => this.blockedNow(id)),
    dependents: (id) =>
      Effect.sync(() =>
        this.edges.filter((edge) => edge.dependsOn === id).map((edge) => edge.item),
      ),
    unblock: () => Effect.die("unused"),
    ready: () => Effect.die("unused"),
    url: () => Effect.succeedNone,
    logs: (id) =>
      Effect.sync(() =>
        this.logs
          .filter(([task]) => task === id)
          .map(([, message]) => ({ message, createdAt: now })),
      ),
    recentLogs: (id) => this.tracker.logs(id),
    add: (filed) =>
      Effect.suspend(() => {
        if (this.addRefuses === 0) {
          return this.write("tracker.add", () => {
            this.filed += 1;
            const id = `ts-filed-${this.filed}`;
            this.tasks.set(id, item(id, filed.status ?? "open", filed.labels, filed.project));
            const created = this.tasks.get(id)!;
            this.tasks.set(id, {
              ...created,
              title: filed.title,
              description: filed.description,
            });
            return id;
          });
        }
        this.addRefuses -= 1;
        return Effect.fail(
          new TrackerError({ command: "add", detail: "the tracker refused the write" }),
        );
      }),
    reopen: (id) =>
      this.write("tracker.reopen", () => this.update(id, (task) => ({ ...task, status: "open" }))),
    complete: (id) =>
      this.write("tracker.complete", () =>
        this.update(id, (task) => ({ ...task, status: "done" })),
      ),
    cancel: (id) =>
      this.write("tracker.cancel", () =>
        this.update(id, (task) => ({ ...task, status: "canceled" })),
      ),
    label: (id, label) =>
      this.write("tracker.label", () =>
        this.update(id, (task) => ({ ...task, labels: [...task.labels, label] })),
      ),
    unlabel: (id, label) =>
      this.write("tracker.unlabel", () =>
        this.update(id, (task) => ({
          ...task,
          labels: task.labels.filter((one) => one !== label),
        })),
      ),
    relabel: () => Effect.die("unused"),
    edit: () => Effect.die("unused"),
    setPriority: () => Effect.die("unused"),
    propose: () => Effect.die("unused"),
    draft: () => Effect.die("unused"),
    supports: () => Effect.die("unused"),
    claim: (id) =>
      this.write("tracker.claim", () =>
        this.update(id, (task) => ({ ...task, status: "in_progress" })),
      ),
    log: (id, message) =>
      this.logRefusing !== undefined && message.includes(this.logRefusing)
        ? Effect.fail(new TrackerError({ command: `log ${id}`, detail: "the tracker refused" }))
        : this.write("tracker.log", () => void this.logs.push([id, message])),
  };

  readonly records = {
    // Fails for an absent task, as Records.show does, so callers that tolerate a
    // deleted task (the branch read) are exercised against the real contract.
    show: (id: string) => {
      const task = this.tasks.get(id);
      return task === undefined
        ? Effect.fail(
            new TrackerError({ command: `show ${id}`, detail: "no such task in the store" }),
          )
        : Effect.succeed(task);
    },
    lookup: (id: string) =>
      this.lookupFails.has(id)
        ? Effect.fail(new TrackerError({ command: `show ${id}`, detail: "tracker unreachable" }))
        : Effect.succeed(Option.fromNullishOr(this.tasks.get(id))),
    ready: () =>
      Effect.succeed(
        // As the store does: an epic is never ready work, only a task is, and a
        // question is never ready work at any status.
        [...this.tasks.values()].filter(
          (task) =>
            task.status === "open" &&
            task.type === "task" &&
            !task.labels.includes("question") &&
            !this.blockedNow(task.id),
        ) as ReadonlyArray<Item>,
      ),
    detail: () => Effect.succeedNone,
    epicsOver: () => Effect.succeed([]),
    landed: (project: string) =>
      Effect.succeed(
        [...this.tasks.values()].filter(
          (task) => task.project === project && task.status === "done",
        ),
      ),
    claimed: (project: string) =>
      Effect.succeed(
        [...this.tasks.values()].filter(
          (task) => task.project === project && task.status === "in_progress",
        ),
      ),
    claimedEverywhere: Effect.sync(() =>
      [...this.tasks.values()].filter((task) => task.status === "in_progress"),
    ),
    parkedOpen: Effect.sync(() =>
      [...this.tasks.values()].filter(
        (task) => ["open", "blocked"].includes(task.status) && task.parked !== undefined,
      ),
    ),
    // The rows the dispatcher writes are applied as the tracer applies them;
    // `run-step.test.ts` proves that agrees with the store.
    write: ({ id }: Subject, row: Row) =>
      row.move === "complete" && this.completeFails.delete(id)
        ? this.write("records.write", () => {
            const records = { ...row, move: undefined };
            this.rows.push(records);
            this.update(id, (task) => applyRow(task, records));
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new TrackerError({ command: `done ${id}`, detail: "tracker unreachable" }),
              ),
            ),
          )
        : // As the store does: an exit decided against a run lands only while
          // that run is open, and the whole row fails otherwise.
          row.exit?.run !== undefined &&
            !this.tasks.get(id)?.runs.some((run) => run.open && run.id === row.exit?.run)
          ? Effect.fail(
              new TrackerError({
                command: `write ${id}`,
                detail: `${id} has no open run to name ${row.exit.ending} on`,
              }),
            )
          : this.write("records.write", () => {
              this.rows.push(row);
              this.update(id, (task) => applyRow(task, row));
            }),
    endReview: (id: string, ending: Ending) =>
      this.write("records.endReview", () => this.closeRuns(id, { review: ending })),
    endRuns: (id: string, endings: { author?: Ending; review?: Ending }) =>
      this.write("records.endRuns", () => this.closeRuns(id, endings)),
    abandonRound: ({ id }: Subject) =>
      this.write("records.abandonRound", () => {
        this.update(id, (task) => ({
          ...task,
          runs: task.runs.filter((run) => !(run.open && run.role === "author")),
        }));
      }),
    abandon: ({ id }: Subject, role: Role) =>
      this.write("records.abandon", () => {
        this.update(id, (task) => ({
          ...task,
          status: role === "author" ? "open" : task.status,
          runs: task.runs.filter((run) => !(run.open && run.role === role)),
        }));
      }),
    park: ({ id }: Subject, reason: string, endings: Endings = {}) =>
      this.write("records.park", () => {
        this.closeRuns(id, {
          author: endings.author ?? "released",
          review: endings.review ?? "released",
        });
        this.update(id, (task) => ({ ...task, status: "open", parked: reason }));
      }),
    markFailure: (id: string, rung: string) =>
      this.write("records.markFailure", () =>
        this.update(id, (task) => ({
          ...task,
          charges: [
            ...task.charges,
            { rung, run: Option.fromNullishOr(newestRun(task)), forgiven: false },
          ],
        })),
      ),
    unpark: (id: string) =>
      this.write("records.unpark", () =>
        this.update(id, (task) => ({ ...task, parked: undefined })),
      ),
    clearFailure: (id: string, rung: string) =>
      this.write("records.clearFailure", () =>
        this.update(id, (task) => ({
          ...task,
          charges: task.charges.map((one) =>
            one.rung === rung ? { ...one, forgiven: true } : one,
          ),
        })),
      ),
    markDiagnostic: () => this.write("records.markDiagnostic", () => undefined),
    clearDiagnostic: () => this.write("records.clearDiagnostic", () => undefined),
    release: (id: string, endings: Endings = {}) =>
      this.write("records.release", () => {
        this.closeRuns(id, {
          author: endings.author ?? "released",
          review: endings.review ?? "released",
        });
        this.update(id, (task) => ({ ...task, status: "open" }));
        return "open" as const;
      }),
    // Run ids climb in the order runs open, so the newest id stands in for the
    // newest start.
    lastStarts: Effect.sync(() => {
      const startsOf = (role: Role): ReadonlyMap<string, Date> =>
        new Map(
          [...this.tasks.values()]
            .flatMap((task) => task.runs)
            .filter((run) => run.role === role)
            .toSorted((a, b) => a.id - b.id)
            .flatMap((run) =>
              Option.toArray(run.rung).map((rung) => [rung, new Date(run.id)] as const),
            ),
        );
      return { author: startsOf("author"), review: startsOf("review") };
    }),
    children: () => Effect.succeed([]),
    recordSession: (id: string, _role: AgentRole, session: string) =>
      this.write("records.recordSession", () =>
        this.update(id, (task) => ({
          ...task,
          runs: task.runs.map((run, index, all) =>
            index === all.findLastIndex((r) => r.role === "author" && r.work !== "correction")
              ? { ...run, session: Option.some(session) }
              : run,
          ),
        })),
      ),
    countRound: (id: string) =>
      this.countRoundFails
        ? Effect.fail(
            new TrackerError({ command: `count round ${id}`, detail: "the store refused" }),
          )
        : this.write("records.countRound", () => 1),
    // A wall comes from the harness's `foreman wall`, never from the dispatcher.
    logFromRun: (id: string, run: number, note: string) =>
      Effect.suspend(() => {
        const refusal = refusalOf(this.tasks.get(id)?.runs ?? [], run, "log");
        return this.tracker.log(id, refusal ?? note).pipe(Effect.as(refusal));
      }),
    // Settle stores the wall's text on the run it ends, and that run then reads
    // back from `closedSince` as a walled run with the text, as in the store.
    recordWall: (task: string, role: AgentRole, reason: string, runId?: number) =>
      Effect.sync(() => {
        const run = this.tasks
          .get(task)
          ?.runs.filter((one) => one.open && one.role === role && (runId ?? one.id) === one.id)
          .at(-1);
        if (run !== undefined) {
          this.closedRuns.push({
            ...landedRun(run.id, task, new Date()),
            work: run.work,
            rung: run.rung,
            node: run.node,
            ending: Option.some("walled"),
            outcome: Option.none(),
            wall: Option.some(reason),
          });
        }
        return "written" as const;
      }),
    recordTurn: (task: string, role: AgentRole, at: Date | null, runId?: number) =>
      Effect.sync(() => {
        const entry = this.tasks.get(task);
        const run = entry?.runs
          .filter((one) => one.open && one.role === role && (runId ?? one.id) === one.id)
          .at(-1);
        if (entry === undefined || run === undefined) return "stale" as const;
        this.tasks.set(task, {
          ...entry,
          runs: entry.runs.map((one) =>
            one.id === run.id ? { ...one, turnEndedAt: Option.fromNullishOr(at) } : one,
          ),
        });
        return "written" as const;
      }),
    recordUsage: () => Effect.die("the dispatcher does not record usage"),
    // The fake keeps no run times, so it has no history to read.
    history: () => Effect.succeed([]),
    // Hand runs come from `foreman runs record`, never from the dispatcher.
    recordHandRun: () => Effect.die("the dispatcher does not record hand runs"),
    // The dispatcher writes events through `write` and `park` and never reads them.
    newestEvents: () => Effect.succeed([]),
    eventsAfter: () => Effect.succeed([]),
    heavyEndedSince: (since: Date) =>
      Effect.sync(() =>
        this.heavyEnded
          .filter((run) => run.endedAt.getTime() >= since.getTime())
          .map((run) => run.cwd),
      ),
    runsOfCommit: () => Effect.succeed([]),
    commitsOfRun: () => Effect.succeed(Option.none()),
    unrecordedCommits: Effect.succeed([]),
    recordCommits: () => Effect.void,
    closedSince: (since: Date) =>
      Effect.sync(() =>
        this.closedRuns.filter((run) =>
          Option.match(run.closedAt, {
            onNone: () => false,
            onSome: (closed) => closed.getTime() >= since.getTime(),
          }),
        ),
      ),
  };

  /** The protected patch of a landing; a function answers per approved tip. */
  protectedPatch: string | ((tip: string) => string) = "";
  /** Branches whose landing target git cannot read. */
  readonly targetless = new Set<string>();
  /** The party the caller acts for; the operator unless a test says otherwise. */
  callerRole: CallerRole = "operator";
  /** The merge base git answers for any branch and its target; none by default. */
  forkedFrom: string | undefined = undefined;

  readonly repository = {
    checkoutOf: (folder: string) => Effect.succeed<string | undefined>(folder),
    present: (directory: string) => Effect.succeed(!this.absent.has(directory)),
    remoteUrl: () => Effect.succeed<string | undefined>(undefined),
    upstream: () =>
      this.upstreamFails
        ? Effect.fail(new RepositoryError({ directory: "/build/test", detail: "unreadable" }))
        : Effect.succeed<string | undefined>("main"),
    pushUrls: (_directory: string, remote: string) => Effect.succeed(this.remotes.get(remote)),
    scriptsOf: () => Effect.succeed({ verify: this.verify, preview: undefined }),
    isFree: () =>
      Effect.succeed<Hold>(
        this.clean === "held"
          ? { _tag: "Held", reason: "noBranch", detail: "held" }
          : this.checkedOut !== undefined
            ? { _tag: "Held", reason: "busy", detail: "busy", branch: this.checkedOut }
            : { _tag: "Clean" },
      ),
    changes: () => Effect.sync(() => (this.treeDirty ? ["uncommitted.txt"] : [])),
    head: () => Effect.sync(() => this.headCommit),
    differs: () => Effect.succeed(true),
    holdsWork: (directory: string) =>
      this.unreadable.has(directory)
        ? Effect.fail(new RepositoryError({ directory, detail: "fatal: index file corrupt" }))
        : Effect.sync(() => this.dirty.has(directory)),
    commitWork: (directory: string, _branch: string, message: string) =>
      this.write("repository.commitWork", () => {
        this.commits.push(message);
        this.dirty.delete(directory);
      }),
    base: () => Effect.succeed("base"),
    arrival: () => Effect.sync(() => this.arrived),
    commitsSince: () => Effect.succeed<number | undefined>(this.trunkMoved),
    catchUp: (worktree: string) =>
      this.write("repository.catchUp", () => {
        this.caughtUp.push(worktree);
        return this.catchingUp;
      }),
    tip: (_directory: string, branch: string) =>
      Effect.sync(() => {
        this.tipsRead.push(branch);
        return this.movedTips.get(branch) ?? this.branches.get(branch)?.tip;
      }),
    branches: () =>
      this.branchReadError === undefined
        ? Effect.succeed([...this.branches.values()])
        : Effect.fail(
            new RepositoryError({ directory: "/build/test", detail: this.branchReadError }),
          ),
    remove: (_directory: string, branch: string) =>
      this.write("repository.remove", () => {
        this.removed.push(branch);
        return this.branches.delete(branch);
      }),
    setup: () => this.write("repository.setup", () => undefined),
    mergeBatch: (
      _directory: string,
      batch: ReadonlyArray<{
        readonly task: string;
        readonly branch: string;
        readonly commit: string;
        readonly message: string;
      }>,
      _proving: string,
      _reuse?: unknown,
      red?: string,
      _inspected?: unknown,
      verifying?: Verifying,
    ) => {
      // As the real merge: a target still at the tip named red is not proved.
      const stillRed = red !== undefined && red === this.movedTips.get("main");
      return Effect.sync(() => {
        if (!stillRed) this.proofRuns += 1;
        batch.forEach(({ commit }) => this.proofsStarted.push(commit));
      }).pipe(
        Effect.andThen(this.proofGate === undefined ? Effect.void : Deferred.await(this.proofGate)),
        Effect.andThen(() =>
          this.write("repository.mergeBatch", () => {
            const results = new Map<string, Landing>();
            for (const branch of batch) {
              this.leave(branch.branch);
              const answer =
                typeof this.landing === "function" ? this.landing(branch.commit) : this.landing;
              // A branch the target already contains is asked about first.
              if (stillRed && answer._tag !== "Present") {
                results.set(branch.task, { _tag: "StillRed", base: red });
                continue;
              }
              this.merged.push(branch.commit);
              this.mergeMessages.push(branch.message);
              // As git: a merged branch holds nothing the target lacks, so the
              // recovery of unlanded work does not claim it again.
              const record = this.branches.get(branch.branch);
              if (answer._tag === "Merged" && record !== undefined) {
                this.branches.set(branch.branch, { ...record, merged: true });
              }
              results.set(branch.task, answer);
            }
            return results;
          }),
        ),
        // As the real merge: only a landing that got as far as verifying takes
        // the heavy slot.
        Effect.tap((results) =>
          verifying !== undefined &&
          [...results.values()].some((result) => ["Merged", "Broke", "Red"].includes(result._tag))
            ? verifying(() => Effect.succeed({ _tag: "Passed" } as const))
            : Effect.void,
        ),
      );
    },
    check: (_directory: string, commit: string, base: string, command: string) =>
      this.write("repository.check", () => {
        this.checked.push([commit, command]);
        this.checkBases.push(base);
        return this.checking;
      }),
    // Worktrees are the fleet adapter's concern; the world's fleet is faked whole.
    worktrees: () =>
      Effect.succeed([
        // The main checkout is always listed first, on the operator's branch
        // unless a branch-mode task has put its branch there.
        { path: "/build/test", branch: this.checkedOut ?? "main", prunable: false },
        ...[...this.linkedWorktrees].map(([path, branch]) => ({ path, branch, prunable: false })),
      ]),
    detachedWorktrees: (_directory: string, folders: ReadonlyArray<string>) =>
      Effect.succeed(
        [...this.detached].filter((path) =>
          folders.some((folder) => path.startsWith(`${folder}/`)),
        ),
      ),
    removeIfSpent: (_directory: string, path: string) =>
      this.write("repository.removeIfSpent", () => {
        this.removedDetached.push(path);
        return true;
      }),
    // No queue on disk: a heavy run starts at once, with no wrapper.
    heavy: ((request, body) => {
      this.heavyRuns += 1;
      this.heavyRequests.push({ argv: request.argv, cwd: request.cwd });
      return body({ env: {}, wrap: (argv) => argv });
    }) as typeof withHeavySlot,
    treeOf: () => Effect.succeed(undefined),
    heavyFacts: () => Effect.succeed({ project: null, task: null, prefix: null }),
    addWorktree: () => Effect.die("unused"),
    removeWorktree: () => Effect.die("unused"),
    restoreBranch: () => Effect.die("unused"),
    checkoutBranch: () => Effect.die("unused"),
    leaveBranch: () => Effect.die("unused"),
    push: (_directory: string, commit: string, branch: string, remote = "origin") => {
      if (remote === "origin") {
        return this.write("repository.push", () => void this.pushed.push([branch, commit]));
      }
      const refused = this.forgeRefusals > 0;
      if (refused) this.forgeRefusals -= 1;
      return this.write(
        "repository.push",
        () => void this.forgePushes.push([remote, branch, commit]),
      ).pipe(
        Effect.andThen(
          refused
            ? Effect.fail(new RepositoryError({ directory: "/build/test", detail: "rejected" }))
            : Effect.void,
        ),
      );
    },
    // The remote head named by `remoteHeads` comes into the branch when it
    // descends from it, which `ancestors` says.
    fetchBranch: (_directory: string, branch: string) =>
      this.write("repository.fetchBranch", () => {
        const head = this.remoteHeads.get(branch);
        const local = this.branches.get(branch);
        if (
          head === undefined ||
          local === undefined ||
          !this.ancestors.has(`${local.tip}..${head}`)
        ) {
          return "Diverged" as const;
        }
        this.branches.set(branch, { ...local, tip: head });
        return "Updated" as const;
      }),
    descends: (_directory: string, ancestor: string, descendant: string) =>
      Effect.sync(() => this.ancestors.has(`${ancestor}..${descendant}`)),
    reverses: (_directory: string, commit: string) => Effect.sync(() => this.reversed.has(commit)),
    // git refuses to delete a branch a checkout has out.
    dropBranch: (directory: string, branch: string) =>
      Effect.suspend(() =>
        this.checkedOut === branch || this.dropRefusal !== undefined
          ? Effect.fail(
              new RepositoryError({
                directory,
                detail: this.dropRefusal ?? `cannot delete branch '${branch}' used by worktree`,
              }),
            )
          : this.write("repository.dropBranch", () => {
              this.removed.push(branch);
              this.branches.delete(branch);
            }),
      ),
    protectedPatch: (directory: string, branch: string, tip: string) =>
      this.targetless.has(branch)
        ? Effect.fail(
            new RepositoryError({ directory, detail: `${branch} lands on no branch git can read` }),
          )
        : Effect.succeed({
            target: "main",
            base: this.movedTips.get("main") ?? "base",
            tip,
            patch:
              typeof this.protectedPatch === "function"
                ? this.protectedPatch(tip)
                : this.protectedPatch,
          }),
    trunkBranch: () => Effect.succeed("main"),
    history: () => Effect.succeed({ log: "", numstat: "" }),
    commitsBetween: () => Effect.succeed(this.branchCommits),
    committedAt: () => Effect.succeed(undefined),
    patchIdOf: () => Effect.succeed(undefined),
    resolve: (_directory: string, revision: string) => Effect.succeed(revision),
    forkPoint: () => Effect.sync(() => this.forkedFrom),
    reached: () => Effect.succeed("unmerged" as const),
    workingChanges: () => Effect.succeed({ numstat: "", uncommitted: [], untracked: [] }),
    committedChanges: () => Effect.succeed(""),
    fileDiff: () => Effect.succeed(""),
    // The operator's branch is `main`; `checkedOut` holds a task's branch out.
    submitBranch: (_directory: string, branch: string, commit: string) =>
      this.write("repository.submitBranch", () => {
        this.branches.set(branch, {
          branch,
          tip: commit,
          merged: false,
          empty: false,
          stale: undefined,
        });
      }),
    checkedOut: () => Effect.sync(() => this.checkedOut ?? "main"),
  };

  /**
   * Every write a fake makes passes through here, so a test can assert that a
   * tick wrote nothing to the task store, git, the multiplexer or the runs.
   */
  write<A>(name: string, body: () => A) {
    return Effect.sync(() => {
      this.writes.push(name);
      return body();
    });
  }

  private openRun(id: string, run: NewRunInput): number {
    const found = this.tasks.get(id);
    const opened = (found === undefined ? 0 : (newestRun(found) ?? 0)) + 1;
    this.update(id, (task) => ({
      ...task,
      runs: [
        ...task.runs,
        {
          id: opened,
          task: id,
          role: run.work === "review" ? "review" : "author",
          work: run.work,
          session: Option.fromNullishOr(run.session),
          rung: Option.fromNullishOr(run.rung),
          node: Option.some(run.node),
          commit: Option.fromNullishOr(run.commit),
          base: Option.fromNullishOr(run.base),
          ending: Option.none(),
          rounds: Option.none(),
          open: true,
          landed: false,
          startedAt: Option.none(),
          wall: Option.none(),
          turnEndedAt: Option.none(),
        },
      ],
    }));
    return opened;
  }

  /** Closes the open runs that have an ending for their role, keeping an ending already stated. */
  private closeRuns(
    id: string,
    endings: { author?: Ending; review?: Ending; commit?: string | undefined },
  ): void {
    this.update(id, (task) => ({
      ...task,
      runs: task.runs.map((run) => {
        const ending = run.role === "review" ? endings.review : endings.author;
        return run.open && ending !== undefined
          ? {
              ...run,
              open: false,
              ending: Option.orElse(run.ending, () => Option.some(ending)),
              // A named exit keeps the commit it was named on.
              commit:
                run.role === "author" && Option.isNone(run.ending)
                  ? Option.orElse(Option.fromNullishOr(endings.commit), () => run.commit)
                  : run.commit,
            }
          : run;
      }),
    }));
  }

  private update(id: string, change: (task: Item) => Item): void {
    const task = this.tasks.get(id);
    if (task) this.tasks.set(id, change(task));
  }
}

const promptText = Layer.succeed(Prompts, {
  read: () => Effect.succeed(""),
  fill: (text: string, values: Record<string, string>) =>
    Effect.succeed(
      text.replace(/\{\{\s*(.*?)\s*\}\}/g, (_, key: string) => values[key] ?? "").trim(),
    ),
  template: (name: string, values: Record<string, string>) =>
    Effect.succeed(`template:${name}:${values["project"] ?? ""}:${values["since"] ?? ""}`),
  write: (name: string) => Effect.succeed(name),
  instructions: (names: ReadonlyArray<string>) =>
    Effect.succeed(new Map(names.map((name) => [name, ""]))),
  agent: (block: AgentNode, run: AgentRun) =>
    Effect.succeed(block.role === "author" ? "author" : `review from ${run.base}`),
  onboard: () => Effect.succeed("onboard"),
  diagnose: () => Effect.succeed("diagnose"),
});

/**
 * A machine with a fixed reading. The real `Machine` walks `/proc` and may run
 * `journalctl`, which costs a tick far more than the tick itself and makes the
 * test depend on whatever else the host is running.
 */
const FIXED_POWER: Power = {
  machine: { total: 16 * 2 ** 30, psi: null, load: null, cpu: null, cpuHistory: [] },
  terminals: [],
  projects: [],
  tasks: [],
  leftovers: [],
  history: [],
  kills: null,
};
const fakeMachine = Layer.succeed(
  Machine,
  Machine.of({
    available: Effect.succeed(Option.some(8 * 2 ** 30)),
    power: () => Effect.succeed(Option.some(FIXED_POWER)),
  }),
);

const prompts = Layer.merge(Paths.layer, promptText);

/** A policy that lets fallback take any ready work, one agent at a time. */
const ALLOWED = {
  slots: 1,
  fallback: 100,
};

/**
 * Points the next dispatcher at a fresh policy file. Its Paths layer reads
 * the environment when the dispatcher is built.
 */
const policies = mkdtempSync(join(tmpdir(), "foreman-policy-"));
let written = 0;
const usePolicy = (policy: Record<string, unknown> & { projects?: Record<string, object> }) => {
  const path = join(policies, `${written++}.json`);
  // The fixture project is registered unless a test says otherwise.
  const given = policy.projects ?? {};
  const projects = {
    ...given,
    test: { checkout: "/build/test", ...given["test"] },
  };
  writeFileSync(path, JSON.stringify({ ...policy, projects }));
  process.env["FOREMAN_POLICY"] = path;
};
beforeEach(() => usePolicy(ALLOWED));
const operatorPolicy = process.env["FOREMAN_POLICY"];
// A pipelines file of the tests' own, so the operator's drawings stay out of
// them. The fixture project draws the worktree example before each
// test, because its tasks run side by side; a test that needs another drawing
// writes its own.
const operatorPipelines = process.env["FOREMAN_PIPELINES"];
process.env["FOREMAN_PIPELINES"] = join(policies, "pipelines.json");
beforeEach(() =>
  writeFileSync(
    join(policies, "pipelines.json"),
    JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES.worktree } }),
  ),
);
afterAll(() => {
  rmSync(policies, { recursive: true, force: true });
  if (operatorPolicy === undefined) delete process.env["FOREMAN_POLICY"];
  else process.env["FOREMAN_POLICY"] = operatorPolicy;
  if (operatorPipelines === undefined) delete process.env["FOREMAN_PIPELINES"];
  else process.env["FOREMAN_PIPELINES"] = operatorPipelines;
});

/** A Quota where each named account is spent and every other has room. */
const quotaSpending = (spent: ReadonlyArray<string>) =>
  Layer.succeed(Quota, {
    usage: (spends: Spends) =>
      Effect.succeed({
        account: spendsName(spends),
        plan: undefined,
        allowances: spent.includes(spendsName(spends))
          ? [{ window: "monthly", usedPercent: 100, resetsAt: undefined }]
          : [],
      }),
  });

/**
 * The dispatcher over one test's World. Each test makes a World of its own and
 * changes it between ticks, so the layer is built per call, not per suite.
 */
const layerFor = (
  world: World,
  // A reviewer with the rung's name, on no account either.
  seats = seatsLayer([testRung("cheap")], [testReviewer("cheap")]),
  // The config paths the dispatcher reads. A test that names its own proves the
  // dispatcher takes them from the service rather than the process environment.
  paths: Layer.Layer<Paths, PathsError> = Paths.layer,
  // The change signals `run` listens to. Silent, only its poll and wakes tick.
  signals: Layer.Layer<Signals> = Signals.silent,
  quota = quotaSpending([]),
  prompts: Layer.Layer<Prompts> = promptText,
  judge: Layer.Layer<DecisionJudge> = noJudge,
) =>
  Layer.provideMerge(
    Dispatcher.Default,
    Layer.mergeAll(
      seats,
      Layer.succeed(Fleet, world.fleet),
      Layer.succeed(Records, world.records),
      Layer.succeed(Tracker, world.tracker),
      Layer.succeed(Repository, world.repository),
      world.github,
      quota,
      fakeMachine,
      Layer.merge(prompts, paths),
      signals,
      judge,
      BunServices.layer,
    ),
  );

/** For the tests with no recorded decision, which never reach the model. */
const noJudge = Layer.succeed(DecisionJudge, {
  judge: () => Effect.die("unused"),
});

const tick = (world: World) =>
  Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layerFor(world)));

/** The stage stalls of project `test` and the slots, as the floor and the HUD draw them. */
const floorOf = (state: FleetState) => {
  const published = publishedOf(state, Option.some({ state: "running" }));
  const factory = factoryOf(published, []);
  const box = factory.boxes.find((found) => found.project === "test");
  return { stalls: box?.stalls, slots: factory.slotStalls };
};

/** Runs `foreman exit` for the agent of the task's open run. */
const exit = (world: World, id: string, name: string, role?: AgentRole) =>
  Dispatcher.use((dispatcher) => dispatcher.exit(id, name, Option.none(), role)).pipe(
    Effect.provide(layerFor(world)),
  );

/** What a requeue and the next dispatch leave: the open author run `released`, a new one open. */
const requeueAndReplace = (world: World, id: string) => {
  Effect.runSync(world.records.endRuns(id, { author: "released" }));
  const found = world.tasks.get(id)!;
  world.tasks.set(id, {
    ...found,
    runs: [...found.runs, { ...authorRun("cheap"), id: found.runs.at(-1)!.id + 1 }],
  });
};

/** Runs `foreman exit` as an agent launched for `run`, which names its run in its environment. */
const exitForRun = (world: World, id: string, name: string, run: number) =>
  Dispatcher.use((dispatcher) => dispatcher.exit(id, name, Option.none(), "author", run)).pipe(
    Effect.provide(layerFor(world)),
  );

/**
 * Runs `foreman log` as the agent launched for `run` on `id`, over the world's
 * records and tracker: the command path an agent's note takes. Answers the
 * command's failure, if any.
 */
const logForRun = (world: World, id: string, run: number, note: string) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = {
        FOREMAN_TASK: process.env["FOREMAN_TASK"],
        FOREMAN_RUN: process.env["FOREMAN_RUN"],
      };
      process.env["FOREMAN_TASK"] = id;
      process.env["FOREMAN_RUN"] = String(run);
      return saved;
    }),
    () =>
      Command.runWith(logCommand, { version: "test" })([id, note]).pipe(
        Effect.provide(layerFor(world)),
        Effect.exit,
        Effect.map((exit) => (Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : undefined)),
      ),
    (saved) =>
      Effect.sync(() => {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }),
  );

describe("a question a recorded decision covers", () => {
  it.live("is answered by a tick, shows as a decision row, and overrule reopens it", () =>
    Effect.gen(function* () {
      const decided = {
        ...item("ts-decided", "done", ["question"]),
        title: "Which database for release storage?",
      };
      const question = {
        ...item("ts-asked", "open", ["question"]),
        title: "What database holds release storage?",
      };
      const world = new World(decided);
      world.tasks.set(question.id, question);
      world.tasks.set("ts-waiter", item("ts-waiter", "open", []));
      world.edges.push({ item: "ts-waiter", dependsOn: question.id });
      world.logs.push([decided.id, "Operator decision: Use sqlite."]);
      let asked = 0;
      const judge = Layer.succeed(DecisionJudge, {
        judge: () => Effect.sync(() => (asked++, { match: decided.id, quote: "Use sqlite." })),
      });

      const layers = () =>
        layerFor(world, undefined, undefined, undefined, undefined, undefined, judge);

      const rowOf = Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(
          Effect.andThen(SubscriptionRef.get(dispatcher.state)),
          Effect.map((state) =>
            rowsForView("attention", state).find((row) => row.key === question.id),
          ),
        ),
      );
      const row = yield* Effect.gen(function* () {
        yield* rowOf;
        yield* waitFor(
          Effect.sync(() => world.tasks.get(question.id)?.status === "done"),
          "the question to close",
        );
        return yield* rowOf;
      }).pipe(Effect.provide(layers()));

      expect(asked).toBe(1);
      expect(row?.label).toContain("answered from a decision");
      expect(row?.detail).toContain("answered from decision ts-decided");
      expect(actionsFor("decisions", row)).toEqual(["overrule"]);

      yield* taskOverrule({ id: question.id }).pipe(Effect.provide(layers()));
      expect(world.tasks.get(question.id)).toMatchObject({ status: "open", labels: ["question"] });
      expect(world.blockedNow("ts-waiter")).toBe(true);
    }),
  );

  it.live("shows its row only while a task that waits for it is unfinished", () =>
    Effect.gen(function* () {
      const question = item("ts-asked", "done", ["question", "answered-from:ts-decided"]);
      const world = new World(question);
      const rows = Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(
          Effect.andThen(SubscriptionRef.get(dispatcher.state)),
          Effect.map((state) =>
            rowsForView("attention", state).filter((row) => row.key === question.id),
          ),
        ),
      ).pipe(Effect.provide(layerFor(world)));

      expect(yield* rows).toEqual([]);
      world.edges.push({ item: "ts-waiter", dependsOn: question.id });
      for (const status of ["done", "canceled"] as const) {
        world.tasks.set("ts-waiter", item("ts-waiter", "open", []));
        expect(yield* rows).toHaveLength(1);
        world.tasks.set("ts-waiter", item("ts-waiter", status, []));
        expect(yield* rows).toEqual([]);
      }
    }),
  );

  it.live("is not checked while its project is paused", () =>
    Effect.gen(function* () {
      const decided = {
        ...item("ts-decided", "done", ["question"]),
        title: "Which database for release storage?",
      };
      const question = {
        ...item("ts-asked", "open", ["question"]),
        title: "What database holds release storage?",
      };
      const world = new World(decided);
      world.tasks.set(question.id, question);
      world.logs.push([decided.id, "Operator decision: Use sqlite."]);
      let asked = 0;
      const judge = Layer.succeed(DecisionJudge, {
        judge: () => Effect.sync(() => (asked++, { match: null, quote: "" })),
      });
      const layers = layerFor(world, undefined, undefined, undefined, undefined, undefined, judge);
      const ticked = Dispatcher.use((dispatcher) => dispatcher.tick);

      usePolicy({ projects: { test: { paused: true } } });
      yield* Effect.gen(function* () {
        yield* ticked;
        // fixed wait: no event says that no check started
        yield* Effect.sleep("100 millis");
      }).pipe(Effect.provide(layers));
      expect(asked).toBe(0);
      expect(world.logs).toHaveLength(1);

      // The same world, running: the check the pause held back is made.
      usePolicy({ projects: { test: { paused: false } } });
      yield* Effect.gen(function* () {
        yield* ticked;
        yield* waitFor(
          Effect.sync(() => asked === 1),
          "the question to be checked",
        );
      }).pipe(Effect.provide(layers));
    }),
  );
});

describe("an agent's writes for its run", () => {
  it.live(
    "an exit names the open run it was launched for, and a run not open changes nothing",
    () =>
      Effect.gen(function* () {
        const task = item("ts-fenced", "open", []);
        const world = new World(task);
        yield* tick(world);
        const open = world.tasks.get(task.id)!.runs.find((run) => run.open)!;

        expect(yield* exitForRun(world, task.id, "done", open.id + 1)).toEqual({
          _tag: "Fenced",
          line: `foreman: ignored the exit from run ${open.id + 1}: the task has no such run`,
        });
        expect(world.tasks.get(task.id)!.runs.find((run) => run.id === open.id)!.open).toBe(true);
        // The refused write leaves an audit line naming the run, and no exit.
        expect(world.logs).toContainEqual([
          task.id,
          `foreman: ignored the exit from run ${open.id + 1}: the task has no such run`,
        ]);
        expect(yield* exitForRun(world, task.id, "done", open.id)).toEqual({
          _tag: "Named",
          block: "author",
          commit: undefined,
        });
      }),
  );

  // A correction round is a run of its own, open beside the review that sent
  // it. Its agent writes for that run; the lap's first run closed at handoff
  // and the round replaced it, so a holder of that id writes nothing.
  it.live(
    "a correction round's note and exit land on its own run beside the open review, and the lap run it replaced is fenced",
    () =>
      Effect.gen(function* () {
        const task = item("ts-round-note", "in_progress", [], "test", [
          authorRun("cheap", { ending: "done", commit: "c1", open: false }),
          reviewRun("cheap", { commit: "c1" }),
          roundRun("cheap"),
        ]);
        const world = new World(task);
        const [lap, review, round] = world.tasks.get(task.id)!.runs;

        const replaced = `author run ${round!.id} replaced it`;
        expect(yield* logForRun(world, task.id, lap!.id, "still here")).toContain(
          `ignored the log note from run ${lap!.id}: ${replaced}`,
        );
        expect(yield* exitForRun(world, task.id, "done", lap!.id)).toEqual({
          _tag: "Fenced",
          line: `foreman: ignored the exit from run ${lap!.id}: ${replaced}`,
        });
        expect(world.logs.map(([, text]) => text)).not.toContain("still here");

        expect(yield* logForRun(world, task.id, round!.id, "fixed the finding")).toBeUndefined();
        expect(world.logs).toContainEqual([task.id, "fixed the finding"]);
        expect(yield* exitForRun(world, task.id, "done", round!.id)).toMatchObject({
          _tag: "Named",
        });
        const after = world.tasks.get(task.id)!.runs;
        expect(Option.getOrUndefined(after.find((run) => run.id === round!.id)!.ending)).toBe(
          "done",
        );
        expect(after.find((run) => run.id === review!.id)).toMatchObject({
          open: true,
          ending: Option.none(),
        });
      }),
  );

  // The command reads the task, then the world and git, then writes. Another
  // process requeues the task in between: the write is for the run that was
  // read, so the run that replaced it takes nothing.
  it.live(
    "an exit whose run was replaced after the command read it leaves only an audit line",
    () =>
      Effect.gen(function* () {
        const task = item("ts-raced-exit", "open", []);
        const world = new World(task);
        yield* tick(world);
        const stale = world.tasks.get(task.id)!.runs.find((run) => run.open)!;

        world.duringRosterRead = () => requeueAndReplace(world, task.id);
        const line = `foreman: ignored the exit from run ${stale.id}: author run ${stale.id + 1} replaced it`;
        expect(yield* exitForRun(world, task.id, "done", stale.id)).toEqual({
          _tag: "Fenced",
          line,
        });
        const [old, replacement] = world.tasks.get(task.id)!.runs;
        expect(Option.getOrUndefined(old!.ending)).toBe("released");
        expect(replacement).toMatchObject({ id: stale.id + 1, open: true, ending: Option.none() });
        expect(world.rows.some((row) => row.exit !== undefined)).toBe(false);
        expect(world.logs.filter(([, text]) => text.includes("ignored"))).toEqual([
          [task.id, line],
        ]);
      }),
  );

  it.live(
    "an exit that names no run, whose open run was replaced after the read, finds no run",
    () =>
      Effect.gen(function* () {
        const task = item("ts-raced-unnamed", "open", []);
        const world = new World(task);
        yield* tick(world);
        world.duringRosterRead = () => requeueAndReplace(world, task.id);

        expect(yield* exit(world, task.id, "done", "author")).toEqual({ _tag: "NoRun" });
        expect(Option.isNone(world.tasks.get(task.id)!.runs.at(-1)!.ending)).toBe(true);
      }),
  );

  it.live("a requeued author's log note fails and leaves only an audit line", () =>
    Effect.gen(function* () {
      const task = item("ts-requeued-note", "open", [], "test", [
        authorRun("cheap", { ending: "released", open: false }),
      ]);
      const world = new World(task);
      const author = world.tasks.get(task.id)!.runs[0]!;

      expect(yield* logForRun(world, task.id, author.id, "still working")).toContain(
        `ignored the log note from run ${author.id}: it ended released`,
      );
      expect(world.logs).toEqual([
        [task.id, `foreman: ignored the log note from run ${author.id}: it ended released`],
      ]);
    }),
  );
});

describe("Dispatcher tick: idle fleet", () => {
  /** Settings that count idleness at once, so each tick publishes it. */
  const instant = (world: World) =>
    layerFor(
      world,
      Layer.merge(
        Layer.succeed(Settings, { ...testSettings(), idleGrace: 0 }),
        registryOf([testRung("cheap")], [testReviewer("cheap")]),
      ),
    );

  const idleAfterTick = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.tick.pipe(
        Effect.andThen(dispatcher.tick),
        Effect.andThen(SubscriptionRef.get(dispatcher.state)),
      ),
    )
      .pipe(Effect.provide(instant(world)))
      .pipe(Effect.map((state) => state.idle?.why));

  /**
   * The idleness the first tick's reading publishes. Settle runs after the
   * reading and may move the world it read — a stale review returns to its
   * author within the same tick — so a held review is visible here alone.
   */
  const idleAfterFirstTick = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    )
      .pipe(Effect.provide(instant(world)))
      .pipe(Effect.map((state) => state.idle?.why));

  it.live("an agent at its prompt still holds a fleet slot", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const task = item("ts-settled", "in_progress", []);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      expect(yield* idleAfterFirstTick(world)).toBeUndefined();

      world.workers.clear();
      expect(yield* idleAfterFirstTick(world)).toEqual({ _tag: "QueueEmpty" });
    }),
  );

  it.live("a queue entry whose task is parked is nothing startable, not queue empty", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ts-parked"] });
      const world = new World({ ...item("ts-parked", "open", []), parked: "waits for a person" });
      expect(yield* idleAfterTick(world)).toEqual({ _tag: "NothingStartable", queued: 1 });
    }),
  );

  it.live("a review held by a stale branch is nothing startable, not queue empty", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const task = item("ts-stale", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        tip: "c1",
        merged: false,
        empty: false,
        stale: { paths: ["bun.lock"], modifyDelete: false },
      });
      // The hold lasts the reading: settle then returns the task to its author
      // to merge the trunk, and with no queue entry the empty queue is the
      // honest reading that follows.
      expect(yield* idleAfterFirstTick(world)).toEqual({ _tag: "NothingStartable", queued: 1 });
      expect(yield* idleAfterTick(world)).toEqual({ _tag: "QueueEmpty" });
    }),
  );

  it.live("a queued task under way counts once, not also as an entry nothing answers", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ts-stale"] });
      const task = item("ts-stale", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        tip: "c1",
        merged: false,
        empty: false,
        stale: { paths: ["bun.lock"], modifyDelete: false },
      });
      expect(yield* idleAfterFirstTick(world)).toEqual({ _tag: "NothingStartable", queued: 1 });
      // The queue entry sends the returned task back to its author, whose
      // catch-up run holds the slot: the fleet is not idle again.
      expect(yield* idleAfterTick(world)).toBeUndefined();
      expect(world.spawned).toContainEqual(["ts-stale", "author"]);
    }),
  );

  it.live("publishes one empty-queue row when the ten-minute grace expires", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const path = join(policies, `idle-${written}.json`);
      const world = new World();
      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          const tickAndPublish = Effect.gen(function* () {
            yield* dispatcher.tick;
            const state = yield* SubscriptionRef.get(dispatcher.state);
            yield* writePublished(path, publishedOf(state, Option.some({ state: "running" })));
            const reading = yield* lastPublished(path);
            return reading.rows.filter((row) => row.view === "attention" && row.key === "idle");
          });
          yield* TestClock.setTime(now.getTime());
          expect(yield* tickAndPublish).toEqual([]);
          yield* TestClock.adjust(Duration.minutes(9));
          expect(yield* tickAndPublish).toEqual([]);
          yield* TestClock.adjust(Duration.minutes(1));
          expect(yield* tickAndPublish).toMatchObject([{ label: "fleet idle  queue empty" }]);
          expect(yield* tickAndPublish).toHaveLength(1);
        }),
      ).pipe(Effect.provide(Layer.merge(layerFor(world), TestClock.layer())));
    }),
  );

  it.live("a red-target fix does not answer a separate parked entry", () =>
    Effect.gen(function* () {
      usePolicy({
        slots: 1,
        fallback: 0,
        queue: ["ts-parked"],
        projects: { test: { paused: true } },
      });
      const world = new World(
        { ...item("ts-parked", "open", []), parked: "waits for a person" },
        item("ts-red", "open", [RED_TARGET_LABEL]),
      );
      expect(yield* idleAfterFirstTick(world)).toEqual({ _tag: "NothingStartable", queued: 2 });
    }),
  );

  it.live("names only resets of seats that can start the queued task", () =>
    Effect.gen(function* () {
      const cheap = testRung("cheap", { harness: "opencode", model: "openai/gpt" });
      const dear = testRung("dear", { level: 1, harness: "opencode", model: "anthropic/claude" });
      const dearReset = new Date(now.getTime() + 2 * 3_600_000);
      const world = new World({ ...item("ts-quota", "open", []), charges: [charged(cheap.name)] });
      const seats = Layer.merge(
        Layer.succeed(Settings, { ...testSettings(), idleGrace: 0 }),
        registryOf([cheap, dear], []),
      );
      const read = (paused: boolean, unknownReset: boolean) => {
        usePolicy({ slots: 1, fallback: 0, queue: ["ts-quota"], projects: { test: { paused } } });
        const quota = Layer.succeed(Quota, {
          usage: (spends: Spends) => {
            const account = spendsName(spends);
            const isDear = account === spendsName(dear.spends);
            return Effect.succeed({
              account,
              plan: undefined,
              allowances: [
                {
                  window: "weekly",
                  usedPercent: 100,
                  resetsAt: isDear ? dearReset : new Date(now.getTime() + 3_600_000),
                },
                ...(isDear && unknownReset
                  ? [{ window: "monthly", usedPercent: 100, resetsAt: undefined }]
                  : []),
              ],
            });
          },
        });
        return Dispatcher.use((dispatcher) =>
          dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
        )
          .pipe(Effect.provide(layerFor(world, seats, Paths.layer, Signals.silent, quota)))
          .pipe(Effect.map((state) => state.idle?.why));
      };
      expect(yield* read(false, false)).toEqual({ _tag: "AllOnBreak", freesAt: dearReset });
      expect(yield* read(false, true)).toEqual({ _tag: "AllOnBreak", freesAt: undefined });
      expect(yield* read(true, false)).toEqual({ _tag: "NothingStartable", queued: 1 });
    }),
  );
});

describe("Dispatcher tick", () => {
  it.live("waiting reviews name the missing target, conflict or worker taking the last slot", () =>
    Effect.gen(function* () {
      const tasks = ["missing", "stale", "waiting"].map((id) =>
        item(id, "in_progress", [], "test", [authorDone("cheap")]),
      );
      const world = new World(...tasks, item("manual", "in_progress", []));
      for (const { id } of tasks) {
        const branch = `foreman/${id}`;
        world.branches.set(branch, {
          branch,
          tip: "c1",
          merged: false,
          empty: false,
          stale: id === "stale" ? { paths: ["bun.lock"], modifyDelete: false } : undefined,
          ...(id === "missing" ? { targetError: "base branch is missing" } : {}),
        });
      }
      world.workers.set("manual", { ...worker("manual", "author", "working"), owner: "hand" });
      const state = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layerFor(world)));
      const detail = (id: string) =>
        rowsForView("review", state).find((row) => row.key === id)?.detail;
      expect(detail("missing")).toContain("base branch is missing");
      expect(detail("stale")).toContain("bun.lock");
      expect(detail("waiting")).toContain("no free slot");
      expect(detail("waiting")).toContain("manual");
      world.workers.clear();
      yield* tick(world);
      expect(world.spawned).toEqual([["waiting", "review"]]);
    }),
  );

  it.live(
    "a twice-failed open is a decision row with the error, and taskRetry from a fresh dispatcher clears it",
    () =>
      Effect.gen(function* () {
        const task = item("ts-failed", "open", [], "test");
        const world = new World(task);
        world.openFails.add(task.id);
        // Serve's dispatcher fails the open twice and must not try a third time.
        const held = yield* Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          return yield* SubscriptionRef.get(dispatcher.state);
        }).pipe(Effect.provide(layerFor(world)));
        expect(world.openTries.filter((id) => id === task.id)).toHaveLength(2);
        world.openFails.clear();
        // `foreman retry` and the dashboard's button run this verb in a fresh dispatcher.
        yield* taskRetry({ id: task.id }).pipe(Effect.provide(layerFor(world)));
        const after = yield* Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* dispatcher.tick;
          return yield* SubscriptionRef.get(dispatcher.state);
        }).pipe(Effect.provide(layerFor(world)));
        const decision = rowsForView("attention", held).find((row) => row.key === task.id);
        expect(decision?.detail).toContain("worktree-setup failed");
        expect(decision?.detail).toContain("retry the task");
        // Retry is the one answer: release and intervene leave the run of failures standing.
        expect(actionsFor("decisions", decision)).toEqual(["retry"]);

        // `foreman status` builds a dispatcher of its own, whose tally is empty:
        // while serve runs it must print serve's published reading instead.
        const root = mkdtempSync(join(tmpdir(), "foreman-status-"));
        const statePath = join(root, "state.json");
        writeFileSync(
          statePath,
          JSON.stringify(publishedOf(held, Option.some({ state: "running" }))),
        );
        const ownReading = publishedOf(EMPTY_FLEET, Option.none());
        const shown = yield* Effect.scoped(
          holdLock(lockPath(statePath)).pipe(
            Effect.andThen(statusReading(statePath, Effect.succeed(ownReading))),
          ),
        ).pipe(Effect.provide(BunServices.layer));
        // Without that lock held, serve is not running: the process's own reading stands.
        const alone = yield* statusReading(statePath, Effect.succeed(ownReading)).pipe(
          Effect.provide(BunServices.layer),
        );
        rmSync(root, { recursive: true, force: true });
        const row = shown.rows.find(
          (candidate) =>
            candidate.key === task.id && candidate.detail?.includes("worktree-setup failed"),
        );
        expect(row?.detail).toContain("worktree-setup failed");
        expect(row?.actions).toEqual(["retry"]);
        expect(shown.dispatcher).toEqual({ state: "running" });
        expect(alone).toEqual(ownReading);

        // Retry ends the tally in the task's log, so the task is offered again
        // and no later dispatcher holds it.
        expect(world.logs.map(([, text]) => text)).toContain(FAILURE_CLEARED_LINE);
        expect(world.openTries.filter((id) => id === task.id).length).toBeGreaterThan(2);
        expect(rowsForView("attention", after).find((row) => row.key === task.id)).toBeUndefined();
        // The task never had an author, so the retry charged no rung and closed
        // no run as vanished.
        const retried = world.tasks.get(task.id)!;
        expect(retried.charges).toEqual([]);
        expect(
          retried.runs.filter((run) => Option.getOrUndefined(run.ending) === "vanished"),
        ).toEqual([]);
      }),
  );

  it.live("an open that fails with different text each try is held at the cap", () =>
    Effect.gen(function* () {
      const task = item("ts-varying", "open", [], "test");
      const world = new World(task);
      world.openFails.add(task.id);
      world.openFailsVarying.add(task.id);
      const held = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        for (let tick = 0; tick < FAILURE_CAP + 3; tick++) yield* dispatcher.tick;
        return yield* SubscriptionRef.get(dispatcher.state);
      }).pipe(Effect.provide(layerFor(world)));
      const tries = world.openTries.filter((id) => id === task.id);
      expect(tries).toHaveLength(FAILURE_CAP);
      expect(
        world.logs.filter(([id, text]) => id === task.id && text.startsWith(FAILURE_LINE)),
      ).toHaveLength(FAILURE_CAP);
      const decision = rowsForView("attention", held).find((row) => row.key === task.id);
      expect(decision?.detail).toContain(`/tmp/wt-${world.openTries.length}`);
      expect(actionsFor("decisions", decision)).toEqual(["retry"]);
    }),
  );

  it.live("kills a live attempt, logs the reason, and requeues without climbing", () =>
    Effect.gen(function* () {
      const task = item("ts-kill", "in_progress", [], "test", [
        stoppedRun("cheap"),
        authorRun("cheap"),
      ]);
      const world = new World(task);
      const live = worker(task.id, "author", "working");
      world.workers.set(task.id, live);

      yield* Effect.exit(
        Dispatcher.use((dispatcher) =>
          dispatcher.kill({ task, worker: live }, Option.some("tests caught the wrong path")),
        ).pipe(Effect.provide(layerFor(world))),
      );

      expect(world.stopped).toEqual([[task.id, "author"]]);
      expect(world.closed).toEqual([task.id]);
      expect(world.tasks.get(task.id)?.status).toBe("open");
      expect(world.tasks.get(task.id)?.labels).toEqual([]);
      expect(world.tasks.get(task.id)?.charges).toEqual([]);
      expect(attemptsOf(world.tasks.get(task.id)!, ["cheap"])).toBe(1);
      expect(world.logs).toEqual([
        [task.id, "foreman: operator killed this attempt: tests caught the wrong path"],
      ]);
    }),
  );

  it.live("writes the bare kill note and refills the freed slot", () =>
    Effect.gen(function* () {
      const task = item("ts-kill-default", "in_progress", [], "test", [
        stoppedRun("cheap"),
        authorDone("cheap"),
      ]);
      const world = new World(task);
      const live = worker(task.id, "review", "blocked");
      world.workers.set(task.id, live);

      yield* Effect.exit(
        Dispatcher.use((dispatcher) => dispatcher.kill({ task, worker: live }, Option.none())).pipe(
          Effect.provide(layerFor(world)),
        ),
      );
      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.tasks.get(task.id)?.labels).toEqual([]);
      expect(world.tasks.get(task.id)?.charges).toEqual([]);
      expect(attemptsOf(world.tasks.get(task.id)!, ["cheap"])).toBe(1);
      expect(world.logs).toContainEqual([task.id, "foreman: operator killed this attempt"]);
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live("settles an author handoff without climbing", () =>
    Effect.gen(function* () {
      const task = item("ts-author", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.labels).toEqual([]);
      expect(world.tasks.get(task.id)?.charges).toEqual([]);
      expect(reviewerOf(world, task.id)).toBe("cheap");
      expect(world.spawned).toEqual([[task.id, "review"]]);
    }),
  );

  it.live("never stops a hand-started author whose turn ended", () =>
    Effect.gen(function* () {
      const task = item("ts-hand", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, { ...worker(task.id, "author", "settled"), owner: "hand" });
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.stopped).toEqual([]);
      expect(world.closed).toEqual([]);
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.tasks.get(task.id)?.labels).toEqual([]);
    }),
  );

  it.live("allows a settled role to receive the next dispatch", () =>
    Effect.gen(function* () {
      const task = item("ts-settled", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.spawned).toContainEqual([task.id, "review"]);
    }),
  );

  it.live("counts vanished authors toward their rung limit", () =>
    Effect.gen(function* () {
      for (const [id, branch] of [
        ["ts-vanished-empty", undefined],
        [
          "ts-vanished-with-work",
          {
            branch: "foreman/ts-vanished-with-work",
            merged: false,
            empty: false,
            stale: undefined,
            tip: "c1",
          },
        ],
      ] as const) {
        const task = item(id, "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        const vanished = { ...worker(task.id, "author", "gone"), repository: "/build/test" };
        world.workers.set(task.id, vanished);
        if (branch) world.branches.set(branch.branch, branch);

        yield* tick(world);
        expect(attemptsOf(world.tasks.get(task.id)!, ["cheap"])).toBe(1);

        world.workers.set(task.id, vanished);
        yield* tick(world);

        expect(failuresOf(world.tasks.get(task.id)!)).toContain("cheap");
      }
    }),
  );

  it.live("a vanished author's run closes with the commits it wrote", () =>
    Effect.gen(function* () {
      const task = item("ts-vanished-range", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.branchCommits = [{ commit: "c1", patchId: "p1" }];
      world.workers.set(task.id, {
        ...worker(task.id, "author", "gone"),
        repository: "/build/test",
      });
      world.branches.set("foreman/ts-vanished-range", {
        branch: "foreman/ts-vanished-range",
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      const closing = world.rows.find((row) => row.close?.author === "vanished");
      expect(closing?.close?.range).toEqual({
        forkPoint: "base",
        commits: [{ commit: "c1", patchId: "p1" }],
      });
    }),
  );

  it.live("sweeps a merged branch only after its task leaves the pipeline", () =>
    Effect.gen(function* () {
      const swept = item("ts-swept", "canceled", []);
      const kept = item("ts-kept", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(swept, kept);
      world.branches.set("foreman/ts-swept", {
        branch: "foreman/ts-swept",
        merged: true,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.branches.set("foreman/ts-kept", {
        branch: "foreman/ts-kept",
        merged: true,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.branches.has("foreman/ts-swept")).toBe(false);
      expect(world.branches.has("foreman/ts-kept")).toBe(true);
      expect(world.removed).toEqual(["foreman/ts-swept"]);
    }),
  );

  it.live("removes the detached worktree of a closed task and keeps a live task's", () =>
    Effect.gen(function* () {
      const folder = dirname(worktreeIn(resolve().worktrees, "/build/test", "any"));
      const world = new World(
        item("ts-closed", "done", []),
        item("ts-live", "in_progress", [], "test", [authorDone("cheap")]),
      );
      const earlier = legacyWorktreeFolder(resolve().checkouts, "test");
      world.detached.push(
        `${folder}/foreman-ts-closed`,
        `${folder}/foreman-ts-live`,
        `${folder}/herdr-own`,
        `${earlier}/ts-closed`,
        `${earlier}/ts-live`,
      );

      yield* tick(world);

      expect(world.removedDetached).toEqual([
        `${folder}/foreman-ts-closed`,
        `${earlier}/ts-closed`,
      ]);
    }),
  );

  it.live("removes the temp folder of a closed task and keeps a live task's", () =>
    Effect.gen(function* () {
      const closed = scratchIn(resolve().checkouts, "ts-closed");
      const live = scratchIn(resolve().checkouts, "ts-live");
      mkdirSync(closed, { recursive: true });
      mkdirSync(live, { recursive: true });
      const world = new World(
        item("ts-closed", "done", []),
        item("ts-live", "in_progress", [], "test", [authorDone("cheap")]),
      );

      yield* tick(world);

      expect(existsSync(closed)).toBe(false);
      expect(existsSync(live)).toBe(true);
      rmSync(live, { recursive: true });
    }),
  );

  it.live("keeps a merged branch whose task the store reports live, though no list holds it", () =>
    Effect.gen(function* () {
      // A dispatch from another process lands between the claimed and ready
      // reads: the task is in neither list, and its fresh branch is empty,
      // which counts as merged. The store, asked at delete time, says live.
      const racing = item("ts-racing", "in_progress", []);
      const world = new World(racing);
      world.records.claimedEverywhere = Effect.succeed([]);
      world.records.claimed = () => Effect.succeed([]);
      world.branches.set("foreman/ts-racing", {
        branch: "foreman/ts-racing",
        merged: true,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.removed).toEqual([]);
      expect(world.branches.has("foreman/ts-racing")).toBe(true);
    }),
  );

  it.live("keeps the branch of a merged workspace whose task was deleted", () =>
    Effect.gen(function* () {
      const world = new World();
      world.workers.set("ts-orphan", worker("ts-orphan", "author", "working"));
      world.branches.set("foreman/ts-orphan", {
        branch: "foreman/ts-orphan",
        merged: true,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.removed).toEqual([]);
      expect(world.branches.has("foreman/ts-orphan")).toBe(true);
    }),
  );

  it.live("closes the author run of a handoff when the reviewer is assigned", () =>
    Effect.gen(function* () {
      // The author named its exit; the pane is idle and settle has not yet
      // closed the run. Placement stands it ended at the author, settle closes
      // it, and the next reading places it at review waiting.
      const task = item("ts-empty", "in_progress", [], "test", [
        authorRun("cheap", { ending: "done", commit: "c1" }),
      ]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      // Tick 1 closes the run, tick 2 ends the spent author terminal (a live agent
      // holds its slot), tick 3 seats the reviewer in the freed slot.
      yield* tick(world);
      yield* tick(world);
      yield* tick(world);

      expect(world.tasks.get(task.id)?.runs).toMatchObject([
        { role: "author", open: false, ending: Option.some("done"), commit: Option.some("c1") },
        { role: "review", open: true, commit: Option.some("c1") },
      ]);
    }),
  );

  it.live("leaves the run of a live author open", () =>
    Effect.gen(function* () {
      const task = item("ts-live", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "working"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.runs).toMatchObject([{ open: true, ending: Option.none() }]);
    }),
  );

  it.live(
    "an author waiting for its review is ended at its handoff, though its review waits for a slot",
    () =>
      Effect.gen(function* () {
        // The one slot is busy with another author, so the review cannot start and
        // the handed-off author waits at its review gate.
        usePolicy({ slots: 1, fallback: 0 });
        const id = "ts-handed-off";
        const busy = "ts-busy";
        const world = new World(
          item(id, "in_progress", [], "test", [
            authorRun("cheap", { open: false, ending: "done", commit: "c1" }),
          ]),
          item(busy, "in_progress", [], "test", [authorRun("cheap")]),
        );
        world.workers.set(id, worker(id, "author", "settled"));
        world.workers.set(busy, worker(busy, "author", "working"));
        world.branches.set(`foreman/${id}`, {
          branch: `foreman/${id}`,
          merged: false,
          empty: false,
          stale: undefined,
          tip: "c1",
        });

        // Tick 1 closes the run at the handoff; tick 2 ends the spent terminal.
        yield* tick(world);
        yield* tick(world);

        expect(world.stopped).toEqual([[id, "author"]]);
        expect(world.spawned).toEqual([]);
      }),
  );

  it.live("returns a review handoff with no commit to the queue", () =>
    Effect.gen(function* () {
      const task = item("ts-empty", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live("does not settle an empty review handoff when branch refs are unreadable", () =>
    Effect.gen(function* () {
      const task = item("ts-branches-unreadable", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branchReadError = "cannot read refs";

      const state = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layerFor(world)));

      expect(state.held).toContainEqual({
        project: "test",
        reason: "unreadable",
        detail: "cannot read refs",
      });
      expect(
        rowsForView("attention", state).find((row) => row.column === "held" && row.key === "test")
          ?.detail,
      ).toBe("cannot read refs");
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.spawned).toEqual([]);
      expect(world.removed).toEqual([]);
    }),
  );

  it.live("reviews an empty branch whose author found the trunk already satisfies it", () =>
    Effect.gen(function* () {
      const task = item("ts-already-done", "in_progress", [], "test", [
        authorRun("cheap", { open: false, ending: "already-done" }),
      ]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.spawned).toEqual([[task.id, "review"]]);
    }),
  );

  it.live("closes an already-done task the reviewer approved, merging nothing", () =>
    Effect.gen(function* () {
      const task = item("ts-confirmed", "in_progress", [], "test", [
        authorRun("cheap", { open: false, ending: "already-done" }),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      // The trunk contains an empty branch by definition, which is the verdict a
      // confirmed claim lands on: nothing merged and nothing verified.
      world.landing = { _tag: "Present" };
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: true,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("done");
      expect(world.closed).toContain(task.id);
    }),
  );

  it.live("reviews an empty branch whose task's deliverable is a research report", () =>
    Effect.gen(function* () {
      const task = item("ts-research", "in_progress", ["research"], "test", [authorDone("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.spawned).toEqual([[task.id, "review"]]);
    }),
  );

  it.live("closes a research task the reviewer approved, merging nothing", () =>
    Effect.gen(function* () {
      const task = item("ts-research-confirmed", "in_progress", ["research"], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.landing = { _tag: "Present" };
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: true,
        empty: true,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("done");
      expect(world.closed).toContain(task.id);
    }),
  );

  it.live("holds a project out of both fill passes", () =>
    Effect.gen(function* () {
      const task = item("ts-held", "open", []);
      const world = new World(task);
      world.clean = "held";

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("open");
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("reserves the only slot for the focused thread", () =>
    Effect.gen(function* () {
      const focused = item("ts-focus", "open", ["focus"]);
      const spillover = item("ts-spillover", "open", []);
      const world = new World(focused, spillover);

      yield* tick(world);

      expect(world.spawned).toEqual([[focused.id, "author"]]);
      expect(world.tasks.get(spillover.id)?.status).toBe("open");
    }),
  );

  it.live("does not complete while focused ready work waits for a person", () =>
    Effect.gen(function* () {
      const focused = { ...item("ts-focus", "open", ["focus"]), parked: "waits for a person" };
      const world = new World(focused);

      yield* tick(world);

      expect(world.spawned).toEqual([]);
      expect(world.notifications).not.toContain("Focus complete");
    }),
  );

  it.live("lands an approved task without a worker", () =>
    Effect.gen(function* () {
      const task = item("ts-approved", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("done");
      expect(world.closed).toContain(task.id);
    }),
  );

  it.live("landing closes a kept papercut and opens the one the reviewer reverted", () =>
    Effect.gen(function* () {
      const task = item("ts-papercut", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const kept = item("ts-papercut-kept", "proposed", [
        "papercut",
        "fixed-in:ts-papercut",
        "fix:fix1",
      ]);
      const reverted = item("ts-papercut-reverted", "proposed", [
        "papercut",
        "fixed-in:ts-papercut",
        "fix:fix2",
      ]);
      const unnamed = item("ts-papercut-unnamed", "proposed", ["papercut", "fixed-in:ts-papercut"]);
      const absent = item("ts-papercut-absent", "proposed", [
        "papercut",
        "fixed-in:ts-papercut",
        "fix:fix3",
      ]);
      const world = new World(task, kept, reverted, unnamed, absent);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.ancestors.add("fix1..c1");
      world.ancestors.add("fix2..c1");
      world.reversed.add("fix2");
      // No fallback: the reverted papercut stays open instead of being
      // dispatched in the same tick that landed the work.
      usePolicy({ ...ALLOWED, fallback: 0 });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("done");
      expect(world.tasks.get(kept.id)?.status).toBe("done");
      expect(world.tasks.get(reverted.id)?.status).toBe("open");
      expect(world.logs).toContainEqual([
        reverted.id,
        expect.stringContaining("the reviewer reverted its fix fix2"),
      ]);
      // A papercut whose fix landing cannot find in the work is open too.
      expect(world.tasks.get(unnamed.id)?.status).toBe("open");
      expect(world.tasks.get(absent.id)?.status).toBe("open");
    }),
  );

  it.live("a commit after the approval voids it: nothing lands", () =>
    Effect.gen(function* () {
      const task = item("ts-voided", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1" }),
      ]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "review", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c2",
      });

      // The first tick ends the settled review terminal that held the slot.
      yield* tick(world);
      yield* tick(world);

      expect(world.merged).toEqual([]);
      // The approval covered c1; the next reviewer reads c2.
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.spawned).toEqual([[task.id, "review"]]);
      expect(world.tasks.get(task.id)?.runs.at(-1)).toMatchObject({
        role: "review",
        open: true,
        commit: Option.some("c2"),
      });
    }),
  );

  it.live("land refuses a tip that moved after it was observed", () =>
    Effect.gen(function* () {
      const task = item("ts-moved", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1" }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.movedTips.set(`foreman/${task.id}`, "c2");

      yield* tick(world);

      expect(world.merged).toEqual([]);
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
    }),
  );

  it.live("a held landing says why in the reading, and says nothing once it lands", () =>
    Effect.gen(function* () {
      const task = item("ts-stuck", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      // The reading is taken before the landing step, so each shows the last tick's attempt.
      const { held, status, landed } = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        world.landing = {
          _tag: "Held",
          detail: "untracked working tree files would be overwritten by merge",
        } satisfies Landing;
        yield* dispatcher.tick;
        yield* dispatcher.tick;
        const held = yield* SubscriptionRef.get(dispatcher.state);
        world.landing = { _tag: "Merged", commit: "m1", base: "t0", verified: false };
        yield* dispatcher.tick;
        const status = world.tasks.get(task.id)?.status;
        yield* dispatcher.tick;
        return { held, status, landed: yield* SubscriptionRef.get(dispatcher.state) };
      }).pipe(Effect.provide(layerFor(world)));

      expect(held.landingHolds.get(task.id)).toContain("would be overwritten by merge");
      expect(status).toBe("done");
      expect(landed.landingHolds.has(task.id)).toBe(false);
    }),
  );

  // The landing target's branch, as `trunkBranch` names it in this world.
  const TRUNK = "main";
  const approvedAt = (id: string, commit: string, labels: ReadonlyArray<string> = []) =>
    item(id, "in_progress", labels, "test", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit, open: false }),
    ]);
  const withBranches = (world: World, tips: ReadonlyArray<[string, string]>) => {
    for (const [id, tip] of tips) {
      world.branches.set(`foreman/${id}`, {
        branch: `foreman/${id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip,
      });
    }
  };
  it.live("protected approval resumes landing and a changed patch holds again", () =>
    Effect.gen(function* () {
      const id = "ts-protected";
      const world = new World(approvedAt(id, "c1"));
      withBranches(world, [[id, "c1"]]);
      world.protectedPatch = "diff --git a/protected.ts b/protected.ts\n+first";
      world.landing = { _tag: "Merged", commit: "m1", base: "base", verified: false };

      const decide = (decision: "approve" | "return", hold: string) =>
        Dispatcher.use((dispatcher) => dispatcher.decideProtection(id, decision, hold)).pipe(
          Effect.provide(layerFor(world)),
        );

      yield* tick(world);
      const first = protectedHoldOf(world.tasks.get(id)?.parked)!;
      expect(first.tip).toBe("c1");
      expect(world.tasks.get(id)?.status).toBe("open");
      expect(world.logs.some(([, line]) => line.includes("+first"))).toBe(true);
      expect(world.merged).toEqual([]);

      for (const role of ["worker", "checkup"] as const) {
        world.callerRole = role;
        expect((yield* Effect.flip(decide("approve", first.id))).message).toMatch(
          "only the operator",
        );
      }
      world.callerRole = "operator";
      yield* decide("approve", first.id);
      expect(world.tasks.get(id)?.status).toBe("in_progress");
      expect(world.tasks.get(id)?.parked).toBeUndefined();

      world.protectedPatch = "diff --git a/protected.ts b/protected.ts\n+changed";
      yield* tick(world);
      const second = protectedHoldOf(world.tasks.get(id)?.parked)!;
      expect(second.id).not.toBe(first.id);
      expect(world.merged).toEqual([]);
      expect((yield* Effect.flip(decide("approve", first.id))).message).toMatch("the hold changed");

      yield* decide("approve", second.id);
      yield* tick(world);
      expect(world.merged).toEqual(["c1"]);
      expect(world.tasks.get(id)?.status).toBe("done");
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("returning a protected hold sends its branch back to an author", () =>
    Effect.gen(function* () {
      const id = "ts-protected-return";
      const world = new World(approvedAt(id, "c1"));
      withBranches(world, [[id, "c1"]]);
      world.protectedPatch = "+protected";
      yield* tick(world);
      const hold = protectedHoldOf(world.tasks.get(id)?.parked)!;
      yield* Dispatcher.use((dispatcher) =>
        dispatcher.decideProtection(id, "return", hold.id),
      ).pipe(Effect.provide(layerFor(world)));
      expect(world.tasks.get(id)?.status).toBe("open");
      expect(world.tasks.get(id)?.parked).toBeUndefined();
      yield* tick(world);
      expect(world.spawned).toContainEqual([id, "author"]);
      expect(world.merged).toEqual([]);
    }),
  );

  const redAt = (base: string, output = "broken: heavy-queue.test.ts"): Landing => ({
    _tag: "Red",
    base,
    target: output,
    merged: `${output}\nbroken: merged-only.test.ts`,
  });

  it.live("a red target remains visible while its next proof waits", () =>
    Effect.gen(function* () {
      const task = approvedAt("ts-on-red", "c1");
      const world = new World(task);
      withBranches(world, [[task.id, "c1"]]);
      world.movedTips.set(TRUNK, "t1");
      world.landing = redAt("t1");
      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          for (let i = 0; i < 4; i++) {
            world.proofGate = yield* Deferred.make<void>();
            yield* dispatcher.tick;
            const reading = yield* SubscriptionRef.get(dispatcher.state);
            expect(reading.landingHolds.get(task.id)).toContain(
              "fails its verification on its own",
            );
            yield* Deferred.succeed(world.proofGate, undefined);
          }
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a proof running on a target that moved off the red tip is a step, not a hold", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const task = approvedAt("ts-on-red", "c1");
      const world = new World(task);
      withBranches(world, [[task.id, "c1"]]);
      world.movedTips.set(TRUNK, "t1");
      world.landing = redAt("t1");
      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          const proofsWhileRed = world.proofRuns;
          world.movedTips.set(TRUNK, "t2");
          world.landing = { _tag: "Merged", commit: "m1", base: "t0", verified: true };
          world.proofGate = yield* Deferred.make<void>();
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          const reading = yield* SubscriptionRef.get(dispatcher.state);
          expect(world.proofRuns).toBe(proofsWhileRed + 1);
          expect(reading.landingHolds.has(task.id)).toBe(false);
          expect(reading.steps.get(task.id)?._tag).toBe("Moves");
          yield* Deferred.succeed(world.proofGate, undefined);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  // A red target holds every landing without blaming the branch, surfaces the
  // target in attention, files one fix task, and is not proved again until the
  // target moves: the redness is a fact about one commit of the target.
  it.live("a red target holds, files one fix task, and is not proved again until it moves", () =>
    Effect.gen(function* () {
      const first = approvedAt("ts-on-red", "c1");
      const second = approvedAt("ts-also-red", "c2");
      const world = new World(first, second);
      withBranches(world, [
        [first.id, "c1"],
        [second.id, "c2"],
      ]);
      world.movedTips.set(TRUNK, "t1");
      world.landing = redAt("t1");
      const { resting, cleared, proofsWhileRed, statuses } = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        yield* dispatcher.tick;
        yield* dispatcher.tick;
        const resting = yield* SubscriptionRef.get(dispatcher.state);
        const proofsWhileRed = world.proofRuns;
        // The target moves and reads green: the held landings are proved again and land.
        world.movedTips.set(TRUNK, "t2");
        world.landing = {
          _tag: "Merged",
          commit: "m1",
          base: "t0",
          verified: true,
        } satisfies Landing;
        yield* dispatcher.tick;
        const statuses = [first, second].map((task) => world.tasks.get(task.id)?.status);
        yield* dispatcher.tick;
        return {
          resting,
          cleared: yield* SubscriptionRef.get(dispatcher.state),
          proofsWhileRed,
          statuses,
        };
      }).pipe(Effect.provide(layerFor(world)));

      // One proof learned the target is red at t1; three ticks did not prove again.
      expect(proofsWhileRed).toBe(1);
      expect(resting.targetRed.get("test")).toBe("broken: heavy-queue.test.ts");
      for (const task of [first, second]) {
        expect(resting.landingHolds.get(task.id)).toContain("fails its verification on its own");
      }
      // Neither branch is blamed: no task went back to the queue.
      expect(world.rows.some((row) => JSON.stringify(row).includes("Broke"))).toBe(false);
      expect(world.writes.filter((write) => write === "tracker.add")).toHaveLength(1);
      const fix = [...world.tasks.values()].find((task) => task.labels.includes(RED_TARGET_LABEL));
      expect(fix).toMatchObject({
        project: "test",
        title: "make test green",
        labels: [RED_TARGET_LABEL],
      });
      expect(statuses).toEqual(["done", "done"]);
      expect(cleared.targetRed.has("test")).toBe(false);
    }),
  );

  // The red record spares a run only while the request to fix it is out. A
  // fix task that completes with the target unmoved (its author found the
  // target green) or is canceled leaves the record possibly stale, so the
  // held landing is proved again: it lands if the target is green, and a
  // target still red files the next fix task.
  it.live("a red record outlives no fix task: the held landing is proved again", () =>
    Effect.gen(function* () {
      const closeFix = (world: World, status: Item["status"]) => {
        const fix = [...world.tasks.values()].find((task) =>
          task.labels.includes(RED_TARGET_LABEL),
        );
        if (fix !== undefined) world.tasks.set(fix.id, { ...fix, status });
      };
      const run = (status: Item["status"], greenAfterFirst: boolean) =>
        Effect.gen(function* () {
          const held = approvedAt("ts-waits", "c1");
          const world = new World(held);
          withBranches(world, [[held.id, "c1"]]);
          world.movedTips.set(TRUNK, "t1");
          // `merged` holds the proofs made before this one.
          world.landing = () =>
            greenAfterFirst && world.merged.length > 0
              ? { _tag: "Merged", commit: "m1", base: "t0", verified: true }
              : redAt("t1");
          const heldStatus = yield* Effect.gen(function* () {
            const dispatcher = yield* Dispatcher;
            yield* dispatcher.tick;
            yield* dispatcher.tick;
            closeFix(world, status);
            yield* dispatcher.tick;
            const heldStatus = world.tasks.get(held.id)?.status;
            yield* dispatcher.tick;
            return heldStatus;
          }).pipe(Effect.provide(layerFor(world)));
          return { world, proofs: world.merged.length, heldStatus };
        });

      // Completed with the target green at the recorded tip: proved again, lands.
      const completed = yield* run("done", true);
      expect(completed.heldStatus).toBe("done");

      // Canceled with the target still red: proved again once, and the next fix
      // task is filed, which the landing then waits on without a run.
      const canceled = yield* run("canceled", false);
      expect(canceled.proofs).toBe(2);
      expect(canceled.world.writes.filter((write) => write === "tracker.add")).toHaveLength(2);
      expect(canceled.heldStatus).toBe("in_progress");
    }),
  );

  // A branch the target already contains has nothing to merge or prove, so a
  // red target does not hold it: it completes.
  it.live("a task with nothing to merge completes while the target is known red", () =>
    Effect.gen(function* () {
      const held = approvedAt("ts-waits", "c1");
      const present = approvedAt("ts-present", "p1");
      const world = new World(held);
      withBranches(world, [[held.id, "c1"]]);
      world.movedTips.set(TRUNK, "t1");
      world.landing = (commit) => (commit === "p1" ? { _tag: "Present" } : redAt("t1"));
      const status = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        // The first tick finds the target red; the contained branch comes after.
        yield* dispatcher.tick;
        world.tasks.set(present.id, present);
        withBranches(world, [[present.id, "p1"]]);
        yield* dispatcher.tick;
        return world.tasks.get(present.id)?.status;
      }).pipe(Effect.provide(layerFor(world)));

      expect(status).toBe("done");
      expect(world.tasks.get(held.id)?.status).toBe("in_progress");
    }),
  );

  // The fix task's job is the redness, so its merge is proved however red the
  // target is known to be, and a merged tree still red is its own failure.
  it.live(
    "a fix task whose merge is still red goes back to its author with the merged output",
    () =>
      Effect.gen(function* () {
        const held = approvedAt("ts-waits", "c1");
        const fix = approvedAt("ts-fix", "f1", [RED_TARGET_LABEL]);
        const world = new World(held, fix);
        withBranches(world, [
          [held.id, "c1"],
          [fix.id, "f1"],
        ]);
        world.movedTips.set(TRUNK, "t1");
        world.landing = redAt("t1");
        yield* Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* dispatcher.tick;
          yield* dispatcher.tick;
        }).pipe(Effect.provide(layerFor(world)));

        expect(world.merged).toContain("f1");
        expect(world.proofsStarted[0]).toBe("f1");
        const fixLog = world.logs
          .filter(([task]) => task === fix.id)
          .map(([, message]) => message)
          .join("\n");
        expect(fixLog).toContain("fails test's verification");
        expect(fixLog).toContain("broken: merged-only.test.ts");
        expect(world.tasks.get(held.id)?.status).toBe("in_progress");
        // The open fix task is the request for this red spell: nothing more is filed.
        expect(world.writes.filter((write) => write === "tracker.add")).toHaveLength(0);
      }),
  );

  // A fix that turns the target green lands through the red, takes the target
  // out of attention, and the landing it held is proved again and lands.
  it.live("a fix task that turns the target green lands and releases the held landing", () =>
    Effect.gen(function* () {
      const held = approvedAt("ts-waits", "c1");
      const fix = approvedAt("ts-fix", "f1", [RED_TARGET_LABEL]);
      const world = new World(held, fix);
      withBranches(world, [
        [held.id, "c1"],
        [fix.id, "f1"],
      ]);
      world.movedTips.set(TRUNK, "t1");
      world.landing = (commit) => {
        if (commit === "f1") {
          world.movedTips.set(TRUNK, "t2");
          return { _tag: "Merged", commit: "m1", base: "t0", verified: true };
        }
        return world.movedTips.get(TRUNK) === "t2"
          ? { _tag: "Merged", commit: "m1", base: "t0", verified: true }
          : redAt("t1");
      };
      const { state, statuses } = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        const statuses: Array<ReadonlyArray<string | undefined>> = [];
        for (let round = 0; round < 2; round += 1) {
          yield* dispatcher.tick;
          statuses.push([fix, held].map((task) => world.tasks.get(task.id)?.status));
        }
        yield* dispatcher.tick;
        return { state: yield* SubscriptionRef.get(dispatcher.state), statuses };
      }).pipe(Effect.provide(layerFor(world)));

      // The fix lands on the first tick; the landing it held, on the next.
      expect(statuses[0]).toEqual(["done", "in_progress"]);
      expect(world.proofsStarted[0]).toBe("f1");
      expect(statuses[1]?.[1]).toBe("done");
      expect(state.targetRed.has("test")).toBe(false);
    }),
  );

  it.live(
    "a held landing's reason goes when the task leaves the landing, and does not return with it",
    () =>
      Effect.gen(function* () {
        const approvedAt = (commit: string) =>
          reviewRun("cheap", { ending: "approved", commit, open: false });
        const task = item("ts-left", "in_progress", [], "test", [
          authorDone("cheap"),
          approvedAt("c1"),
        ]);
        const world = new World(task);
        const tipAt = (tip: string) =>
          world.branches.set(`foreman/${task.id}`, {
            branch: `foreman/${task.id}`,
            merged: false,
            empty: false,
            stale: undefined,
            tip,
          });
        tipAt("c1");
        world.landing = { _tag: "Held", detail: "untracked files" } satisfies Landing;
        const { held, left, back } = yield* Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          const held = yield* SubscriptionRef.get(dispatcher.state);
          // A new commit voids the approval: the task goes back to review.
          tipAt("c2");
          yield* dispatcher.tick;
          const left = yield* SubscriptionRef.get(dispatcher.state);
          // Approved again at the new tip, it waits at the landing before any new attempt.
          world.tasks.set(
            task.id,
            item(task.id, "in_progress", [], "test", [
              authorDone("cheap"),
              approvedAt("c1"),
              approvedAt("c2"),
            ]),
          );
          world.workers.set(task.id, worker(task.id, "review", "settled"));
          yield* dispatcher.tick;
          return { held, left, back: yield* SubscriptionRef.get(dispatcher.state) };
        }).pipe(Effect.provide(layerFor(world)));
        const detail = (state: FleetState) =>
          rowsForView("review", state).find((row) => row.key === task.id)?.detail;

        expect(detail(held)).toContain("landing held: untracked files");
        expect(left.landingHolds.has(task.id)).toBe(false);
        expect(detail(left)).toContain("at review");
        expect(detail(left)).not.toContain("landing held");
        expect(detail(back)).toContain("at land");
        expect(back.landingHolds.has(task.id)).toBe(false);
      }),
  );

  it.live("a held landing's reason goes when the task is closed by hand", () =>
    Effect.gen(function* () {
      const task = item("ts-closed", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.landing = { _tag: "Held", detail: "untracked files" } satisfies Landing;
      const { held, closed } = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        yield* dispatcher.tick;
        const held = yield* SubscriptionRef.get(dispatcher.state);
        world.tasks.set(task.id, { ...world.tasks.get(task.id)!, status: "done" });
        yield* dispatcher.tick;
        return { held, closed: yield* SubscriptionRef.get(dispatcher.state) };
      }).pipe(Effect.provide(layerFor(world)));

      expect(held.landingHolds.get(task.id)).toBe("untracked files");
      expect(closed.landingHolds.has(task.id)).toBe(false);
    }),
  );

  it.live("a landing merges the approved commit and closes the lap's runs", () =>
    Effect.gen(function* () {
      // The landing takes the task's terminals down, so no later settle sees
      // them: the runs must be closed here or never.
      const task = item("ts-landed", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "review", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);

      expect(world.tasks.get(task.id)?.status).toBe("done");
      expect(world.mergeMessages).toEqual([`Merge foreman/${task.id}: ${task.title}`]);
      expect(world.merged).toEqual(["c1"]);
      expect(world.tasks.get(task.id)?.runs.some((run) => run.open)).toBe(false);
    }),
  );

  it.live("a rejected landing returns the task, and the next author runs at the same rung", () =>
    Effect.gen(function* () {
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES.checkout } }),
      );
      const task = item("ts-conflict", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.landing = { _tag: "Rejected", detail: "CONFLICT (content): src/a.ts" };
      world.workers.set(task.id, worker(task.id, "review", "settled"));

      yield* tick(world);

      expect(world.tasks.get(task.id)?.runs.at(-1)?.rung).toEqual(Option.some("cheap"));
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
    }),
  );

  describe("a review whose branch the trunk overtook", () => {
    const stale = (world: World, task: Item) =>
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: { paths: ["src/a.ts"], modifyDelete: false },
        tip: "c1",
      });
    const overtaken = (id: string, runs: ReadonlyArray<Run>) => {
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES.checkout } }),
      );
      const task = item(id, "in_progress", [], "test", runs);
      const world = new World(task);
      stale(world, task);
      return { task, world };
    };
    for (const state of ["settled", "working"] as const) {
      it.live(`goes back to its author, with its ${state} reviewer ended and nobody parked`, () =>
        Effect.gen(function* () {
          const { task, world } = overtaken("ts-stale", [
            authorDone("cheap", "c1"),
            reviewRun("cheap"),
          ]);
          world.workers.set(task.id, worker(task.id, "review", state));

          yield* tick(world);

          const after = world.tasks.get(task.id);
          expect(after?.parked).toBeUndefined();
          expect(after?.runs.map((run) => [run.role, run.open])).toEqual([
            ["author", false],
            ["review", false],
            ["author", true],
          ]);
          expect(world.stopped).toContainEqual([task.id, "review"]);
          expect(world.spawned).toEqual([[task.id, "author"]]);
          expect(world.logs).toContainEqual([task.id, expect.stringContaining("src/a.ts")]);
        }),
      );
    }

    it.live("an author cannot name done while its branch conflicts with its target", () =>
      Effect.gen(function* () {
        const { task, world } = overtaken("ts-stale-done", [authorRun("cheap")]);
        world.workers.set(task.id, worker(task.id, "author", "working"));
        const before = world.tasks.get(task.id);

        expect(yield* exit(world, task.id, "done")).toEqual({
          _tag: "Conflicts",
          block: "author",
          paths: ["src/a.ts"],
        });
        expect(world.tasks.get(task.id)).toEqual(before);
      }),
    );

    it.live("an author that stops while its branch conflicts parks the task with the paths", () =>
      Effect.gen(function* () {
        const { task, world } = overtaken("ts-stale-stop", [authorRun("cheap")]);
        const since = Date.now() - 10 * 60_000;
        world.workers.set(task.id, {
          ...worker(task.id, "author", "settled"),
          since,
          roles: new Map([["author", { state: "settled", since }]]),
        });
        world.dirty.add(`/worktree/${task.id}`);
        world.screens.set(task.id, "all done\n  ctrl+p commands");

        yield* tick(world);
        yield* tick(world);

        const after = world.tasks.get(task.id)!;
        expect(after.parked).toContain("src/a.ts");
        expect(after.charges).toEqual([]);
        expect(world.stopped).toContainEqual([task.id, "author"]);
        expect(world.spawned).toEqual([]);
        expect(world.logs).toContainEqual([task.id, expect.stringContaining("It is yours now")]);
      }),
    );

    it.live("its next author can neither hand the branch back nor cycle: a stop parks it", () =>
      Effect.gen(function* () {
        // Review's probe end to end: a working reviewer is ended, the author
        // that follows names done without merging, and then stops.
        const { task, world } = overtaken("ts-stale-replay", [
          authorDone("cheap", "c1"),
          reviewRun("cheap"),
        ]);
        world.workers.set(task.id, worker(task.id, "review", "working"));

        yield* tick(world);
        expect(world.spawned).toEqual([[task.id, "author"]]);
        expect((yield* exit(world, task.id, "done"))._tag).toBe("Conflicts");

        const since = Date.now() - 10 * 60_000;
        world.workers.set(task.id, {
          ...worker(task.id, "author", "settled"),
          since,
          roles: new Map([["author", { state: "settled", since }]]),
        });
        world.dirty.add(`/worktree/${task.id}`);
        world.screens.set(task.id, "all done\n  ctrl+p commands");
        yield* tick(world);
        yield* tick(world);

        expect(world.tasks.get(task.id)?.parked).toContain("src/a.ts");
        expect(world.spawned).toEqual([[task.id, "author"]]);
      }),
    );

    it.live("a reviewer may still name its verdict on a branch that conflicts", () =>
      Effect.gen(function* () {
        const { task, world } = overtaken("ts-stale-verdict", [
          authorDone("cheap", "c1"),
          reviewRun("cheap"),
        ]);
        world.workers.set(task.id, worker(task.id, "review", "working"));

        expect((yield* exit(world, task.id, "returned"))._tag).toBe("Named");
      }),
    );

    it.live("a verdict its reviewer already named settles as the drawing says", () =>
      Effect.gen(function* () {
        const { task, world } = overtaken("ts-stale-named", [
          authorDone("cheap", "c1"),
          reviewRun("cheap"),
        ]);
        world.workers.set(task.id, worker(task.id, "review", "working"));
        expect((yield* exit(world, task.id, "returned"))._tag).toBe("Named");
        world.workers.set(task.id, worker(task.id, "review", "settled"));

        yield* tick(world);

        const after = world.tasks.get(task.id)!;
        expect(failuresOf(after)).toEqual(["cheap"]);
        expect(world.logs).not.toContainEqual([
          task.id,
          expect.stringContaining("no longer merges into test's trunk"),
        ]);
      }),
    );

    it.live("a landing that rejects the branch returns it once", () =>
      Effect.gen(function* () {
        const { task, world } = overtaken("ts-stale-landing", [
          authorDone("cheap", "c1"),
          reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
        ]);
        world.landing = { _tag: "Rejected", detail: "CONFLICT (content): src/a.ts" };

        yield* tick(world);

        const lines = world.logs.filter(
          ([id, line]) => id === task.id && line.includes("no longer merges"),
        );
        expect(lines).toHaveLength(1);
        expect(lines[0]?.[1]).toContain("test's checkout");
        expect(world.tasks.get(task.id)?.runs.filter((run) => run.role === "author")).toHaveLength(
          2,
        );
      }),
    );

    it.live(
      "its author's done is refused until the merge resolves, and the clean tip goes to review",
      () =>
        Effect.gen(function* () {
          // The probe of the loop: an author that names done without merging
          // must not hand the stale branch back to the queue again.
          const { task, world } = overtaken("ts-stale-loop", [authorDone("cheap", "c1")]);

          yield* tick(world);
          expect(world.spawned).toEqual([[task.id, "author"]]);
          world.workers.set(task.id, worker(task.id, "author", "working"));

          expect((yield* exit(world, task.id, "done"))._tag).toBe("Conflicts");

          world.branches.set(`foreman/${task.id}`, {
            ...world.branches.get(`foreman/${task.id}`)!,
            stale: undefined,
            tip: "c2",
          });
          expect((yield* exit(world, task.id, "done"))._tag).toBe("Named");
          world.workers.set(task.id, worker(task.id, "author", "settled"));
          yield* tick(world);
          // The settled author pane holds its slot for one tick after the handoff.
          yield* tick(world);

          expect(world.spawned).toEqual([
            [task.id, "author"],
            [task.id, "review"],
          ]);
          expect(world.tasks.get(task.id)?.parked).toBeUndefined();
        }),
    );
  });
});

describe("a merged target pushed to the project's forge", () => {
  beforeEach(() => usePolicy({ ...ALLOWED, projects: { test: { forge: "forge" } } }));
  const TRUNK = "main";
  const approvedAt = (id: string, commit: string) =>
    item(id, "in_progress", [], "test", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit, open: false }),
    ]);
  /** A world whose landing branches each hold the commit their review approved. */
  const worldWith = (...approved: Array<[string, string]>) => {
    const world = new World(...approved.map(([id, commit]) => approvedAt(id, commit)));
    for (const [id, commit] of approved) {
      world.branches.set(`foreman/${id}`, {
        branch: `foreman/${id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: commit,
      });
    }
    world.movedTips.set(TRUNK, "t1");
    world.remotes.set("forge", ["ssh://forge.example.net/r.git"]);
    return world;
  };
  /**
   * Runs `ticks` dispatcher ticks, then reads the published state. A tick reads
   * the state before it landes, so a landing's stall shows on the next tick's reading.
   */
  const after = (world: World, ticks: number) =>
    Dispatcher.use((dispatcher) =>
      Effect.gen(function* () {
        for (let tick = 0; tick < ticks; tick++) yield* dispatcher.tick;
        return yield* SubscriptionRef.get(dispatcher.state);
      }),
    ).pipe(Effect.provide(layerFor(world)));

  it.live("a merged landing pushes the target's tip to the forge and to no other remote", () =>
    Effect.gen(function* () {
      const world = worldWith(["ts-fg", "c1"]);

      const state = yield* after(world, 3);

      expect(world.forgePushes).toEqual([["forge", TRUNK, "t1"]]);
      expect(world.pushed).toEqual([]);
      expect(world.tasks.get("ts-fg")?.status).toBe("done");
      expect(state.forgeStalled.size).toBe(0);
    }),
  );

  it.live("a refused push leaves the task landed and records one stall for the project", () =>
    Effect.gen(function* () {
      const world = worldWith(["ts-fg", "c1"]);
      world.forgeRefusals = 1;

      const state = yield* after(world, 3);

      expect(world.tasks.get("ts-fg")?.status).toBe("done");
      expect(world.forgePushes).toHaveLength(1);
      expect([...state.forgeStalled.keys()]).toEqual(["test"]);
      expect(state.forgeStalled.get("test")).toContain("rejected");
    }),
  );

  it.live("a later successful push clears the stall", () =>
    Effect.gen(function* () {
      const world = worldWith(["ts-one", "c1"], ["ts-two", "c2"]);
      world.forgeRefusals = 1;

      const state = yield* after(world, 3);

      expect(world.tasks.get("ts-one")?.status).toBe("done");
      expect(world.tasks.get("ts-two")?.status).toBe("done");
      expect(world.forgePushes).toHaveLength(2);
      expect(state.forgeStalled.size).toBe(0);
    }),
  );

  it.live("a remote with any push URL on a public host is refused before anything is sent", () =>
    Effect.gen(function* () {
      const world = worldWith(["ts-fg", "c1"]);
      world.remotes.set("forge", ["ssh://forge.example.net/r.git", "https://github.com/o/r.git"]);

      const state = yield* after(world, 3);

      expect(world.forgePushes).toEqual([]);
      expect(world.tasks.get("ts-fg")?.status).toBe("done");
      expect(state.forgeStalled.get("test")).toContain("public host");
    }),
  );

  it.live("a failed read of the target stalls the forge instead of holding the landing", () =>
    Effect.gen(function* () {
      const world = worldWith(["ts-fg", "c1"]);
      world.upstreamFails = true;

      const state = yield* after(world, 3);

      expect(world.tasks.get("ts-fg")?.status).toBe("done");
      expect(world.forgePushes).toEqual([]);
      expect(state.landingHolds.has("ts-fg")).toBe(false);
      expect(state.forgeStalled.get("test")).toContain("unreadable");
    }),
  );

  it.live.each([
    ["Present", { _tag: "Present" }],
    ["Red", { _tag: "Red", base: "t1", target: "broken", merged: "broken" }],
    ["Broke", { _tag: "Broke", output: "broken" }],
  ] as const)("a %s landing pushes nothing to the forge", ([, verdict]) =>
    Effect.gen(function* () {
      const world = worldWith(["ts-fg", "c1"]);
      world.landing = verdict as Landing;

      yield* after(world, 3);

      // The landing reached its merge, so the empty push list is the verdict's doing.
      expect(world.writes).toContain("repository.mergeBatch");
      expect(world.forgePushes).toEqual([]);
    }),
  );
});

describe("a landing that returned its task", () => {
  /** The reading a tick publishes. */
  const readingOf = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.read.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    ).pipe(Effect.provide(layerFor(world)));

  const decisionsOf = (world: World) =>
    readingOf(world).pipe(
      Effect.map((reading) =>
        reading.decisions.map((decision) => [decision.task.id, decision.cause]),
      ),
    );

  /** Answers the task's row as `foreman <action> <id>` does: on a fresh reading, through `rowFor`. */
  const answer = <E>(
    world: World,
    id: string,
    action: Action,
    perform: (
      dispatcher: Dispatcher["Service"],
      row: ColumnRow,
    ) => Effect.Effect<unknown, E> | undefined,
    // What changes in the world after the row is read and before the command runs.
    meanwhile: () => void = () => {},
  ) =>
    Dispatcher.use((dispatcher) =>
      Effect.gen(function* () {
        yield* dispatcher.read;
        const row = rowFor(yield* SubscriptionRef.get(dispatcher.state), id, action);
        meanwhile();
        const command = row === undefined ? undefined : perform(dispatcher, row);
        if (command === undefined) return yield* Effect.die(`no row of ${id} takes ${action}`);
        return yield* command;
      }),
    ).pipe(Effect.provide(layerFor(world)));

  /**
   * An approved branch whose landing conflicted, with the reviewer's terminal
   * still standing in the project's checkout.
   */
  const returnedInProject = (pipeline: "worktree" | "checkout") =>
    Effect.gen(function* () {
      usePolicy({ slots: 1 });
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES[pipeline] } }),
      );
      const task = item("ts-conflict", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        // git's merge-tree reading of the branch against its target.
        stale: { paths: ["src/a.ts"], modifyDelete: false },
        tip: "c1",
      });
      world.landing = { _tag: "Rejected", detail: "CONFLICT (content): src/a.ts" };
      world.workers.set(task.id, {
        ...worker(task.id, "review", "settled"),
        repository: "/build/test",
      });
      yield* tick(world);
      return { world, task: world.tasks.get(task.id)! };
    });

  /** The teardown writes made since `from`, in order. */
  const teardownOf = (world: World, from: number) =>
    world.writes
      .slice(from)
      .filter((write) => write === "fleet.close" || write === "repository.dropBranch");

  const conflicted: [string, DecisionCause] = [
    "ts-conflict",
    {
      _tag: "LandingReturned",
      detail: "the branch conflicts with its target in src/a.ts",
    },
  ];

  it.live("is a decision while the branch stands and git still shows why it will not land", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("worktree");
      expect(task.status).toBe("open");
      expect(yield* decisionsOf(world)).toEqual([conflicted]);
    }),
  );

  it.live("requeue fresh deletes the branch and worktree, and the task is plain queued work", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("worktree");
      const before = world.writes.length;

      yield* answer(world, task.id, "requeueFresh", performRequeueFresh);

      expect(world.removed).toEqual([`foreman/${task.id}`]);
      expect(teardownOf(world, before)).toEqual(["fleet.close", "repository.dropBranch"]);
      expect(world.tasks.get(task.id)?.status).toBe("open");
      expect(yield* decisionsOf(world)).toEqual([]);
    }),
  );

  it.live("cancel deletes the branch and worktree, and cancels the task", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("checkout");
      // The operator's checkout has the branch out, on a clean tree.
      world.checkedOut = `foreman/${task.id}`;
      const before = world.writes.length;

      yield* answer(world, task.id, "cancel", performCancel);

      expect(world.removed).toEqual([`foreman/${task.id}`]);
      expect(world.checkedOut).toBeUndefined();
      expect(teardownOf(world, before)).toEqual(["fleet.close", "repository.dropBranch"]);
      expect(world.tasks.get(task.id)?.status).toBe("canceled");
      expect(yield* decisionsOf(world)).toEqual([]);
    }),
  );

  it.live(
    "requeue fresh is refused, with nothing taken down, when a tick claimed the task after the row was read",
    () =>
      Effect.gen(function* () {
        const { world, task } = yield* returnedInProject("worktree");
        const before = world.writes.length;

        const answered = answer(world, task.id, "requeueFresh", performRequeueFresh, () => {
          world.tasks.set(task.id, { ...world.tasks.get(task.id)!, status: "in_progress" });
        });

        expect((yield* Effect.flip(answered)).message).toMatch("is in_progress now");
        expect(world.branches.has(`foreman/${task.id}`)).toBe(true);
        expect(teardownOf(world, before)).toEqual([]);
      }),
  );

  it.live("cancel is refused, with nothing taken down, while an agent works on the task", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("worktree");
      const before = world.writes.length;

      const answered = answer(world, task.id, "cancel", performCancel, () => {
        world.workers.set(task.id, {
          ...worker(task.id, "author", "working"),
          repository: "/build/test",
        });
      });

      expect((yield* Effect.flip(answered)).message).toMatch("an agent is working on");
      expect(world.tasks.get(task.id)?.status).toBe("open");
      expect(teardownOf(world, before)).toEqual([]);
    }),
  );

  it.live(
    "requeue fresh is refused before teardown while the checkout has the branch out on a dirty tree",
    () =>
      Effect.gen(function* () {
        const { world, task } = yield* returnedInProject("checkout");
        world.checkedOut = `foreman/${task.id}`;
        world.treeDirty = true;
        const before = world.writes.length;

        expect(
          (yield* Effect.flip(answer(world, task.id, "requeueFresh", performRequeueFresh))).message,
        ).toMatch("uncommitted changes in uncommitted.txt");
        expect(teardownOf(world, before)).toEqual([]);
      }),
  );

  it.live("a delete git refuses after teardown is logged to the task", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("worktree");
      world.dropRefusal = "the disk is read-only";

      expect((yield* Effect.flip(answer(world, task.id, "cancel", performCancel))).message).toMatch(
        "the disk is read-only",
      );

      expect(world.tasks.get(task.id)?.status).toBe("open");
      expect(world.logs).toContainEqual([
        task.id,
        `foreman: took down the agents and worktree of ${task.id}, but git would not delete foreman/${task.id}: /build/test: the disk is read-only`,
      ]);
    }),
  );

  it.live("intervene sends an author to the branch, which clears the decision", () =>
    Effect.gen(function* () {
      const { world, task } = yield* returnedInProject("worktree");

      yield* answer(world, task.id, "intervene", (dispatcher, row) =>
        performIntervene(dispatcher, row, "continue", "cheap"),
      );

      expect(world.spawned).toEqual([[task.id, "author"]]);
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(yield* decisionsOf(world)).toEqual([]);
    }),
  );

  it.live("a branch whose landing broke verification is ordinary queued work", () =>
    Effect.gen(function* () {
      const { world } = yield* returnedInProject("worktree");
      const branch = world.branches.get("foreman/ts-conflict")!;
      world.branches.set(branch.branch, { ...branch, stale: undefined });

      expect(yield* decisionsOf(world)).toEqual([]);
    }),
  );
});

describe("naming an exit", () => {
  /** A review of c1 under way, and a branch at c2 that a correction round committed. */
  const afterRound = () => {
    const task = item("ts-round", "in_progress", [], "test", [
      authorDone("cheap"),
      reviewRun("dear", { commit: "c1" }),
    ]);
    const world = new World(task);
    world.branches.set(`foreman/${task.id}`, {
      branch: `foreman/${task.id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c2",
    });
    world.workers.set(task.id, worker(task.id, "review", "settled"));
    return { task, world };
  };

  it.live(
    "records the tip it is named on, so an approval after a round lands the round's tip",
    () =>
      Effect.gen(function* () {
        const { task, world } = afterRound();

        expect(yield* exit(world, task.id, "approved")).toEqual({
          _tag: "Named",
          block: "review",
          commit: "c2",
        });
        yield* tick(world);
        // The first tick closes the run the reviewer named its exit on; the next lands.
        yield* tick(world);

        expect(world.merged).toEqual(["c2"]);
        expect(world.tasks.get(task.id)?.status).toBe("done");
      }),
  );

  it.live("an approval named before a round stays on the old tip, and lands nothing", () =>
    Effect.gen(function* () {
      const { task, world } = afterRound();
      world.branches.set(`foreman/${task.id}`, {
        ...world.branches.get(`foreman/${task.id}`)!,
        tip: "c1",
      });
      yield* exit(world, task.id, "approved");
      world.branches.set(`foreman/${task.id}`, {
        ...world.branches.get(`foreman/${task.id}`)!,
        tip: "c2",
      });
      yield* tick(world);

      expect(world.merged).toEqual([]);
      expect(
        world.tasks.get(task.id)?.runs.find((run) => Option.contains(run.ending, "approved"))
          ?.commit,
      ).toEqual(Option.some("c1"));
    }),
  );

  it.live(
    "refuses a name the block does not declare, lists the ones it does, and writes nothing",
    () =>
      Effect.gen(function* () {
        const { task, world } = afterRound();
        const before = world.tasks.get(task.id);

        expect(yield* exit(world, task.id, "shipped")).toEqual({
          _tag: "Undeclared",
          block: "review",
          declared: ["approved", "returned"],
        });
        expect(world.tasks.get(task.id)).toEqual(before);
      }),
  );

  it.live("a second exit in the same run replaces the first", () =>
    Effect.gen(function* () {
      const { task, world } = afterRound();
      yield* exit(world, task.id, "approved");
      yield* exit(world, task.id, "returned");

      const review = world.tasks.get(task.id)?.runs.filter((run) => run.role === "review");
      expect(review?.map((run) => run.ending)).toEqual([Option.some("returned")]);
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
    }),
  );

  describe("a blocked exit", () => {
    const named = (world: World, id: string, name: string, notes: string, role: AgentRole) =>
      Dispatcher.use((dispatcher) => dispatcher.exit(id, name, Option.some(notes), role)).pipe(
        Effect.provide(layerFor(world)),
      );
    /** The operator's column in the reading a tick publishes. */
    const yoursIn = (world: World) =>
      Dispatcher.use((dispatcher) =>
        dispatcher.read.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(
        Effect.map((state) => state.yours),
        Effect.provide(layerFor(world)),
      );

    it.live(
      "a reviewer's blocked-prerequisite parks the task until its blocker closes, then its author's branch is queued work again, with no charge or attempt",
      () =>
        Effect.gen(function* () {
          const { task, world } = afterRound();
          // Proposed, so the fleet does not start it: only its status counts here.
          const blocker = item("ts-blocker", "proposed", []);
          world.tasks.set(blocker.id, blocker);
          const before = world.tasks.get(task.id);

          // No edge yet: the task would be ready at once, so nothing is written.
          expect(
            yield* named(world, task.id, "blocked-prerequisite", "needs ts-blocker", "review"),
          ).toEqual({
            _tag: "NoBlocker",
            block: "review",
            reason: "prerequisite",
            project: task.project,
          });
          expect(world.tasks.get(task.id)).toEqual(before);

          world.edges.push({ item: task.id, dependsOn: blocker.id });
          expect(
            yield* named(world, task.id, "blocked-prerequisite", "needs ts-blocker", "review"),
          ).toMatchObject({ _tag: "Named", block: "review" });
          yield* tick(world);

          const held = world.tasks.get(task.id)!;
          expect(held.status).toBe("open");
          expect(held.parked).toBe("blocked (prerequisite) at review: needs ts-blocker");
          expect(held.charges).toEqual([]);
          expect(attemptsOf(held, ["cheap", "dear"])).toBe(0);
          expect(held.runs.at(-1)).toMatchObject({
            role: "review",
            open: false,
            ending: Option.some("blocked-prerequisite"),
            notes: Option.some("needs ts-blocker"),
          });
          expect(world.stopped).toContainEqual([task.id, "review"]);

          // The blocker is open: the park stands and no agent starts.
          world.workers.delete(task.id);
          yield* tick(world);
          expect(world.spawned).toEqual([]);
          expect(world.tasks.get(task.id)?.parked).toBe(held.parked);
          // The operator's column shows it, with its reason and notes, while it waits.
          expect((yield* yoursIn(world)).find((entry) => entry.id === task.id)?.parked).toBe(
            held.parked,
          );

          // It closes: one tick clears the park, the next queues the task. A
          // released task walks from its source, so its author takes the branch.
          world.tasks.set(blocker.id, { ...blocker, status: "done" });
          yield* tick(world);
          expect(world.tasks.get(task.id)?.parked).toBeUndefined();
          yield* tick(world);
          expect(world.spawned).toEqual([[task.id, "author"]]);
          const resumed = world.tasks.get(task.id)!;
          expect(resumed.charges).toEqual([]);
          expect(attemptsOf(resumed, ["cheap", "dear"])).toBe(0);
          // The record of why it waited outlives the park.
          expect(resumed.runs.find((run) => run.role === "review")).toMatchObject({
            ending: Option.some("blocked-prerequisite"),
            notes: Option.some("needs ts-blocker"),
          });
        }),
    );

    it.live(
      "a reviewer's blocked-environment on a branch the trunk overtook parks, not returned to an author",
      () =>
        Effect.gen(function* () {
          const { task, world } = afterRound();
          world.branches.set(`foreman/${task.id}`, {
            ...world.branches.get(`foreman/${task.id}`)!,
            stale: { paths: ["src/a.ts"], modifyDelete: false },
          });

          expect(
            yield* named(world, task.id, "blocked-environment", "no network", "review"),
          ).toMatchObject({ _tag: "Named", block: "review" });
          yield* tick(world);
          world.workers.delete(task.id);
          yield* tick(world);

          const held = world.tasks.get(task.id)!;
          expect(held.parked).toBe("blocked (environment) at review: no network");
          expect(held.charges).toEqual([]);
          expect(held.runs.find((run) => run.role === "review")?.ending).toEqual(
            Option.some("blocked-environment"),
          );
          expect(world.spawned).toEqual([]);
        }),
    );

    it.live(
      "an author's blocked-stale-brief parks the task with its reason and notes, and charges nothing",
      () =>
        Effect.gen(function* () {
          const task = item("ts-brief", "in_progress", [], "test", [authorRun("cheap")]);
          const world = new World(task);
          world.workers.set(task.id, worker(task.id, "author", "settled"));

          expect(
            yield* named(
              world,
              task.id,
              "blocked-stale-brief",
              "the brief names a check block the pipeline lacks",
              "author",
            ),
          ).toMatchObject({ _tag: "Named", block: "author" });
          yield* tick(world);

          const parked = world.tasks.get(task.id)!;
          expect(parked.parked).toBe(
            "blocked (stale-brief) at author: the brief names a check block the pipeline lacks",
          );
          expect(parked.status).toBe("open");
          expect(parked.charges).toEqual([]);
          expect(attemptsOf(parked, ["cheap"])).toBe(0);
          expect(parked.runs.at(-1)?.ending).toEqual(Option.some("blocked-stale-brief"));
          expect(world.stopped).toContainEqual([task.id, "author"]);

          world.workers.delete(task.id);
          yield* tick(world);
          expect(world.spawned).toEqual([]);
        }),
    );

    describe("an operator's intervention takes back the park, so the run it starts is acted on", () => {
      const parkedAtAuthor = Effect.gen(function* () {
        const task = item("ts-env", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.workers.set(task.id, worker(task.id, "author", "settled"));
        yield* named(world, task.id, "blocked-environment", "the push was refused", "author");
        yield* tick(world);
        world.workers.delete(task.id);
        expect(world.tasks.get(task.id)?.parked).toBe(
          "blocked (environment) at author: the push was refused",
        );
        return { id: task.id, world };
      });
      const intervening = (
        world: World,
        act: (dispatcher: Dispatcher["Service"]) => Effect.Effect<unknown, unknown>,
      ) =>
        Dispatcher.use((dispatcher) => dispatcher.tick.pipe(Effect.andThen(act(dispatcher)))).pipe(
          Effect.provide(layerFor(world)),
        );

      it.live("continue at a rung", () =>
        Effect.gen(function* () {
          const { id, world } = yield* parkedAtAuthor;
          yield* intervening(world, (dispatcher) =>
            dispatcher.continueAt({ task: world.tasks.get(id)!, worker: undefined }, "cheap"),
          );
          expect(world.spawned.at(-1)).toEqual([id, "author"]);
          expect(world.tasks.get(id)).toMatchObject({ status: "in_progress", parked: undefined });
        }),
      );

      it.live("review the committed attempt", () =>
        Effect.gen(function* () {
          const { id, world } = yield* parkedAtAuthor;
          world.branches.set(`foreman/${id}`, {
            branch: `foreman/${id}`,
            merged: false,
            empty: false,
            stale: undefined,
            tip: "c1",
          });
          yield* intervening(world, (dispatcher) =>
            dispatcher.reviewIntervention(
              { task: world.tasks.get(id)!, worker: undefined },
              undefined,
            ),
          );
          expect(world.spawned.at(-1)).toEqual([id, "review"]);
          expect(world.tasks.get(id)?.parked).toBeUndefined();
        }),
      );
    });

    it.live(
      "a reviewer's blocked-decision named beside an open round parks after the round hands off, and clears with its question",
      () =>
        Effect.gen(function* () {
          const task = item("ts-round", "in_progress", [], "test", [
            authorDone("cheap"),
            reviewRun("dear", { commit: "c1" }),
            roundRun("cheap"),
          ]);
          const question = item("ts-question", "proposed", []);
          const world = new World(task, question);
          world.edges.push({ item: task.id, dependsOn: question.id });
          world.branches.set(`foreman/${task.id}`, {
            branch: `foreman/${task.id}`,
            merged: false,
            empty: false,
            stale: undefined,
            tip: "c2",
          });
          world.workers.set(task.id, {
            ...worker(task.id, "review", "settled"),
            roles: new Map([
              ["review", { state: "settled", since: undefined }],
              ["author", { state: "settled", since: undefined }],
            ]),
          });

          expect(
            yield* named(world, task.id, "blocked-decision", "filed ts-question", "review"),
          ).toMatchObject({ _tag: "Named" });
          expect(yield* exit(world, task.id, "done", "author")).toMatchObject({ _tag: "Named" });
          yield* tick(world);
          yield* tick(world);

          const parked = world.tasks.get(task.id)!;
          expect(parked.parked).toBe("blocked (decision) at review: filed ts-question");
          expect(parked.status).toBe("open");
          expect(parked.charges).toEqual([]);

          world.workers.delete(task.id);
          world.tasks.set(question.id, { ...question, status: "done" });
          yield* tick(world);
          expect(world.tasks.get(task.id)?.parked).toBeUndefined();
        }),
    );

    for (const pane of ["blocked", "settled"] as const) {
      it.live(
        `a reviewer's blocked-decision beside a round that names no exit, its pane ${pane}, parks with its notes and counts no attempt`,
        () =>
          Effect.gen(function* () {
            const task = item("ts-round", "in_progress", [], "test", [
              authorDone("cheap"),
              reviewRun("dear", { commit: "c1" }),
              roundRun("cheap"),
            ]);
            const question = item("ts-question", "proposed", []);
            const world = new World(task, question);
            world.edges.push({ item: task.id, dependsOn: question.id });
            world.branches.set(`foreman/${task.id}`, {
              branch: `foreman/${task.id}`,
              merged: false,
              empty: false,
              stale: undefined,
              tip: "c2",
            });
            world.workers.set(task.id, {
              ...worker(task.id, "review", "settled"),
              roles: new Map([
                ["review", { state: "settled", since: undefined }],
                ["author", { state: pane, since: undefined }],
              ]),
            });

            expect(
              yield* named(world, task.id, "blocked-decision", "filed ts-question", "review"),
            ).toMatchObject({ _tag: "Named" });
            yield* tick(world);
            yield* tick(world);

            const parked = world.tasks.get(task.id)!;
            expect(parked.parked).toBe("blocked (decision) at review: filed ts-question");
            expect(parked.status).toBe("open");
            expect(parked.charges).toEqual([]);
            expect(attemptsOf(parked, ["cheap", "dear"])).toBe(0);
            expect(parked.runs.find((run) => run.role === "review")?.ending).toEqual(
              Option.some("blocked-decision"),
            );
            expect(world.stopped).toEqual(
              expect.arrayContaining([
                [task.id, "review"],
                [task.id, "author"],
              ]),
            );
          }),
      );
    }

    it.live("a correction round may not name one: its reviewer decides", () =>
      Effect.gen(function* () {
        const task = item("ts-round", "in_progress", [], "test", [
          authorDone("cheap"),
          reviewRun("dear", { commit: "c1" }),
          roundRun("cheap"),
        ]);
        const world = new World(task);

        expect(yield* exit(world, task.id, "blocked-environment", "author")).toEqual({
          _tag: "Undeclared",
          block: "author",
          declared: ["done", "already-done"],
        });
      }),
    );
  });

  it.live("an author's done sends the task to review", () =>
    Effect.gen(function* () {
      const task = item("ts-done", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* exit(world, task.id, "done");

      expect(world.tasks.get(task.id)?.status).toBe("in_progress");
      expect(world.tasks.get(task.id)?.runs[0]).toMatchObject({
        ending: Option.some("done"),
        commit: Option.some("c1"),
      });
    }),
  );
});

/** Runs `foreman dispatch` on one task after one reading, as the command does. */
const author = (world: World, task: Item, rung: Option.Option<string>) =>
  Dispatcher.use((dispatcher) =>
    dispatcher.read.pipe(Effect.andThen(dispatcher.author(task, rung))),
  ).pipe(Effect.provide(layerFor(world)));

describe("an agent waiting on a question", () => {
  const MINUTE = 60_000;
  /** A worker whose one role is blocked on `kind`, waiting since `since`. */
  const asking = (
    id: string,
    role: "author" | "review",
    since: number,
    kind: string = "question",
    message = "answer: Which database? (postgres · sqlite)",
  ): Worker => ({
    ...worker(id, role, "blocked"),
    since,
    roles: new Map([
      [
        role,
        {
          state: "blocked",
          since,
          report: {
            app: "claude-code",
            kind,
            title: undefined,
            message,
            progress: undefined,
          },
        },
      ],
    ]),
  });
  const QUESTION = "Which database? (postgres · sqlite)";
  const filedQuestions = (world: World) =>
    [...world.tasks.values()].filter((task) => task.labels.includes("question"));

  it.live(
    "past the wait, files the question as a blocker, names the run blocked-decision, and parks the task once the pane is stopped",
    () =>
      Effect.gen(function* () {
        const task = item("ts-ask", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));

        yield* tick(world);

        const [question] = filedQuestions(world);
        expect(question).toMatchObject({ labels: ["question"], title: QUESTION });
        expect(world.edges).toContainEqual({ item: task.id, dependsOn: question!.id });
        expect(world.stopped).toContainEqual([task.id, "author"]);

        world.workers.delete(task.id);
        yield* tick(world);

        const parked = world.tasks.get(task.id)!;
        expect(parked.parked).toBe(`blocked (decision) at author: ${QUESTION}`);
        expect(parked.charges).toEqual([]);
        expect(parked.runs.findLast((run) => run.role === "author")).toMatchObject({
          open: false,
          ending: Option.some("blocked-decision"),
          notes: Option.some(QUESTION),
        });
        expect(world.spawned).toEqual([]);

        // Answering the question closes it: one tick clears the park.
        world.tasks.set(question!.id, { ...question!, status: "done" });
        yield* tick(world);
        expect(world.tasks.get(task.id)?.parked).toBeUndefined();
      }),
  );

  /** A review pane waiting on a question since `since`. */
  const askingReview = (id: string, since: number) => asking(id, "review", since);

  it.live("keeps a named approval when its pane then waits on a question", () =>
    Effect.gen(function* () {
      const task = item("ts-approved-ask", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1" }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.workers.set(task.id, askingReview(task.id, Date.now() - 61 * MINUTE));

      yield* tick(world);

      expect(filedQuestions(world)).toEqual([]);
      expect(world.stopped).toEqual([]);
      expect(world.tasks.get(task.id)?.runs.find((run) => run.role === "review")?.ending).toEqual(
        Option.some("approved"),
      );
    }),
  );

  it.live(
    "a question whose blocker the tracker refuses is filed once, and the next tick that can write adds the edge",
    () =>
      Effect.gen(function* () {
        const task = item("ts-refused-blocker", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));
        world.blocksRefuses = 3;

        for (let tickNo = 0; tickNo < 3; tickNo++) yield* tick(world);
        expect(filedQuestions(world)).toHaveLength(1);
        expect(world.edges).toEqual([]);

        yield* tick(world);
        expect(filedQuestions(world)).toHaveLength(1);
        expect(world.edges).toEqual([{ item: task.id, dependsOn: filedQuestions(world)[0]!.id }]);
        expect(world.stopped).toContainEqual([task.id, "author"]);
      }),
  );

  it.live(
    "a question with new text after a refused blocker is filed as its own task, and the park waits on it",
    () =>
      Effect.gen(function* () {
        const task = item("ts-changed-ask", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        const since = Date.now() - 61 * MINUTE;
        world.workers.set(task.id, asking(task.id, "author", since));
        world.blocksRefuses = 1;
        yield* tick(world);
        expect(world.edges).toEqual([]);

        world.workers.set(
          task.id,
          asking(task.id, "author", since, "question", "answer: Which region? (eu · us)"),
        );
        yield* tick(world);
        const [database, region] = filedQuestions(world);
        expect(filedQuestions(world)).toHaveLength(2);
        expect(world.edges).toEqual([{ item: task.id, dependsOn: region!.id }]);

        // Closing the database question does not resume a task whose region is open.
        world.tasks.set(database!.id, { ...database!, status: "done" });
        world.workers.delete(task.id);
        yield* tick(world);
        yield* tick(world);
        expect(world.tasks.get(task.id)?.parked).toBe(
          "blocked (decision) at author: Which region? (eu · us)",
        );
      }),
  );

  it.live("a question moved to in_progress is found again, not filed a second time", () =>
    Effect.gen(function* () {
      const task = item("ts-claimed-ask", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));
      world.blocksRefuses = 1;
      yield* tick(world);
      const [first] = filedQuestions(world);
      world.tasks.set(first!.id, { ...first!, status: "in_progress" });

      yield* tick(world);

      expect(filedQuestions(world)).toHaveLength(1);
      expect(world.edges).toEqual([{ item: task.id, dependsOn: first!.id }]);
    }),
  );

  it.live(
    "a named run whose log write fails still has its pane ended on a later tick, with no second question",
    () =>
      Effect.gen(function* () {
        const task = item("ts-log-refused", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));
        world.logRefusing = "waited on a question with no answer";

        yield* tick(world);
        expect(world.stopped).toEqual([]);

        yield* tick(world);
        expect(world.stopped).toContainEqual([task.id, "author"]);
        expect(filedQuestions(world)).toHaveLength(1);
      }),
  );

  it.live(
    "a correction round whose reviewer's run is closed is parked, since nobody else would decide",
    () =>
      Effect.gen(function* () {
        const task = item("ts-round-orphan", "in_progress", [], "test", [
          authorDone("cheap"),
          reviewRun("cheap", { ending: "released", open: false }),
          roundRun("cheap"),
        ]);
        const world = new World(task);
        world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));
        usePolicy({ ...ALLOWED, mode: "draining" });

        yield* tick(world);
        expect(filedQuestions(world)).toHaveLength(1);
        expect(world.stopped).toContainEqual([task.id, "author"]);

        world.workers.delete(task.id);
        yield* tick(world);
        expect(world.tasks.get(task.id)?.parked).toBe(`blocked (decision) at author: ${QUESTION}`);
      }),
  );

  it.live("a canceled task files no question", () =>
    Effect.gen(function* () {
      const task = item("ts-canceled-ask", "canceled", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));

      yield* tick(world);

      expect(filedQuestions(world)).toEqual([]);
      expect(world.stopped).toEqual([]);
    }),
  );

  it.live(
    "when a correction round's author and its open reviewer both wait on questions, the reviewer's is parked",
    () =>
      Effect.gen(function* () {
        const task = item("ts-both-ask", "in_progress", [], "test", [
          authorDone("cheap"),
          reviewRun("cheap"),
          roundRun("cheap"),
        ]);
        const world = new World(task);
        const since = Date.now() - 61 * MINUTE;
        world.workers.set(task.id, {
          ...worker(task.id, "author", "blocked"),
          since,
          roles: new Map([
            ["author", asking(task.id, "author", since).roles.get("author")!],
            ["review", asking(task.id, "review", since).roles.get("review")!],
          ]),
        });

        yield* tick(world);

        expect(filedQuestions(world)).toHaveLength(1);
        expect(world.tasks.get(task.id)?.runs.find((run) => run.role === "review")).toMatchObject({
          ending: Option.some("blocked-decision"),
          notes: Option.some(QUESTION),
        });
        expect(
          world.tasks.get(task.id)?.runs.find((run) => run.work === "correction"),
        ).toMatchObject({
          ending: Option.none(),
        });
      }),
  );

  it.live("a reviewer's question past the wait parks the task at its review", () =>
    Effect.gen(function* () {
      const task = item("ts-review-ask", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap"),
      ]);
      const world = new World(task);
      // A review reads a branch that has commits: without one, the review is unbacked and closes.
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.workers.set(task.id, askingReview(task.id, Date.now() - 61 * MINUTE));

      yield* tick(world);
      expect(world.stopped).toContainEqual([task.id, "review"]);

      world.workers.delete(task.id);
      yield* tick(world);
      expect(world.tasks.get(task.id)?.parked).toBe(`blocked (decision) at review: ${QUESTION}`);
    }),
  );

  it.live("while the fleet drains, files the question at once, inside the wait", () =>
    Effect.gen(function* () {
      const task = item("ts-drain-ask", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, asking(task.id, "author", Date.now()));
      usePolicy({ ...ALLOWED, mode: "draining" });

      yield* tick(world);

      expect(filedQuestions(world)).toHaveLength(1);
      expect(world.stopped).toContainEqual([task.id, "author"]);
    }),
  );

  it.live("inside the wait, and for a permission block past it, leaves the agent alone", () =>
    Effect.gen(function* () {
      const task = item("ts-waiting", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, asking(task.id, "author", Date.now() - 59 * MINUTE));
      yield* tick(world);
      expect(filedQuestions(world)).toEqual([]);
      expect(world.stopped).toEqual([]);

      const permission = item("ts-permission", "in_progress", [], "test", [authorRun("cheap")]);
      world.tasks.set(permission.id, permission);
      world.workers.set(
        permission.id,
        asking(permission.id, "author", Date.now() - 120 * MINUTE, "permission"),
      );
      yield* tick(world);
      expect(filedQuestions(world)).toEqual([]);
      expect(world.stopped).toEqual([]);
    }),
  );

  it.live("a correction round's question is not named blocked, so no task is filed", () =>
    Effect.gen(function* () {
      const task = item("ts-round-ask", "in_progress", [], "test", [
        authorRun("cheap", { ending: "done", commit: "c1", open: false }),
        reviewRun("cheap", { commit: "c1" }),
        roundRun("cheap"),
      ]);
      const world = new World(task);
      world.workers.set(task.id, asking(task.id, "author", Date.now() - 61 * MINUTE));

      yield* tick(world);

      expect(filedQuestions(world)).toEqual([]);
      expect(world.stopped).toEqual([]);
    }),
  );
});

describe("starting an author by hand", () => {
  it.live("merges nothing into a worktree while an agent is working there", () =>
    Effect.gen(function* () {
      const task = item("ts-twice", "open", []);
      const world = new World(task);
      yield* author(world, task, Option.some("cheap"));
      expect(world.caughtUp).toEqual([directoryFor("/build/test", task.id)]);

      yield* author(world, world.tasks.get(task.id) ?? task, Option.some("cheap")).pipe(
        Effect.ignore,
      );
      expect(world.caughtUp).toEqual([directoryFor("/build/test", task.id)]);
    }),
  );

  it.live("starts a queued task on the rung a tick would choose, and names it", () =>
    Effect.gen(function* () {
      const task = item("ts-hand", "open", []);
      const world = new World(task);

      expect(yield* author(world, task, Option.none())).toEqual({ _tag: "Started", rung: "cheap" });
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live("starts nothing for a task whose route has no author block ahead, and says so", () =>
    Effect.gen(function* () {
      // Its author is done, so its route stands at review: no author block is left.
      const task = item("ts-reviewing", "in_progress", [], "test", [authorDone("cheap")]);
      const world = new World(task);

      expect(yield* author(world, task, Option.none())).toEqual({
        _tag: "NoAuthorBlock",
        project: "test",
      });
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("starts nothing on a rung foreman cannot dispatch, and lists the ones it can", () =>
    Effect.gen(function* () {
      const task = item("ts-named", "open", []);
      const world = new World(task);

      expect(yield* author(world, task, Option.some("missing"))).toEqual({
        _tag: "UnknownRung",
        rung: "missing",
        rungs: ["cheap"],
      });
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("starts nothing for a task every rung has failed, and says the ladder is spent", () =>
    Effect.gen(function* () {
      const task = { ...item("ts-spent", "open", []), charges: [charged("cheap")] };
      const world = new World(task);

      expect(yield* author(world, task, Option.none())).toEqual({
        _tag: "NoSeat",
        seat: "Exhausted",
        model: "ladder",
      });
      expect(world.spawned).toEqual([]);
    }),
  );
});

describe("a project's proving fiber", () => {
  const unmerged = (task: string, commit: string): Branch => ({
    branch: `foreman/${task}`,
    merged: false,
    empty: false,
    stale: undefined,
    tip: commit,
  });
  const approvedAt = (id: string, commit: string) =>
    item(id, "in_progress", [], "test", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit, open: false }),
    ]);
  const worldWith = (...tasks: Array<[string, string]>) => {
    const world = new World(...tasks.map(([id, commit]) => approvedAt(id, commit)));
    for (const [id, commit] of tasks) world.branches.set(`foreman/${id}`, unmerged(id, commit));
    return world;
  };
  /** Lets the fiber that holds the gate run until it suspends again. */
  const settleFibers = quiet();

  it.live("a landing whose proof is running on a healthy target is neither held nor idle", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const world = worldWith(["ts-proving", "c1"]);
      world.proofGate = yield* Deferred.make<void>();
      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          const reading = yield* SubscriptionRef.get(dispatcher.state);
          expect(reading.landingHolds.has("ts-proving")).toBe(false);
          expect(reading.steps.get("ts-proving")?._tag).toBe("Moves");
          expect(reading.idle).toBeUndefined();
          yield* Deferred.succeed(world.proofGate!, undefined);
        }),
      ).pipe(
        Effect.provide(
          layerFor(
            world,
            Layer.merge(
              Layer.succeed(Settings, { ...testSettings(), idleGrace: 0 }),
              registryOf([testRung("cheap")], [testReviewer("cheap")]),
            ),
          ),
        ),
      );
    }),
  );

  it.live("a tick starts other work while a proof for the same project is running", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 100 });
      const world = worldWith(["ts-proving", "c1"]);
      world.tasks.set("ts-fresh", item("ts-fresh", "open", []));
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          // The proof began and has not answered, and the same tick went on to
          // start an author for the other task.
          expect(world.proofsStarted).toEqual(["c1"]);
          expect(world.merged).toEqual([]);
          expect(world.spawned).toEqual([["ts-fresh", "author"]]);

          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;
          expect(world.merged).toEqual(["c1"]);
          expect(world.tasks.get("ts-proving")?.status).toBe("done");
          // One proof, read once: the second tick did not start another.
          expect(world.proofsStarted).toEqual(["c1"]);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a project proves its waiting landings together", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = worldWith(["ts-one", "c1"], ["ts-two", "c2"], ["ts-three", "c3"]);
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1", "c2", "c3"]);
          // A second tick while the batch proof is suspended starts no other,
          // and reads no peer to choose one: each landing reads its own tip.
          const read = world.tipsRead.length;
          yield* dispatcher.tick;
          expect(world.proofRuns).toBe(1);
          expect(world.tipsRead.slice(read).toSorted()).toEqual([
            "foreman/ts-one",
            "foreman/ts-three",
            "foreman/ts-two",
          ]);

          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;
          expect(world.merged).toEqual(["c1", "c2", "c3"]);
          expect(world.proofRuns).toBe(1);
          expect(world.heavyRuns).toBe(1);
          expect(world.rows.filter((row) => row.move === "complete")).toHaveLength(3);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a batch leaves out a peer that cannot land now and proves the rest together", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = worldWith(
        ["ts-one", "c1"],
        ["ts-protected", "c2"],
        ["ts-moved", "c3"],
        ["ts-targetless", "c4"],
        ["ts-five", "c5"],
      );
      world.protectedPatch = (tip) =>
        tip === "c2" ? "diff --git a/protected.ts b/protected.ts\n+guarded" : "";
      world.movedTips.set("foreman/ts-moved", "c3-later");
      world.targetless.add("foreman/ts-targetless");

      yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layerFor(world)));

      // The eligible branches share one proof, the fifth included: the cap of
      // four counts only branches that can land.
      expect(world.proofRuns).toBe(1);
      expect(world.proofsStarted).toEqual(["c1", "c5"]);
      expect(world.merged).toEqual(["c1", "c5"]);
      // Only the protected task's own landing parks it, once.
      expect(
        world.logs.filter(([id, line]) => id === "ts-protected" && line.includes("+guarded")),
      ).toHaveLength(1);
      expect(protectedHoldOf(world.tasks.get("ts-protected")?.parked)?.tip).toBe("c2");
    }),
  );

  it.live("a red batch returns only its breaking branch and lands the others", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = worldWith(["ts-good-one", "c1"], ["ts-breaking", "c2"], ["ts-good-two", "c3"]);
      world.landing = (commit) =>
        commit === "c2"
          ? { _tag: "Broke", output: "the second branch broke verification" }
          : { _tag: "Merged", commit: `m-${commit}`, base: "t0", verified: true };
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;

          // Every branch was merged for the proof; only the sound ones landed.
          expect(world.merged).toEqual(["c1", "c2", "c3"]);
          expect(world.branches.get("foreman/ts-good-one")?.merged).toBe(true);
          expect(world.branches.get("foreman/ts-breaking")?.merged).toBe(false);
          expect(world.branches.get("foreman/ts-good-two")?.merged).toBe(true);
          expect(world.tasks.get("ts-good-one")?.status).toBe("done");
          expect(world.tasks.get("ts-good-two")?.status).toBe("done");
          expect(world.tasks.get("ts-breaking")?.status).toBe("open");
          expect(world.rows.filter((row) => row.move === "complete")).toHaveLength(2);
          expect(world.logs.find(([id]) => id === "ts-breaking")?.[1]).toContain(
            "the second branch broke verification",
          );
          expect(world.proofsStarted).toEqual(["c1", "c2", "c3"]);
          expect(world.heavyRuns).toBe(1);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a proof does not take in a branch the same tick returned", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = worldWith(["ts-one", "c1"]);
      world.landing = { _tag: "Broke", output: "c1 broke verification" };
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          world.tasks.set("ts-two", approvedAt("ts-two", "c2"));
          world.branches.set("foreman/ts-two", unmerged("ts-two", "c2"));
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          // The next proof would pass with c1 in it.
          world.landing = (commit) => ({
            _tag: "Merged",
            commit: `m-${commit}`,
            base: "t0",
            verified: true,
          });
          yield* dispatcher.tick;

          expect(world.tasks.get("ts-one")?.status).toBe("open");
          expect(world.proofsStarted).toEqual(["c1", "c2"]);
          expect(world.branches.get("foreman/ts-one")?.merged).toBe(false);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a proof does not take in a branch whose verdict waits to be read", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = worldWith(["ts-two", "c2"]);
      world.landing = (commit) =>
        commit === "c2"
          ? { _tag: "Broke", output: "c2 broke verification" }
          : { _tag: "Merged", commit: `m-${commit}`, base: "t0", verified: true };
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          // A landing that the next tick reaches before the proved one.
          const proved = world.tasks.get("ts-two")!;
          world.tasks.delete("ts-two");
          world.tasks.set("ts-one", approvedAt("ts-one", "c1"));
          world.tasks.set("ts-two", proved);
          world.branches.set("foreman/ts-one", unmerged("ts-one", "c1"));
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;

          expect(world.proofsStarted).toEqual(["c2", "c1"]);
          expect(world.tasks.get("ts-two")?.status).toBe("open");
          expect(world.logs.find(([id]) => id === "ts-two")?.[1]).toContain(
            "c2 broke verification",
          );
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  // A fast-forward leaves no merge commit of its own on the target, so inside
  // a batch nothing would tell its move from the batch's.
  it.live("a fast-forward landing proves alone", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      // The first-priority task lands by fast-forward, any other by merge.
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({
          pipelines: {
            test: {
              nodes: [
                ...EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
                  node.kind === "gate" && node.id === "land-gate" ? { ...node, next: "how" } : node,
                ),
                {
                  kind: "router",
                  id: "how",
                  routes: [{ when: "priority=1", to: "land-fast" }],
                  else: "land",
                },
                { kind: "land", id: "land-fast", how: "fast-forward" },
              ],
            },
          },
        }),
      );
      const world = worldWith(["ts-fast", "c1"], ["ts-merge", "c2"]);
      world.tasks.set("ts-merge", { ...world.tasks.get("ts-merge")!, priority: 2 });
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1"]);
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;
          yield* settleFibers;
          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1", "c2"]);
          expect(world.proofRuns).toBe(2);
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() =>
          writeFileSync(
            join(policies, "pipelines.json"),
            JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES.worktree } }),
          ),
        ),
      ),
    ),
  );

  it.live("a verdict whose target moved holds the landing and the next tick proves again", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const world = worldWith(["ts-moved", "c1"]);
      let answers = 0;
      world.landing = () =>
        ++answers === 1
          ? { _tag: "Held", reason: "dirty", detail: "main moved while c1 was being verified" }
          : { _tag: "Merged", commit: "m1", base: "t1", verified: true };
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          // The proof is out on its fiber: no verdict yet, so nothing merged.
          expect(world.merged).toEqual([]);

          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;
          expect(world.tasks.get("ts-moved")?.status).toBe("in_progress");
          expect(world.proofsStarted).toEqual(["c1"]);

          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1", "c1"]);
          expect(world.tasks.get("ts-moved")?.status).toBe("done");
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a verdict for a commit that is no longer the approved one is dropped", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const world = worldWith(["ts-rebased", "c1"]);
      world.proofGate = yield* Deferred.make<void>();

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1"]);

          // The branch moved and a new review approved its new tip while the
          // proof of the old one ran.
          world.tasks.set("ts-rebased", approvedAt("ts-rebased", "c2"));
          world.branches.set("foreman/ts-rebased", unmerged("ts-rebased", "c2"));
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;
          yield* dispatcher.tick;

          // The c1 verdict is not read as c2's: c2 is proved on its own.
          expect(world.proofsStarted).toEqual(["c1", "c2"]);
          expect(world.tasks.get("ts-rebased")?.status).toBe("done");
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  it.live("a verdict for a task the plan no longer lands is dropped", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0 });
      const world = worldWith(["ts-away", "c1"]);
      world.proofGate = yield* Deferred.make<void>();
      const policyFile = process.env["FOREMAN_POLICY"] ?? "";
      const policy = readFileSync(policyFile, "utf8");
      const pausing = (paused: boolean) =>
        writeFileSync(
          policyFile,
          JSON.stringify({
            ...JSON.parse(policy),
            projects: { test: { checkout: "/build/test", paused } },
          }),
        );

      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          yield* dispatcher.tick;
          yield* Deferred.succeed(world.proofGate!, undefined);
          yield* settleFibers;

          // The project is paused for a tick, so the plan lands nothing; then
          // it resumes with the same task at the same commit.
          pausing(true);
          yield* dispatcher.tick;
          pausing(false);
          yield* dispatcher.tick;

          // The first verdict was forgotten, so the landing proved again.
          expect(world.proofsStarted).toEqual(["c1", "c1"]);
        }),
      ).pipe(
        Effect.provide(layerFor(world)),
        Effect.ensuring(Effect.sync(() => writeFileSync(policyFile, policy))),
      );
    }),
  );

  it.live(
    "a landing held at a red target takes no heavy slot, and one that verifies takes one",
    () =>
      Effect.gen(function* () {
        usePolicy({ slots: 1, fallback: 0 });
        const world = worldWith(["ts-red", "c1"]);
        world.movedTips.set("main", "t1");
        world.landing = { _tag: "Red", base: "t1", target: "broken", merged: "broken" };

        yield* Dispatcher.use((dispatcher) =>
          Effect.gen(function* () {
            // The first proof verified and found the target red; the next ticks
            // wait on the recorded red tip without proving.
            for (let tick = 0; tick < 5; tick++) yield* dispatcher.tick;
            expect(world.proofsStarted.length).toBeGreaterThan(0);
            expect(world.heavyRuns).toBe(1);
          }),
        ).pipe(Effect.provide(layerFor(world)));
      }),
  );

  // The target's and the merged commit's own scripts/verify decide, so the
  // operator's checkout having none (the project reads no verify) changes
  // nothing: the proof still takes a slot, for the gate, in the proving ground.
  it.live(
    "a landing's heavy run is for the gate, in the proving ground, whatever the operator's checkout keeps",
    () =>
      Effect.gen(function* () {
        usePolicy({ slots: 1, fallback: 0 });
        const world = worldWith(["ts-gate", "c1"]);
        world.verify = undefined;

        yield* Dispatcher.use((dispatcher) =>
          Effect.gen(function* () {
            yield* dispatcher.tick;
            yield* settleFibers;
            expect(world.heavyRequests).toHaveLength(1);
            expect(world.heavyRequests[0]!.argv).toEqual(["./scripts/verify"]);
            expect(world.heavyRequests[0]!.cwd).toMatch(/\/verify\/[^/]+$/);
          }),
        ).pipe(Effect.provide(layerFor(world)));
      }),
  );
});

describe("a fleet that is not running", () => {
  const unmerged = (task: string): Branch => ({
    branch: `foreman/${task}`,
    merged: false,
    empty: false,
    stale: undefined,
    tip: "c1",
  });

  /**
   * A world in which every pass of a running tick has something to write: a
   * settled author whose branch is empty, an approved task to land, a merged branch to
   * sweep, a stale claim to release, a done task's branch to recover, and a
   * queued task to start. The scope names no task, so a running tick would
   * also drop it.
   */
  const busy = () => {
    const settled = item("ts-settled", "in_progress", [], "test", [authorDone("cheap")]);
    const approved = item("ts-approved", "in_progress", [], "test", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
    ]);
    const swept = item("ts-swept", "canceled", []);
    const stale = {
      ...item("ts-stale", "in_progress", [], "test", [authorRun("cheap")]),
      lastActivityAt: new Date(now.getTime() - 48 * 60 * 60 * 1000),
    };
    const abandoned = item("ts-abandoned", "done", [], "test", [authorDone("cheap")]);
    const queued = item("ts-queued", "open", []);
    const world = new World(settled, approved, swept, stale, abandoned, queued);
    world.workers.set(settled.id, worker(settled.id, "author", "settled"));
    for (const task of [approved, abandoned]) {
      world.branches.set(`foreman/${task.id}`, unmerged(task.id));
    }
    // Empty, so the settle pass records the run and sends the task back.
    world.branches.set("foreman/ts-settled", { ...unmerged("ts-settled"), empty: true });
    world.branches.set("foreman/ts-swept", { ...unmerged("ts-swept"), merged: true });
    return world;
  };

  const everything = {
    slots: 5,
    fallback: 100,
    queue: ["ts-nowhere", "ts-queued"],
  };

  const policyText = () => readFileSync(process.env["FOREMAN_POLICY"] ?? "", "utf8");

  it.live("a paused tick writes nothing, whatever the policy would otherwise allow", () =>
    Effect.gen(function* () {
      usePolicy({ ...everything, mode: "paused" });
      const before = policyText();
      const world = busy();

      yield* tick(world);
      yield* tick(world);

      expect(world.writes).toEqual([]);
      expect(policyText()).toBe(before);
    }),
  );

  it.live("a running tick over the same world writes from every pass", () =>
    Effect.gen(function* () {
      // The control for the two above: without it, a seed that gave no pass any
      // work would pass them too.
      usePolicy(everything);
      const before = policyText();
      const world = busy();

      yield* tick(world);

      expect(world.writes).toEqual(
        expect.arrayContaining([
          "repository.mergeBatch",
          "repository.remove",
          "records.release",
          "records.write",
          "fleet.spawn",
        ]),
      );
      expect(policyText()).not.toBe(before);
    }),
  );

  it.live(
    "a running tick drops a closed or gone task from the work queue, and keeps an open one",
    () =>
      Effect.gen(function* () {
        usePolicy({ slots: 5, queue: ["ts-nowhere", "ts-queued"] });
        const world = busy();

        yield* tick(world);

        expect(JSON.parse(policyText()).queue).toEqual(["ts-queued"]);
      }),
  );

  it.live("a project whose tracker does not answer takes no step and orphans no worker", () =>
    Effect.gen(function* () {
      usePolicy(everything);
      const world = busy();
      world.unreachable.add("test");
      world.workers.set("ts-gone", worker("ts-gone", "author", "working"));

      const state = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        return yield* SubscriptionRef.get(dispatcher.state);
      }).pipe(Effect.provide(layerFor(world)));

      expect(world.writes).toEqual([]);
      expect(state.orphans).toEqual([]);
      expect(state.held.map((held) => [held.project, held.reason])).toEqual([
        ["test", "unreachable"],
      ]);
      expect(world.branches.has("foreman/ts-swept")).toBe(true);

      // The control: the same world, once the tracker answers, writes from every pass.
      world.unreachable.clear();
      yield* tick(world);

      expect(world.writes).toEqual(expect.arrayContaining(["repository.remove", "fleet.spawn"]));
    }),
  );

  it.live(
    "a GitHub project reads unreachable while gh is signed out, asked once when the loop starts",
    () =>
      Effect.gen(function* () {
        usePolicy({ ...everything, projects: { test: { tracker: "github" } } });
        const world = busy();
        world.answerGh = (args) =>
          args.join(" ") === "auth status"
            ? { exitCode: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." }
            : { exitCode: 0, stdout: "", stderr: "" };

        // A one-shot reading never runs the loop, so it asks nothing of gh's sign-in.
        yield* tick(world);
        expect(world.ghCalls.filter((args) => args.join(" ") === "auth status")).toHaveLength(0);

        const left = [false];
        const state = yield* Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* dispatcher
            .run(Effect.sync(() => left.shift() ?? true))
            .pipe(Effect.timeout(HANG_GUARD));
          return yield* SubscriptionRef.get(dispatcher.state);
        }).pipe(Effect.scoped, Effect.provide(layerFor(world)));

        const held = state.held.find((one) => one.project === "test");
        expect(held?.reason).toBe("unreachable");
        expect(held?.detail).toContain("not logged into any GitHub hosts");
        expect(state.projects.map((project) => project.name)).toContain("test");
        expect(world.ghCalls.filter((args) => args.join(" ") === "auth status")).toHaveLength(1);
      }),
  );

  it.live("a running tick releases a stale claim only when foreman's agent made it", () =>
    Effect.gen(function* () {
      usePolicy(everything);
      const old = new Date(now.getTime() - 48 * 60 * 60 * 1000);
      const ours = {
        ...item("ts-ours", "in_progress", [], "test", [authorRun("cheap")]),
        lastActivityAt: old,
      };
      // Foreman authored this task earlier, so its claim is one foreman's agent
      // made; a coordinator now works it by hand.
      const byHand = {
        ...item("ts-by-hand", "in_progress", [], "test", [authorRun("cheap")]),
        lastActivityAt: old,
      };
      const world = new World(ours, byHand);
      // The coordinator's agent exited: reclaim reads a gone worker as a vanished
      // one, but a hand-started worker is never foreman's to reclaim.
      world.workers.set(byHand.id, { ...worker(byHand.id, "author", "gone"), owner: "hand" });

      yield* tick(world);

      const released = world.logs
        .filter(([, line]) => line.startsWith("foreman: claim released"))
        .map(([id]) => id);
      expect(released).toEqual([ours.id]);
      expect(world.tasks.get(byHand.id)?.status).toBe("in_progress");
    }),
  );

  it.live("still publishes its reading", () =>
    Effect.gen(function* () {
      usePolicy({ ...everything, mode: "paused" });
      const world = busy();
      const state = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        return yield* SubscriptionRef.get(dispatcher.state);
      }).pipe(Effect.provide(layerFor(world)));

      expect(state.observedAt).toBeDefined();
      // The reading carries MemAvailable; the figure is a hint, never a gate.
      expect(state.availableMemory).toBeGreaterThan(0);
      // The machine reading rides along on the published state.
      expect(state.power?.machine.total).toBeGreaterThan(0);
      expect(state.policy.mode).toBe("paused");
    }),
  );
});

describe("a draining fleet", () => {
  // Draining starts nothing new: the queue and fallback stop, while work
  // already under way (a review to land, a claimed task at its author) goes on.
  const queuedOnly = { slots: 5, fallback: 100, queue: ["ts-queued"] };

  it.live("lands the approved task and starts no queued task", () =>
    Effect.gen(function* () {
      const approved = item("ts-approved", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const queued = item("ts-queued", "open", []);
      const world = new World(approved, queued);
      world.branches.set(`foreman/${approved.id}`, {
        branch: `foreman/${approved.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      usePolicy({ ...queuedOnly, mode: "draining" });

      yield* tick(world);

      expect(world.tasks.get(approved.id)?.status).toBe("done");
      expect(world.spawned).toEqual([]);
      expect(world.tasks.get(queued.id)?.status).toBe("open");
    }),
  );

  it.live("sends a returned task back to its author, and starts no queued task", () =>
    Effect.gen(function* () {
      // A review that returned the task leaves it claimed, waiting at its author.
      const returned = item("ts-returned", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "returned", commit: "c1", open: false }),
      ]);
      const queued = item("ts-queued", "open", []);
      const world = new World(returned, queued);
      usePolicy({ ...queuedOnly, mode: "draining" });

      yield* tick(world);

      expect(world.spawned).toEqual([[returned.id, "author"]]);
    }),
  );

  it.live("the floor says the queued task waits because the fleet is draining", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-queued", "open", []));
      usePolicy({ ...queuedOnly, mode: "draining" });

      const state = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layerFor(world)));

      expect(world.spawned).toEqual([]);
      expect(floorOf(state).stalls?.author).toEqual({
        _tag: "no-input",
        waiting: 1,
        why: "the fleet is draining",
      });
    }),
  );

  it.live("the control: a running tick starts the queued task over the same world", () =>
    Effect.gen(function* () {
      const queued = item("ts-queued", "open", []);
      const world = new World(queued);
      usePolicy({ ...queuedOnly, mode: "running" });

      yield* tick(world);

      expect(world.spawned).toEqual([[queued.id, "author"]]);
    }),
  );
});

describe("quota probing", () => {
  /** A Quota that counts how many times each account was actually asked. */
  const countingQuota = () => {
    let calls = 0;
    const layer = Layer.succeed(Quota, {
      usage: (spends: Spends) =>
        Effect.sync(() => {
          calls += 1;
          return { account: spendsName(spends), plan: undefined, allowances: [] };
        }),
    });
    return { layer, calls: () => calls };
  };

  const layerWith = (quota: Layer.Layer<Quota>, world: World) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        // A rung whose login names its account is one the gate can ask about.
        seatsLayer([testRung("cheap", { harness: "opencode", model: "openai/gpt" })]),
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        quota,
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );

  /** Runs `ticks` ticks over one Dispatcher, so the startup probe counts once. */
  const ticking = (quota: Layer.Layer<Quota>, policy: Record<string, unknown>, ticks: number) => {
    usePolicy(policy);
    return Effect.gen(function* () {
      for (let n = 0; n < ticks; n++) yield* (yield* Dispatcher).tick;
    }).pipe(Effect.provide(layerWith(quota, new World())));
  };

  it.live("the first tick asks whatever the fleet is doing", () =>
    Effect.gen(function* () {
      // "Never read" and "nothing left" look the same on a dashboard, so a fleet
      // that has just started says which one it is before it stops asking.
      const quota = countingQuota();
      yield* ticking(quota.layer, { ...ALLOWED, mode: "paused" }, 1);
      expect(quota.calls()).toBe(1);
    }),
  );

  it.live("a paused fleet stops asking after that first one", () =>
    Effect.gen(function* () {
      const quota = countingQuota();
      yield* ticking(quota.layer, { ...ALLOWED, mode: "paused" }, 3);
      expect(quota.calls()).toBe(1);
    }),
  );

  it.live("a running fleet asks every tick, because the gate reads it", () =>
    Effect.gen(function* () {
      const quota = countingQuota();
      yield* ticking(quota.layer, ALLOWED, 3);
      expect(quota.calls()).toBe(3);
    }),
  );
});

describe("a spent account and the reviewers", () => {
  /** Two rungs on two accounts, so a wall on one leaves the other spendable. */
  const layerFor = (world: World, spent: ReadonlyArray<string>) =>
    layerOn(world, quotaSpending(spent));

  const layerOn = (
    world: World,
    quota: Layer.Layer<Quota>,
    seats = seatsLayer(
      [
        testRung("cheap", { harness: "opencode", model: "openai/gpt" }),
        testRung("dear", { level: 1, harness: "opencode", model: "anthropic/claude" }),
      ],
      [
        testReviewer("cheap", { harness: "opencode", model: "openai/gpt" }),
        testReviewer("dear", { harness: "opencode", model: "anthropic/claude" }),
      ],
    ),
  ) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        seats,
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        quota,
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );

  /** A task whose author finished, waiting to be read. */
  const awaiting = (id: string) => {
    const task = item(id, "in_progress", [], "test", [authorDone("cheap")]);
    const world = new World(task);
    world.workers.set(id, worker(id, "author", "settled"));
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    return world;
  };

  const tickWith = (world: World, spent: ReadonlyArray<string>, slots = 1) => {
    usePolicy({ ...ALLOWED, slots });
    return Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
      Effect.provide(layerFor(world, spent)),
    );
  };

  describe("the floor's stalls over spent accounts", () => {
    const CHEAP = testRung("cheap", { harness: "opencode", model: "openai/gpt" });
    const DEAR = testRung("dear", { level: 1, harness: "opencode", model: "anthropic/claude" });
    const BOTH = ["openai subscription", "anthropic subscription"];

    /** The floor after one tick over `world` with these accounts spent and this ladder. */
    const floorWith = (world: World, quota: Layer.Layer<Quota>, ladder: Ladder = [CHEAP, DEAR]) => {
      usePolicy({ ...ALLOWED, slots: 1 });
      return Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(
        Effect.provide(
          layerOn(
            world,
            quota,
            seatsLayer(ladder, [
              testReviewer("cheap", { harness: "opencode", model: "openai/gpt" }),
              testReviewer("dear", { harness: "opencode", model: "anthropic/claude" }),
            ]),
          ),
        ),
        Effect.map(floorOf),
      );
    };

    /** The example drawing with its block of `role` pinned to the seat `model`. */
    const pin = (role: "author" | "review", model: string) =>
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({
          pipelines: {
            test: {
              nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
                node.kind === "agent" && node.role === role ? { ...node, model } : node,
              ),
            },
          },
        }),
      );

    const pinAuthor = (model: string) => pin("author", model);

    const fresh = () => new World(item("ts-fresh", "open", []));

    const SOON = new Date("2036-01-01T00:00:10Z");
    const LATER = new Date("2036-01-01T00:00:20Z");

    /** Both accounts spent: cheap's resets at `SOON`, dear's at `LATER`. */
    const bothSpent = Layer.succeed(Quota, {
      usage: (spends: Spends) =>
        Effect.succeed({
          account: spendsName(spends),
          plan: undefined,
          allowances: [
            {
              window: "weekly",
              usedPercent: 100,
              resetsAt: spendsName(spends) === "openai subscription" ? SOON : LATER,
            },
          ],
        }),
    });
    const onDear = {
      _tag: "no-power",
      accounts: ["anthropic subscription"],
      freeAt: LATER.toISOString(),
    };

    it.live("a small task waits on every rung's account, and returns with the first", () =>
      Effect.gen(function* () {
        const world = new World(item("ts-small", "open", ["size:1"]));
        const { stalls, slots } = yield* floorWith(world, bothSpent);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual({
          _tag: "no-power",
          accounts: BOTH,
          freeAt: SOON.toISOString(),
        });
        expect(slots).toEqual([{ task: null, stall: stalls?.author }]);
      }),
    );

    it.live("a task with no size waits only on the rungs above the bottom level", () =>
      Effect.gen(function* () {
        // Its start level is above cheap, so cheap's account coming back starts nothing.
        const world = fresh();
        const { stalls, slots } = yield* floorWith(world, bothSpent);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual(onDear);
        expect(slots).toEqual([{ task: null, stall: onDear }]);
      }),
    );

    it.live("a task that climbed past a failed rung does not wait on that rung's account", () =>
      Effect.gen(function* () {
        const world = new World({
          ...item("ts-climbed", "open", ["size:1"]),
          charges: [charged("cheap")],
        });
        const { stalls } = yield* floorWith(world, bothSpent);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual(onDear);
      }),
    );

    it.live("a review does not wait on the account of a reviewer that failed it", () =>
      Effect.gen(function* () {
        const world = awaiting("ts-unread");
        world.tasks.set(
          "ts-unread",
          withRuns(world.tasks.get("ts-unread")!, [
            reviewRun("cheap", { open: false, ending: "stopped" }),
          ]),
        );
        const { stalls } = yield* floorWith(world, bothSpent);

        expect(world.spawned).toEqual([]);
        expect(stalls?.review).toEqual(onDear);
      }),
    );

    it.live("one rung whose account can pay keeps the author stage working", () =>
      Effect.gen(function* () {
        const world = fresh();
        const { stalls, slots } = yield* floorWith(world, quotaSpending(["openai subscription"]));

        expect(world.spawned).toEqual([["ts-fresh", "author"]]);
        expect(stalls?.author).toEqual({ _tag: "working" });
        expect(slots).toEqual([{ task: "ts-fresh", stall: { _tag: "working" } }]);
      }),
    );

    it.live("a block pinned to one rung has no power on that rung's account alone", () =>
      Effect.gen(function* () {
        pinAuthor("cheap");
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(["openai subscription"]));

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual({
          _tag: "no-power",
          accounts: ["openai subscription"],
          freeAt: null,
        });
      }),
    );

    it.live("an account whose usage cannot be read is never spent", () =>
      Effect.gen(function* () {
        const world = fresh();
        const unreadable = Layer.succeed(Quota, {
          usage: (spends: Spends) =>
            Effect.fail(
              new QuotaError({
                account: spendsName(spends),
                detail: "no usage source",
                permanent: true,
              }),
            ),
        });
        const { stalls } = yield* floorWith(world, unreadable, [CHEAP]);

        expect(world.spawned).toEqual([["ts-fresh", "author"]]);
        expect(stalls?.author).toEqual({ _tag: "working" });
      }),
    );

    it.live("an unmetered rung on a spent account still works", () =>
      Effect.gen(function* () {
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(["openai subscription"]), [
          { ...CHEAP, unmetered: true },
        ]);

        expect(world.spawned).toEqual([["ts-fresh", "author"]]);
        expect(stalls?.author).toEqual({ _tag: "working" });
      }),
    );

    it.live("fallback work whose own rung could run waits on every spent account", () =>
      Effect.gen(function* () {
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(BOTH), [
          { ...CHEAP, unmetered: true },
        ]);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual({ _tag: "no-power", accounts: BOTH, freeAt: null });
      }),
    );

    it.live("a review pinned to one reviewer has no power on that reviewer's account alone", () =>
      Effect.gen(function* () {
        pin("review", "dear");
        const spent = yield* floorWith(
          awaiting("ts-reads"),
          quotaSpending(["anthropic subscription"]),
        );
        expect(spent.stalls?.review).toEqual({
          _tag: "no-power",
          accounts: ["anthropic subscription"],
          freeAt: null,
        });

        const world = awaiting("ts-read");
        world.workers.delete("ts-read");
        const other = yield* floorWith(world, quotaSpending(["openai subscription"]));
        expect(world.spawned).toEqual([["ts-read", "review"]]);
        expect(other.stalls?.review).toEqual({ _tag: "working" });
      }),
    );

    it.live("a retired rung's account is not one the author stage waits on", () =>
      Effect.gen(function* () {
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(BOTH), [
          CHEAP,
          { ...DEAR, enabled: false },
        ]);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual({
          _tag: "no-power",
          accounts: ["openai subscription"],
          freeAt: null,
        });
      }),
    );

    it.live("a block pinned to a rung that may not author waits on the ladder, not on power", () =>
      Effect.gen(function* () {
        pinAuthor("dear");
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(["openai subscription"]), [
          CHEAP,
          { ...DEAR, enabled: false },
        ]);

        expect(world.spawned).toEqual([]);
        expect(stalls?.author).toEqual({
          _tag: "no-input",
          waiting: 1,
          why: "author has no seat it may draw",
        });
      }),
    );

    it.live("a project whose pipeline is stopped has no stage that waits on power", () =>
      Effect.gen(function* () {
        pinAuthor("no-such-rung");
        const world = fresh();
        const { stalls } = yield* floorWith(world, quotaSpending(BOTH));
        const idle = { _tag: "no-input", waiting: 0, why: null };

        expect(world.spawned).toEqual([]);
        expect(stalls).toEqual({
          queue: idle,
          author: idle,
          review: idle,
          proof: idle,
          landing: idle,
        });
      }),
    );

    it.live(
      "a task its own agent stopped on a usage wall has no power, and names that account",
      () =>
        Effect.gen(function* () {
          // The reading shows the account with room: only the task's run records the wall.
          const world = new World(
            item("ts-walled", "open", [], "test", [
              authorRun("cheap", { open: false, ending: "walled" }),
            ]),
          );
          const { stalls } = yield* floorWith(world, quotaSpending([]), [CHEAP]);

          expect(world.spawned).toEqual([]);
          expect(stalls?.author).toEqual({
            _tag: "no-power",
            accounts: ["openai subscription"],
            freeAt: null,
          });
        }),
    );
  });

  it.live("spreads one tick's slots across accounts rather than stacking them", () =>
    Effect.gen(function* () {
      // Every free slot reads the same allowances, so without spreading the whole
      // burst takes the cheapest rung — and spends one account until it dies.
      const world = new World(
        item("ts-one", "open", ["size:1"]),
        item("ts-two", "open", ["size:1"]),
      );
      yield* tickWith(world, [], 2);

      expect(world.spawned).toEqual([
        ["ts-one", "author"],
        ["ts-two", "author"],
      ]);
      const rungs = world.tasks.values().map((task) => authoredBy(task));
      expect(new Set(rungs)).toEqual(new Set(["cheap", "dear"]));
    }),
  );

  it.live("starts a lone size-1 task on the bottom rung", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-small", "open", ["size:1"]));
      yield* tickWith(world, [], 1);
      expect(authoredBy(world.tasks.get("ts-small")!)).toBe("cheap");
    }),
  );

  it.live("starts a lone size-3 task one level above the bottom rung", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-big", "open", ["size:3"]));
      yield* tickWith(world, [], 1);
      expect(authoredBy(world.tasks.get("ts-big")!)).toBe("dear");
    }),
  );

  it.live("starts a lone unlabeled task one level above the bottom rung", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-unsized", "open", []));
      yield* tickWith(world, [], 1);
      expect(authoredBy(world.tasks.get("ts-unsized")!)).toBe("dear");
    }),
  );

  it.live("reviews with a reviewer on another account rather than waiting on money", () =>
    Effect.gen(function* () {
      // "cheap" wrote it on openai, and the wall on openai says nothing about
      // "dear", which reads on anthropic.
      const world = awaiting("ts-skips");
      yield* tickWith(world, ["openai subscription"]);

      expect(world.spawned).toEqual([["ts-skips", "review"]]);
      expect(reviewerOf(world, "ts-skips")).toBe("dear");
    }),
  );

  it.live("leaves the task alone when every reviewer's account is spent", () =>
    Effect.gen(function* () {
      const world = awaiting("ts-walled");
      yield* tickWith(world, ["openai subscription", "anthropic subscription"]);

      // No reviewer, and nothing written: the rung is untouched and no attempt is
      // counted, so the task is read again unchanged once an allowance resets.
      expect(world.spawned).toEqual([]);
      expect(world.tasks.get("ts-walled")?.labels).toEqual([]);
      expect(world.tasks.get("ts-walled")?.charges).toEqual([]);
      expect(world.tasks.get("ts-walled")?.status).toBe("in_progress");
    }),
  );

  it.live("substitutes a reviewer without climbing the task's own rung", () =>
    Effect.gen(function* () {
      // A dearer reviewer is what the wallet forced, not what the work earned, so
      // the task keeps the rung it had and its next author is unchanged.
      const task = item("ts-rung", "in_progress", [], "test", [
        stoppedRun("cheap"),
        authorDone("cheap"),
      ]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "settled"));
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tickWith(world, ["openai subscription"]);

      expect(world.tasks.get(task.id)?.labels).toEqual([]);
      expect(world.tasks.get(task.id)?.charges).toEqual([]);
      expect(attemptsOf(world.tasks.get(task.id)!, ["cheap"])).toBe(1);
      expect(reviewerOf(world, task.id)).toBe("dear");
    }),
  );

  it.live(
    "reads with another model first, and with the author's own model when no other can pay",
    () =>
      Effect.gen(function* () {
        const other = awaiting("ts-other");
        yield* tickWith(other, []);
        expect(reviewerOf(other, "ts-other")).toBe("dear");

        const same = awaiting("ts-same");
        yield* tickWith(same, ["anthropic subscription"]);
        expect(reviewerOf(same, "ts-same")).toBe("cheap");
      }),
  );

  it.live("takes the cheapest rung nothing has recorded against the task", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-fresh", "open", ["size:1"]));
      yield* tickWith(world, []);

      expect(world.spawned).toEqual([["ts-fresh", "author"]]);
      expect(authoredBy(world.tasks.get("ts-fresh")!)).toBe("cheap");
    }),
  );

  it.live("dispatches an issue id, `<project>#<number>`, into a worktree of that name", () =>
    Effect.gen(function* () {
      const world = new World(item("test#7", "open", []));
      yield* tickWith(world, []);

      expect(world.spawned).toEqual([["test#7", "author"]]);
      expect(world.opened[0]).toMatch(/\/worktrees\/test\/foreman-test-7$/);
    }),
  );

  it.live("dispatches a Linear issue id, `<project>#<identifier>`, and lands it locally", () =>
    Effect.gen(function* () {
      const world = new World(item("test#ENG-7", "open", []));
      yield* tickWith(world, []);
      expect(world.spawned).toEqual([["test#ENG-7", "author"]]);
      expect(world.opened[0]).toMatch(/\/worktrees\/test\/foreman-test-ENG-7$/);

      const task = item("test#ENG-8", "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const landing = new World(task);
      landing.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      yield* tick(landing);
      expect(landing.tasks.get(task.id)?.status).toBe("done");
      expect(landing.closed).toContain(task.id);
    }),
  );

  it.live("takes the rung above a recorded failure", () =>
    Effect.gen(function* () {
      const world = new World({ ...item("ts-failed", "open", []), charges: [charged("cheap")] });
      yield* tickWith(world, []);

      expect(authoredBy(world.tasks.get("ts-failed")!)).toBe("dear");
    }),
  );

  it.live("steps an author over a spent account rather than parking the task", () =>
    Effect.gen(function* () {
      // Nothing is recorded against the task: the wall is the wallet's, so the
      // cheap rung is chosen again the moment the account resets.
      const world = new World(item("ts-money", "open", []));
      yield* tickWith(world, ["openai subscription"]);

      expect(authoredBy(world.tasks.get("ts-money")!)).toBe("dear");
      expect(failuresOf(world.tasks.get("ts-money")!)).toEqual([]);
    }),
  );

  it.live("waits in the queue when every rung is walled, and records nothing", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-broke", "open", []));
      yield* tickWith(world, ["openai subscription", "anthropic subscription"]);

      expect(world.spawned).toEqual([]);
      expect(world.tasks.get("ts-broke")?.status).toBe("open");
      expect(world.tasks.get("ts-broke")?.labels).toEqual([]);
      expect(world.tasks.get("ts-broke")?.charges).toEqual([]);
      expect(world.tasks.get("ts-broke")?.parked).toBeUndefined();
    }),
  );

  describe("a break", () => {
    const WEEK = 7 * 24 * 60 * 60_000;
    const sinceStart = (used: number, elapsed: number) => ({ used, elapsed });

    /**
     * A Quota where every account (or each of `only`) has spent `used` percent of a week that is
     * `elapsed` of the way through, judged against the clock the tick reads.
     */
    const weekAt = (
      clock: () => number,
      { used, elapsed }: { used: number; elapsed: number },
      only?: ReadonlyArray<string>,
    ) =>
      Layer.succeed(Quota, {
        usage: (spends: Spends) =>
          Effect.succeed({
            account: spendsName(spends),
            plan: undefined,
            allowances:
              only !== undefined && !only.includes(spendsName(spends))
                ? []
                : [
                    {
                      window: "seven_day",
                      usedPercent: used,
                      minutes: WEEK / 60_000,
                      resetsAt: new Date(clock() + WEEK * (1 - elapsed)),
                    },
                  ],
          }),
      });

    /** One tick, then the reading it published. */
    const tickOn = (world: World, quota: Layer.Layer<Quota>) => {
      usePolicy({ ...ALLOWED, slots: 1 });
      return Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layerOn(world, quota)));
    };

    const approved = (id: string) => {
      const task = item(id, "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(task);
      world.branches.set(`foreman/${id}`, {
        branch: `foreman/${id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      return world;
    };

    it.live(
      "starts no author while every author seat is on break, and still lands an approved task",
      () =>
        Effect.gen(function* () {
          // 12% of the week spent in the first 5.5% of it.
          const world = approved("ts-lands");
          world.tasks.set("ts-fresh", item("ts-fresh", "open", []));
          const state = yield* tickOn(world, weekAt(Date.now, sinceStart(12, 0.055)));

          expect(world.spawned).toEqual([]);
          expect(world.tasks.get("ts-fresh")?.status).toBe("open");
          expect(world.tasks.get("ts-lands")?.status).toBe("done");
          expect(world.tasks.get("ts-fresh")?.charges).toEqual([]);
          // The reading carries the break: it ends once 12% of the week has passed.
          const ends = state.providers.map((provider) => provider.onBreak?.until.getTime());
          expect(ends).toHaveLength(2);
          for (const end of ends) {
            expect(end).toBeGreaterThan(Date.now());
            expect(end).toBeLessThan(Date.now() + WEEK * 0.07);
          }
        }),
    );

    it.live("starts the author once the clock has caught up with the spend", () =>
      Effect.gen(function* () {
        // The same account 13% of the way through: 12% used is on pace.
        const world = new World(item("ts-after", "open", []));
        const state = yield* tickOn(world, weekAt(Date.now, sinceStart(12, 0.13)));

        expect(world.spawned).toEqual([["ts-after", "author"]]);
        expect(state.providers.every((provider) => provider.onBreak === undefined)).toBe(true);
      }),
    );

    it.live(
      "holds a window at 5% elapsed and 9% used off break, and puts it on break at 12% used",
      () =>
        Effect.gen(function* () {
          const calm = new World(item("ts-calm", "open", []));
          yield* tickOn(calm, weekAt(Date.now, sinceStart(9, 0.05)));
          expect(calm.spawned).toEqual([["ts-calm", "author"]]);

          const hot = new World(item("ts-hot", "open", []));
          yield* tickOn(hot, weekAt(Date.now, sinceStart(12, 0.05)));
          expect(hot.spawned).toEqual([]);
        }),
    );

    it.live("still reviews a task waiting at review while every account is on break", () =>
      Effect.gen(function* () {
        const world = awaiting("ts-reads");
        yield* tickOn(world, weekAt(Date.now, sinceStart(12, 0.055)));

        expect(world.spawned).toEqual([["ts-reads", "review"]]);
      }),
    );

    describe("the floor's stalls", () => {
      it.live(
        "an author stage on break has no power until the break ends, and the queue's output waits on it",
        () =>
          Effect.gen(function* () {
            const world = new World(item("ts-fresh", "open", []));
            const state = yield* tickOn(world, weekAt(Date.now, sinceStart(12, 0.055)));
            const { stalls, slots } = floorOf(state);

            expect(world.spawned).toEqual([]);
            // The task has no size, so it starts above cheap's level.
            expect(stalls?.author).toMatchObject({
              _tag: "no-power",
              accounts: ["anthropic subscription"],
            });
            const back = stalls?.author._tag === "no-power" ? stalls.author.freeAt : null;
            expect(Date.parse(back ?? "")).toBeGreaterThan(Date.now());
            expect(stalls?.queue).toEqual({ _tag: "output-full", waitsOn: "author" });
            expect(stalls?.review).toEqual({ _tag: "no-input", waiting: 0, why: null });
            expect(slots).toEqual([{ task: null, stall: stalls?.author }]);
          }),
      );

      it.live(
        "a rung on break beside a spent lower rung names both accounts, and returns with the first",
        () =>
          Effect.gen(function* () {
            // A size:1 task takes cheap when its account resets, before dear's break ends.
            const reset = new Date(Date.now() + 3_600_000);
            const quota = Layer.succeed(Quota, {
              usage: (spends: Spends) =>
                Effect.succeed({
                  account: spendsName(spends),
                  plan: undefined,
                  allowances:
                    spendsName(spends) === "openai subscription"
                      ? [{ window: "monthly", usedPercent: 100, resetsAt: reset }]
                      : [
                          {
                            window: "seven_day",
                            usedPercent: 12,
                            minutes: WEEK / 60_000,
                            resetsAt: new Date(Date.now() + WEEK * (1 - 0.055)),
                          },
                        ],
                }),
            });
            const world = new World(item("ts-small", "open", ["size:1"]));
            const { stalls, slots } = floorOf(yield* tickOn(world, quota));

            expect(world.spawned).toEqual([]);
            expect(stalls?.author).toEqual({
              _tag: "no-power",
              accounts: ["openai subscription", "anthropic subscription"],
              freeAt: reset.toISOString(),
            });
            expect(slots).toEqual([{ task: null, stall: stalls?.author }]);
          }),
      );

      it.live("a review on the one reviewer, whose account is on break, works", () =>
        Effect.gen(function* () {
          // The author's pane has closed, so the review's slot is free in the reading.
          const world = awaiting("ts-reads");
          world.workers.delete("ts-reads");
          usePolicy({ ...ALLOWED, slots: 1 });
          const state = yield* Dispatcher.use((dispatcher) =>
            dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
          ).pipe(
            Effect.provide(
              layerOn(
                world,
                weekAt(Date.now, sinceStart(12, 0.055)),
                seatsLayer(
                  [testRung("cheap", { harness: "opencode", model: "openai/gpt" })],
                  [testReviewer("cheap", { harness: "opencode", model: "openai/gpt" })],
                ),
              ),
            ),
          );
          const { stalls, slots } = floorOf(state);

          expect(world.spawned).toEqual([["ts-reads", "review"]]);
          expect(stalls?.review).toEqual({ _tag: "working" });
          expect(slots).toEqual([{ task: "ts-reads", stall: { _tag: "working" } }]);
        }),
      );

      it.live("an approved task lands while the author stage has no power", () =>
        Effect.gen(function* () {
          const world = approved("ts-lands");
          world.tasks.set("ts-fresh", item("ts-fresh", "open", []));
          const state = yield* tickOn(world, weekAt(Date.now, sinceStart(12, 0.055)));
          const { stalls } = floorOf(state);

          expect(world.tasks.get("ts-lands")?.status).toBe("done");
          expect(stalls?.landing).toEqual({ _tag: "working" });
          expect(stalls?.author._tag).toBe("no-power");
        }),
      );
    });

    describe("foreman queue's line", () => {
      const notes = (
        quota: Layer.Layer<Quota>,
        world = new World(),
        registry = registryOf(
          [
            testRung("cheap", { harness: "opencode", model: "openai/gpt" }),
            testRung("dear", { level: 1, harness: "opencode", model: "anthropic/claude" }),
          ],
          [],
        ),
      ) =>
        breakNotes.pipe(
          Effect.provide(
            Layer.mergeAll(
              quota,
              Layer.succeed(Records, world.records),
              Layer.succeed(Settings, testSettings()),
              registry,
            ),
          ),
        );

      it.live("names the account and the end when every lowest-level rung is on break", () =>
        Effect.gen(function* () {
          const lines = yield* notes(
            weekAt(Date.now, sinceStart(12, 0.055), ["openai subscription"]),
          );

          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain("no author starts: openai subscription on break until");
          expect(lines[0]).toContain("seven_day 12% used, 5% elapsed");
        }),
      );

      it.live("names a usage wall's hold on an account with no readable quota", () =>
        Effect.gen(function* () {
          const world = new World();
          // Both rungs walled: the author has nowhere to climb, so it waits.
          for (const [id, rung] of [
            [1, "cheap"],
            [2, "dear"],
          ] as const) {
            world.closedRuns.push({
              ...landedRun(id, "ts-walled", new Date(Date.now() - 60 * 60_000)),
              rung: Option.some(rung),
              ending: Option.some("walled"),
              outcome: Option.none(),
              wall: Option.some("Free usage limit reached."),
            });
          }
          const unreadable = Layer.succeed(Quota, {
            usage: (spends: Spends) =>
              Effect.fail(
                new QuotaError({
                  account: spendsName(spends),
                  detail: "no usage source",
                  permanent: true,
                }),
              ),
          });
          const lines = yield* notes(
            unreadable,
            world,
            registryOf(
              [
                testRung("cheap", { harness: "opencode", model: "opencode/free-a" }),
                testRung("dear", { level: 1, harness: "opencode", model: "opencode/free-b" }),
              ],
              [],
            ),
          );

          expect(lines.length).toBeGreaterThan(0);
          expect(lines.join("\n")).toContain("Free usage limit reached.");
        }),
      );

      it.live("names a hold a reviewer's wall started", () =>
        Effect.gen(function* () {
          const world = new World();
          for (const [id, rung] of [
            [1, "cheap"],
            [2, "dear"],
          ] as const) {
            world.closedRuns.push({
              ...landedRun(id, "ts-walled", new Date(Date.now() - 60 * 60_000)),
              work: "review",
              rung: Option.some(rung),
              ending: Option.some("walled"),
              outcome: Option.none(),
              wall: Option.some("Free usage limit reached."),
            });
          }
          const unreadable = Layer.succeed(Quota, {
            usage: (spends: Spends) =>
              Effect.fail(
                new QuotaError({
                  account: spendsName(spends),
                  detail: "no usage source",
                  permanent: true,
                }),
              ),
          });
          const lines = yield* notes(
            unreadable,
            world,
            registryOf(
              [
                testRung("cheap", { harness: "opencode", model: "opencode/free-a" }),
                testRung("dear", { level: 1, harness: "opencode", model: "opencode/free-b" }),
              ],
              [
                testReviewer("cheap", { harness: "opencode", model: "opencode/free-a" }),
                testReviewer("dear", { harness: "opencode", model: "opencode/free-b" }),
              ],
            ),
          );

          expect(lines.join("\n")).toContain("Free usage limit reached.");
        }),
      );

      it.live("prints nothing when the accounts are on pace", () =>
        Effect.gen(function* () {
          expect(yield* notes(weekAt(Date.now, sinceStart(12, 0.5)))).toEqual([]);
        }),
      );

      it.live("prints nothing when only a dearer level is on break", () =>
        Effect.gen(function* () {
          expect(
            yield* notes(weekAt(Date.now, sinceStart(12, 0.055), ["anthropic subscription"])),
          ).toEqual([]);
        }),
      );
    });

    it.live("does not climb to a dearer level to get round a break", () =>
      Effect.gen(function* () {
        const world = new World(item("ts-one", "open", ["size:1"]));
        const quota = weekAt(Date.now, sinceStart(12, 0.055), ["openai subscription"]);
        yield* tickOn(world, quota);

        expect(world.spawned).toEqual([]);
      }),
    );

    it.live(
      "an author-enabled free peer takes the same-level slot from Go while Go is on break",
      () =>
        Effect.gen(function* () {
          const world = new World(item("ts-go-break-free-peer", "open", []));
          const peers: Ladder = [
            testRung("go", { harness: "opencode", model: "opencode-go/paid-model", level: 0 }),
            testRung("free", {
              harness: "opencode",
              model: "opencode/free-model",
              level: 0,
              unmetered: true,
            }),
          ];
          const quota = weekAt(Date.now, sinceStart(58, 0.23), ["opencode go"]);

          expect(peers.map(({ author }) => author)).toEqual([true, true]);
          usePolicy({ ...ALLOWED, slots: 1, queue: ["ts-go-break-free-peer"] });
          const state = yield* Effect.gen(function* () {
            const dispatcher = yield* Dispatcher;
            yield* dispatcher.tick;
            return yield* SubscriptionRef.get(dispatcher.state);
          }).pipe(Effect.provide(layerOn(world, quota, seatsLayer(peers))));

          expect(world.spawned).toEqual([["ts-go-break-free-peer", "author"]]);
          expect(authoredBy(world.tasks.get("ts-go-break-free-peer")!)).toBe("free");
          expect(
            state.providers.find(({ account }) => account === "opencode go")?.onBreak,
          ).toBeDefined();
        }),
    );

    it.live(
      "repeated 429 readings preserve an active break until reset, then dispatch that rung",
      () =>
        Effect.gen(function* () {
          const task = item("ts-retry-break", "open", []);
          const world = new World(task);
          const peers: Ladder = [
            testRung("codex-luna", { harness: "codex", model: "openai/gpt", level: 2 }),
            testRung("haiku", { harness: "claude", model: "anthropic/claude-haiku", level: 2 }),
          ];
          const startAt = Date.parse("2026-12-15T15:00:00Z");
          const breakEnd = startAt + 60_000;
          const windowStart = breakEnd - (WEEK * 20) / 100;
          const resetsAt = windowStart + WEEK;
          let anthropicReads = 0;
          const quota = Layer.succeed(Quota, {
            usage: (spends: Spends) =>
              Effect.gen(function* () {
                const account = spendsName(spends);
                const now = yield* Clock.currentTimeMillis;
                if (account === "anthropic subscription") {
                  anthropicReads += 1;
                  if (anthropicReads > 1 && now < breakEnd) {
                    return yield* Effect.fail(
                      new QuotaError({
                        account,
                        detail: "429 rate limited",
                        permanent: false,
                      }),
                    );
                  }
                  return {
                    account,
                    plan: undefined,
                    allowances:
                      now >= breakEnd
                        ? [
                            {
                              window: "seven_day",
                              usedPercent: 0,
                              minutes: WEEK / 60_000,
                              resetsAt: new Date(resetsAt),
                            },
                          ]
                        : [
                            {
                              window: "seven_day",
                              usedPercent: 20,
                              minutes: WEEK / 60_000,
                              resetsAt: new Date(resetsAt),
                            },
                          ],
                  };
                }
                return {
                  account,
                  plan: undefined,
                  allowances:
                    account === "openai subscription"
                      ? [
                          {
                            window: "weekly",
                            usedPercent: 100,
                            resetsAt: new Date("2036-01-01T00:00:00Z"),
                          },
                        ]
                      : [],
                };
              }),
          });

          usePolicy({ ...ALLOWED, slots: 1 });
          const result = yield* Effect.gen(function* () {
            yield* TestClock.setTime(startAt);
            const dispatcher = yield* Dispatcher;
            yield* dispatcher.tick;
            let state = yield* SubscriptionRef.get(dispatcher.state);
            expect(world.spawned).toEqual([]);
            expect(
              state.providers
                .find(({ account }) => account === "anthropic subscription")
                ?.onBreak?.until.getTime(),
            ).toBe(breakEnd);
            expect(
              state.providers.find(({ account }) => account === "anthropic subscription")
                ?.unreadable,
            ).toBeUndefined();

            for (const advance of [20_000, 20_000, 19_000]) {
              yield* TestClock.adjust(Duration.millis(advance));
              yield* dispatcher.tick;
              state = yield* SubscriptionRef.get(dispatcher.state);
              expect(world.spawned).toEqual([]);
              expect(
                state.providers
                  .find(({ account }) => account === "anthropic subscription")
                  ?.onBreak?.until.getTime(),
              ).toBe(breakEnd);
              expect(
                state.providers.find(({ account }) => account === "anthropic subscription")
                  ?.unreadable,
              ).toBe("429 rate limited");
            }

            yield* TestClock.adjust(Duration.seconds(1));
            yield* dispatcher.tick;
            state = yield* SubscriptionRef.get(dispatcher.state);
            return state;
          }).pipe(
            Effect.provide(
              Layer.merge(layerOn(world, quota, seatsLayer(peers)), TestClock.layer()),
            ),
          );

          expect(anthropicReads).toBe(5);
          expect(world.spawned).toEqual([[task.id, "author"]]);
          expect(authoredBy(world.tasks.get(task.id)!)).toBe("haiku");
          expect(
            result.providers.find(({ account }) => account === "anthropic subscription")?.onBreak,
          ).toBeUndefined();
        }),
    );
  });

  it.live("dispatches nothing for a task every rung has failed", () =>
    Effect.gen(function* () {
      // The ladder is exhausted by evidence, which is the operator's column —
      // and unlike a wall, no reset clears it.
      const world = new World({
        ...item("ts-exhausted", "open", []),
        charges: [charged("cheap"), charged("dear")],
      });
      yield* tickWith(world, []);

      expect(world.spawned).toEqual([]);
      expect(world.tasks.get("ts-exhausted")?.status).toBe("open");
    }),
  );

  it.live("records the rung that ran, not the one that comes next", () =>
    Effect.gen(function* () {
      // A reviewer sending work back is a judgement about the model that wrote
      // the code, so what lands on the task is that model's failure.
      const task = item("ts-sent-back", "open", [], "test", [
        authorDone("cheap"),
        reviewRun("dear", { ending: "returned", commit: "c1" }),
      ]);
      const world = new World(task);
      world.workers.set(task.id, {
        ...worker(task.id, "review", "settled"),
        repository: "/build/test",
      });
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tickWith(world, []);

      expect(failuresOf(world.tasks.get(task.id)!)).toEqual(["cheap"]);
    }),
  );
});

describe("unassign", () => {
  it.live("ends a stale review with no failure, so the same rung may review again", () =>
    Effect.gen(function* () {
      const task = item("ts-stale", "open", [], "test", [authorDone("low"), reviewRun("mid")]);
      const world = new World(task);

      yield* Dispatcher.use((dispatcher) => dispatcher.unassign(task)).pipe(
        Effect.provide(layerFor(world)),
      );

      const runs = world.tasks.get(task.id)?.runs ?? [];
      expect(runs.at(-1)).toMatchObject({
        rung: Option.some("mid"),
        open: false,
        ending: Option.some("released"),
      });
      expect(reviewFailedBy({ runs })).toEqual([]);
    }),
  );
});

describe("a usage wall", () => {
  /** A free opencode rung, cheapest, then a rung on another account. */
  const ladder: Ladder = [
    {
      name: "free",
      harness: "opencode",
      level: 0,
      model: "opencode/free-model",
      spends: spendsUnder("opencode", "opencode/free-model"),
      enabled: true,
      author: true,
      unmetered: false,
    },
    {
      name: "dear",
      harness: "test",
      level: 1,
      model: "anthropic/claude",
      spends: spendsUnder("test", "anthropic/claude"),
      enabled: true,
      author: true,
      unmetered: false,
    },
  ];
  /** The same two models as reviewers, each named after its rung. */
  const reviewers: ReadonlyArray<Reviewer> = [
    {
      name: "free",
      harness: "opencode",
      model: "opencode/free-model",
      spends: spendsUnder("opencode", "opencode/free-model"),
      thinking: "high",
      unmetered: false,
    },
    {
      name: "dear",
      harness: "test",
      model: "anthropic/claude",
      spends: spendsUnder("test", "anthropic/claude"),
      thinking: "high",
      unmetered: false,
    },
  ];
  const seats = { ladder, reviewers };
  const layerFor = (world: World, useLadder = ladder, useReviewers = reviewers) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        seatsLayer(useLadder, useReviewers),
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        Layer.succeed(Quota, {
          usage: (spends: Spends) =>
            Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
        }),
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );

  const tick = (world: World, useLadder = ladder, useReviewers = reviewers) =>
    Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
      Effect.provide(layerFor(world, useLadder, useReviewers)),
    );

  /** An author that stopped on the free rung, with its worktree holding edits. */
  const stoppedOn = (id: string, screen: string, dirty: boolean) => {
    const task = item(id, "in_progress", [], "test", [authorRun("free")]);
    const world = new World(task);
    world.workers.set(id, { ...worker(id, "author", "settled"), repository: "/build/test" });
    if (dirty) world.dirty.add(`/worktree/${id}`);
    world.screens.set(id, screen);
    return world;
  };

  it.live("hands the task to another account and keeps its work, its attempts and its rung", () =>
    Effect.gen(function* () {
      const world = stoppedOn(
        "ts-walled",
        [
          "› ship the handoff",
          "",
          "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to",
          "",
          "  ctrl+p commands",
        ].join("\n"),
        true,
      );

      yield* tick(world);

      const walled = world.tasks.get("ts-walled")!;
      expect(world.commits).toHaveLength(1);
      expect(world.commits[0]).toContain("stopped on a usage limit before verifying");
      expect(walledBy(walled, seats)).toEqual([{ _tag: "Account", account: "opencode zen" }]);
      expect(attemptsOf(walled, ["free"])).toBe(0);
      expect(failuresOf(walled)).toEqual([]);
      expect(world.tasks.get("ts-walled")?.runs[0]).toMatchObject({
        open: false,
        ending: Option.some("walled"),
      });
      expect(world.logs.map(([, message]) => message).join("\n")).toContain("opencode");
      // Settle runs before fill in the same tick, so the next author is already
      // dispatched onto the rung on the other account.
      expect(authoredBy(world.tasks.get("ts-walled")!)).toBe("dear");
      expect(world.spawned).toContainEqual(["ts-walled", "author"]);
    }),
  );

  it.live("a second task skips the account a wall held, and takes the next rung", () =>
    Effect.gen(function* () {
      // Sized 1 so the author starts at the bottom rung, the free one the wall held.
      const world = new World(item("ts-next", "open", ["size:1"]));
      // The walled run an earlier task ended on the free rung, an hour ago.
      const closedAt = new Date(Date.now() - 60 * 60_000);
      world.closedRuns.push({
        ...landedRun(1, "ts-walled", closedAt),
        rung: Option.some("free"),
        ending: Option.some("walled"),
        outcome: Option.none(),
        wall: Option.some("Free usage limit reached."),
      });

      const state = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layerFor(world)));

      expect(world.spawned).toContainEqual(["ts-next", "author"]);
      expect(authoredBy(world.tasks.get("ts-next")!)).toBe("dear");
      // The published account shows why it is on break: the wall's text.
      const held = state.providers.find((provider) => provider.holds.length > 0);
      expect(held?.holds[0]?.wall).toBe("Free usage limit reached.");
    }),
  );

  it.live("a free-pool hold stays on the pool across ticks, and the account shows one row", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 1 });
      const pooled: Ladder = [
        { ...ladder[0]!, unmetered: true },
        {
          ...ladder[0]!,
          name: "paid",
          model: "opencode/paid-model",
          spends: spendsUnder("opencode", "opencode/paid-model"),
          level: 2,
        },
      ];
      const world = new World(item("ts-next", "open", ["size:1"]));
      world.closedRuns.push({
        ...landedRun(1, "ts-walled", new Date(Date.now() - 60 * 60_000)),
        rung: Option.some("free"),
        ending: Option.some("walled"),
        outcome: Option.none(),
        wall: Option.some("Free usage limit reached."),
      });
      // Every read fails for good, as zen's does: there is no usage endpoint.
      const unreadable = Layer.succeed(Quota, {
        usage: (spends: Spends) =>
          Effect.fail(
            new QuotaError({
              account: spendsName(spends),
              detail: "no usage source",
              permanent: true,
            }),
          ),
      });
      const layer = Layer.provideMerge(
        Dispatcher.Default,
        Layer.mergeAll(
          noJudge,
          seatsLayer(pooled, []),
          Layer.succeed(Fleet, world.fleet),
          Layer.succeed(Records, world.records),
          Layer.succeed(Tracker, world.tracker),
          Layer.succeed(Repository, world.repository),
          world.github,
          unreadable,
          fakeMachine,
          prompts,
          BunServices.layer,
        ),
      );
      const state = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(
          Effect.andThen(dispatcher.tick),
          Effect.andThen(SubscriptionRef.get(dispatcher.state)),
        ),
      ).pipe(Effect.provide(layer));

      // One row for the account, with the hold on it, and only the pool's seat is spent.
      expect(state.providers.map((provider) => provider.account)).toEqual(["opencode zen"]);
      expect(walledSeats(state.providers).author).toEqual(new Set(["free"]));
      expect(state.providers[0]?.onBreak).toBeUndefined();
      const [row] = rowsForView("quota", state);
      expect(row?.detail).toContain("Free usage limit reached.");
    }),
  );

  it.live("a free workspace wall leaves the Go model available in the same tick", () =>
    Effect.gen(function* () {
      const freeModels: Ladder = [
        { ...ladder[0]!, unmetered: true },
        {
          ...ladder[0]!,
          name: "free-next",
          model: "opencode/another-free-model",
          level: 1,
          unmetered: true,
        },
        {
          ...ladder[1]!,
          name: "go",
          harness: "opencode",
          model: "opencode-go/paid-model",
          spends: spendsUnder("opencode", "opencode-go/paid-model"),
          level: 2,
        },
      ];
      const task = item("ts-free-sibling", "in_progress", [], "test", [authorRun("free")]);
      const world = new World(task);
      expect(freeModels.every(({ author }) => author)).toBe(true);
      world.workers.set(task.id, {
        ...worker(task.id, "author", "settled"),
        repository: "/build/test",
      });
      world.screens.set(task.id, "Free usage limit reached. Connect a provider");
      const layerForFreeModels = (current: World) =>
        Layer.provideMerge(
          Dispatcher.Default,
          Layer.mergeAll(
            noJudge,
            seatsLayer(freeModels, reviewers),
            Layer.succeed(Fleet, current.fleet),
            Layer.succeed(Records, current.records),
            Layer.succeed(Tracker, current.tracker),
            Layer.succeed(Repository, current.repository),
            current.github,
            Layer.succeed(Quota, {
              usage: (spends: Spends) =>
                Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
            }),
            fakeMachine,
            prompts,
            BunServices.layer,
          ),
        );

      usePolicy({ ...ALLOWED, slots: 1 });
      yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
        Effect.provide(layerForFreeModels(world)),
      );

      expect(authoredBy(world.tasks.get(task.id)!)).toBe("go");
      expect(failuresOf(world.tasks.get(task.id)!)).toEqual([]);
      expect(attemptsOf(world.tasks.get(task.id)!, ["free", "free-next"])).toBe(0);
      expect(walledBy(world.tasks.get(task.id)!, { ladder: freeModels, reviewers })).toEqual([
        { _tag: "Workspace", account: "opencode zen" },
      ]);
      expect(world.spawned).toContainEqual([task.id, "author"]);
    }),
  );

  it.live("hands a review to another account without recording a reviewer failure", () =>
    Effect.gen(function* () {
      const task = item("ts-review-wall", "in_progress", [], "test", [
        authorDone("free"),
        reviewRun("free"),
      ]);
      const world = new World(task);
      world.workers.set(task.id, {
        ...worker(task.id, "review", "settled"),
        repository: "/build/test",
      });
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.screens.set(task.id, "Free usage limit reached. Connect a provider");

      yield* tick(world);

      const found = world.tasks.get(task.id);
      expect(found?.status).toBe("in_progress");
      expect(walledBy(found!, seats)).toEqual([{ _tag: "Account", account: "opencode zen" }]);
      expect(found?.runs.some((run) => Option.contains(run.ending, "stopped"))).toBe(false);
      expect(reviewerOf(world, task.id)).toBe("dear");
    }),
  );

  it.live(
    "a wall settled in a tick holds its account for the task fill starts in the same tick",
    () =>
      Effect.gen(function* () {
        usePolicy({ ...ALLOWED, slots: 2 });
        const world = stoppedOn(
          "ts-walled-now",
          "Free usage limit reached. Connect a provider",
          false,
        );
        world.tasks.set("ts-next-now", item("ts-next-now", "open", ["size:1"]));

        yield* tick(world);

        // The run's text is on the closed run the hold reads.
        expect(world.closedRuns.map((run) => [run.work, run.wall])).toEqual([
          ["build", Option.some("Free usage limit reached")],
        ]);
        expect(authoredBy(world.tasks.get("ts-next-now")!)).toBe("dear");
      }),
  );

  it.live("a review wall settled in a tick holds the account for fill, with its text", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 2 });
      const task = item("ts-review-now", "in_progress", [], "test", [
        authorDone("free"),
        reviewRun("free"),
      ]);
      const world = new World(task);
      world.workers.set(task.id, {
        ...worker(task.id, "review", "settled"),
        repository: "/build/test",
      });
      world.branches.set(`foreman/${task.id}`, {
        branch: `foreman/${task.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      world.screens.set(task.id, "Free usage limit reached. Connect a provider");
      world.tasks.set("ts-next-now", item("ts-next-now", "open", ["size:1"]));

      yield* tick(world);

      expect(world.closedRuns.map((run) => [run.work, run.wall])).toEqual([
        ["review", Option.some("Free usage limit reached")],
      ]);
      expect(authoredBy(world.tasks.get("ts-next-now")!)).toBe("dear");
    }),
  );

  it.live("commits nothing when the worktree holds no uncommitted work", () =>
    Effect.gen(function* () {
      const world = stoppedOn(
        "ts-walled-clean",
        "Free usage limit reached. Connect a provider",
        false,
      );

      yield* tick(world);

      expect(world.commits).toHaveLength(0);
      expect(walledBy(world.tasks.get("ts-walled-clean")!, seats)).toEqual([
        { _tag: "Account", account: "opencode zen" },
      ]);
    }),
  );

  it.live("a stop with no wall text on its screen goes through the retry path as before", () =>
    Effect.gen(function* () {
      const world = stoppedOn("ts-plain", "all done\n  ctrl+p commands", true);

      yield* tick(world);

      const plain = world.tasks.get("ts-plain")!;
      expect(attemptsOf(plain, ["free"])).toBe(1);
      expect(walledBy(plain, seats)).toEqual([]);
      expect(world.commits).toHaveLength(0);
      expect(world.tasks.get("ts-plain")?.runs[0]).toMatchObject({
        open: false,
        ending: Option.some("stopped"),
      });
    }),
  );

  /** Dates the author pane's idle turn `minutes` ago; the stall grace is 5 minutes. */
  const idleFor = (world: World, id: string, minutes: number) => {
    const since = Date.now() - minutes * 60_000;
    const current = world.workers.get(id)!;
    world.workers.set(id, {
      ...current,
      since,
      roles: new Map([["author", { state: "settled", since }]]),
    });
  };

  it.live(
    "a wall the harness reported ends the run walled at once, though the screen shows none",
    () =>
      Effect.gen(function* () {
        const world = stoppedOn("ts-reported", "all done\n  ctrl+p commands", true);
        const task = world.tasks.get("ts-reported")!;
        world.tasks.set("ts-reported", {
          ...task,
          runs: task.runs.map((run) => ({
            ...run,
            wall: Option.some("provider.free-limit: Free usage limit reached"),
          })),
        });
        idleFor(world, "ts-reported", 1);

        yield* tick(world);

        const walled = world.tasks.get("ts-reported")!;
        expect(walled.runs[0]).toMatchObject({ open: false, ending: Option.some("walled") });
        expect(walledBy(walled, seats)).toEqual([{ _tag: "Account", account: "opencode zen" }]);
        expect(attemptsOf(walled, ["free"])).toBe(0);
        expect(world.logs.map(([, message]) => message).join("\n")).toContain(
          "provider.free-limit: Free usage limit reached",
        );
      }),
  );

  it.live("an author idle within the stall grace is left for the operator to steer", () =>
    Effect.gen(function* () {
      const world = stoppedOn("ts-idle", "all done\n  ctrl+p commands", true);
      idleFor(world, "ts-idle", 1);

      yield* tick(world);

      expect(world.tasks.get("ts-idle")?.runs[0]).toMatchObject({ open: true });
      expect(world.stopped).toEqual([]);
      expect(world.closed).toEqual([]);
    }),
  );

  it.live(
    "past the stall grace the pane closes, and the next author continues from the worktree",
    () =>
      Effect.gen(function* () {
        const world = stoppedOn("ts-stalled", "all done\n  ctrl+p commands", true);
        idleFor(world, "ts-stalled", 10);

        yield* tick(world);

        expect(world.stopped).toContainEqual(["ts-stalled", "author"]);
        expect(world.closed).not.toContain("ts-stalled");
        expect(attemptsOf(world.tasks.get("ts-stalled")!, ["free"])).toBe(1);
        expect(world.logs.map(([, message]) => message).join("\n")).toContain(
          "continue from what is there",
        );
      }),
  );

  /** A correction round in flight: the reviewer's run is open and its pane works; the round's author is `state`. */
  const roundInFlight = (id: string, authorSince: number) => {
    const task = item(id, "in_progress", [], "test", [
      authorRun("free", { open: false, ending: "done", commit: "c1" }),
      reviewRun("free", { commit: "c1" }),
      roundRun("free"),
    ]);
    const world = new World(task);
    world.workers.set(id, {
      ...worker(id, "author", "settled"),
      repository: "/build/test",
      roles: new Map([
        ["author", { state: "settled", since: authorSince }],
        ["review", { state: "working", since: undefined }],
      ]),
    });
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    world.screens.set(id, "all done\n  ctrl+p commands");
    return world;
  };

  it.live(
    "a round's author idle past the stall grace ends the round, though the reviewer's pane works",
    () =>
      Effect.gen(function* () {
        const world = roundInFlight("ts-round-stalled", Date.now() - 10 * 60_000);

        yield* tick(world);

        const runs = world.tasks.get("ts-round-stalled")!.runs;
        expect(world.stopped).toContainEqual(["ts-round-stalled", "author"]);
        expect(world.stopped).toContainEqual(["ts-round-stalled", "review"]);
        expect(runs.find((run) => run.work === "correction")?.open).toBe(false);
        expect(runs.find((run) => run.role === "review")?.open).toBe(false);
      }),
  );

  it.live("a round's author idle within the stall grace is left alone", () =>
    Effect.gen(function* () {
      const world = roundInFlight("ts-round-quiet", Date.now() - 60_000);

      yield* tick(world);

      expect(world.stopped).toEqual([]);
      expect(world.tasks.get("ts-round-quiet")!.runs.filter((run) => run.open)).toHaveLength(2);
    }),
  );

  it.live(
    "a wall the round's author reported ends the round walled, with the reviewer's pane working",
    () =>
      Effect.gen(function* () {
        const world = roundInFlight("ts-round-walled", Date.now() - 60_000);
        const task = world.tasks.get("ts-round-walled")!;
        world.tasks.set("ts-round-walled", {
          ...task,
          runs: task.runs.map((run) =>
            run.work === "correction"
              ? { ...run, wall: Option.some("provider.free-limit: Free usage limit reached") }
              : run,
          ),
        });

        yield* tick(world);

        const runs = world.tasks.get("ts-round-walled")!.runs;
        expect(runs.find((run) => run.work === "correction")).toMatchObject({
          open: false,
          ending: Option.some("walled"),
        });
        expect(runs.find((run) => run.role === "review")?.open).toBe(false);
        expect(world.stopped).toContainEqual(["ts-round-walled", "review"]);
      }),
  );

  it.live("past the stall grace an author whose exits are wired to nothing is still stopped", () =>
    Effect.gen(function* () {
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({
          pipelines: {
            test: {
              nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
                node.kind === "agent" && node.id === "author"
                  ? { ...node, exits: node.exits.map(({ to: _, ...exit }) => exit) }
                  : node,
              ),
            },
          },
        }),
      );
      const world = stoppedOn("ts-stalled-idle", "all done\n  ctrl+p commands", true);
      idleFor(world, "ts-stalled-idle", 10);

      yield* tick(world);

      expect(world.stopped).toContainEqual(["ts-stalled-idle", "author"]);
      expect(world.tasks.get("ts-stalled-idle")?.runs[0]).toMatchObject({
        open: false,
        ending: Option.some("stopped"),
      });
    }),
  );

  it.live(
    "an idle author whose heavy gate run waits for a slot in its worktree is not stalled",
    () =>
      Effect.gen(function* () {
        const world = stoppedOn("ts-gate-queued", "verify is running\n  ctrl+p commands", true);
        idleFor(world, "ts-gate-queued", 10);
        const runtime = mkdtempSync(join(tmpdir(), "foreman-heavy-"));
        const queue = join(runtime, HEAVY_FOLDER, "queue");
        mkdirSync(queue, { recursive: true });
        writeFileSync(
          join(queue, ticketName(Date.now(), process.pid, "abc123")),
          holderText({
            pid: process.pid,
            cwd: "/worktree/ts-gate-queued/packages/app",
            since: new Date().toISOString(),
            command: "./scripts/verify",
            label: "verify",
          }),
        );
        const before = process.env["XDG_RUNTIME_DIR"];
        process.env["XDG_RUNTIME_DIR"] = runtime;
        try {
          yield* tick(world);
        } finally {
          if (before === undefined) delete process.env["XDG_RUNTIME_DIR"];
          else process.env["XDG_RUNTIME_DIR"] = before;
          rmSync(runtime, { recursive: true, force: true });
        }

        expect(world.stopped).toEqual([]);
        expect(world.tasks.get("ts-gate-queued")?.runs[0]).toMatchObject({ open: true });
      }),
  );

  it.live("an idle author whose heavy gate run ended inside the stall grace is not stalled", () =>
    Effect.gen(function* () {
      const world = stoppedOn("ts-gate-ended", "verify passed\n  ctrl+p commands", true);
      idleFor(world, "ts-gate-ended", 10);
      world.heavyEnded.push({
        cwd: "/worktree/ts-gate-ended",
        endedAt: new Date(Date.now() - 60_000),
      });
      // A run in another task's worktree says nothing about this one.
      world.heavyEnded.push({ cwd: "/worktree/ts-gate-ended-2", endedAt: new Date() });

      yield* tick(world);

      expect(world.stopped).toEqual([]);
      expect(world.tasks.get("ts-gate-ended")?.runs[0]).toMatchObject({ open: true });
    }),
  );

  it.live("an idle author whose heavy gate run ended before the stall grace is stalled", () =>
    Effect.gen(function* () {
      const world = stoppedOn("ts-gate-old", "verify passed\n  ctrl+p commands", true);
      idleFor(world, "ts-gate-old", 10);
      world.heavyEnded.push({
        cwd: "/worktree/ts-gate-old",
        endedAt: new Date(Date.now() - 8 * 60_000),
      });

      yield* tick(world);

      expect(world.stopped).toContainEqual(["ts-gate-old", "author"]);
    }),
  );

  it.live("past the stall grace an empty worktree is removed", () =>
    Effect.gen(function* () {
      const world = stoppedOn("ts-stalled-empty", "all done\n  ctrl+p commands", false);
      idleFor(world, "ts-stalled-empty", 10);

      yield* tick(world);

      expect(world.closed).toContain("ts-stalled-empty");
    }),
  );

  it.live("a quoted wall higher up the screen than the stop is no wall", () =>
    Effect.gen(function* () {
      const quoted = "Free usage limit reached is the message foreman looks for.";
      const world = stoppedOn(
        "ts-quoted",
        [quoted, ...Array.from({ length: 20 }, (_, i) => `working line ${i}`)].join("\n"),
        false,
      );

      yield* tick(world);

      expect(walledBy(world.tasks.get("ts-quoted")!, seats)).toEqual([]);
    }),
  );
});

describe("Claude Code turn reports", () => {
  const seats = () =>
    seatsLayer(
      [testRung("dear", { harness: "claude" })],
      [testReviewer("dear", { harness: "claude" })],
    );
  const tickClaude = (world: World) =>
    Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layerFor(world, seats())));
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  /**
   * A Claude run of `role` at work: its pane is `paneState` since `paneMinutes`
   * ago, and its harness reported its turn end `reportMinutes` ago (or never).
   */
  const claudeRun = (
    id: string,
    role: "author" | "review",
    paneState: "settled" | "working" | "blocked",
    paneMinutes: number,
    reportMinutes: number | undefined,
  ) => {
    const reported = {
      turnEndedAt: Option.fromNullishOr(
        reportMinutes === undefined ? undefined : minutesAgo(reportMinutes),
      ),
    };
    const runs =
      role === "author"
        ? [{ ...authorRun("dear"), ...reported }]
        : [
            authorRun("dear", { ending: "done", commit: "c1", open: false }),
            { ...reviewRun("dear", { commit: "c1" }), ...reported },
          ];
    const world = new World(item(id, "in_progress", [], "test", runs));
    const since = minutesAgo(paneMinutes).getTime();
    world.workers.set(id, {
      ...worker(id, role, paneState),
      since,
      roles: new Map([[role, { state: paneState, since }]]),
    });
    return world;
  };

  it.live(
    "an author whose pane is idle past the grace with no report is stalled (an interrupt)",
    () =>
      Effect.gen(function* () {
        const world = claudeRun("ts-c-interrupted", "author", "settled", 10, undefined);

        yield* tickClaude(world);

        expect(world.stopped).toContainEqual(["ts-c-interrupted", "author"]);
      }),
  );

  it.live("an author whose report is past the grace is left alone while its pane works", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-background", "author", "working", 0, 10);

      yield* tickClaude(world);

      expect(world.stopped).toEqual([]);
      expect(world.tasks.get("ts-c-background")?.runs[0]).toMatchObject({ open: true });
    }),
  );

  it.live("an author whose report is past the grace is stalled once its pane is idle", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-stalled", "author", "settled", 10, 10);

      yield* tickClaude(world);

      expect(world.stopped).toContainEqual(["ts-c-stalled", "author"]);
      expect(attemptsOf(world.tasks.get("ts-c-stalled")!, ["dear"])).toBe(1);
    }),
  );

  it.live("an author whose report is inside the grace is left alone", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-grace", "author", "settled", 10, 1);

      yield* tickClaude(world);

      expect(world.stopped).toEqual([]);
    }),
  );

  it.live("a reviewer whose report is past the grace and whose pane is idle is stalled", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-review", "review", "settled", 10, 10);

      yield* tickClaude(world);

      expect(world.stopped).toContainEqual(["ts-c-review", "review"]);
    }),
  );

  it.live("a blocked pane with an expired report is left to its operator", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-blocked", "author", "blocked", 10, 10);

      yield* tickClaude(world);

      expect(world.stopped).toEqual([]);
    }),
  );

  it.live("a run whose heavy command ended inside the grace is not stalled", () =>
    Effect.gen(function* () {
      const world = claudeRun("ts-c-heavy", "author", "settled", 10, 10);
      world.heavyEnded.push({
        cwd: "/worktree/ts-c-heavy",
        endedAt: new Date(Date.now() - 60_000),
      });

      yield* tickClaude(world);

      expect(world.stopped).toEqual([]);
    }),
  );
});

describe("a new commit in foreman's own checkout", () => {
  /** Runs the dispatcher with a code check that answers `answers` in turn, then true. */
  const runWith = (world: World, answers: ReadonlyArray<boolean>) => {
    const left = [...answers];
    return Effect.scoped(
      Dispatcher.use((dispatcher) =>
        dispatcher.run(Effect.sync(() => left.shift() ?? true)).pipe(Effect.timeout(HANG_GUARD)),
      ),
    ).pipe(Effect.provide(layerFor(world)));
  };

  it.live("leaves a queued task dispatched while the code stands still", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-fresh", "open", [], "test", []));
      yield* tick(world);
      expect(world.spawned).toEqual([["ts-fresh", "author"]]);
    }),
  );

  it.live("ends the run before it reads the world", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-fresh", "open", [], "test", []));
      yield* runWith(world, []);
      expect(world.spawned).toEqual([]);
      expect(world.writes).toEqual([]);
    }),
  );

  it.live("ends the run before fill when the tick's own passes moved it", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-fresh", "open", [], "test", []));
      yield* runWith(world, [false]);
      expect(world.spawned).toEqual([]);
    }),
  );
});

describe("a policy change", () => {
  it.live("is published when the file changes, not at the next poll", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, mode: "paused" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dispatcher = yield* Dispatcher;
          yield* Effect.forkScoped(dispatcher.run());
          const reading = (keep: (state: FleetState) => boolean) =>
            SubscriptionRef.changes(dispatcher.state).pipe(
              Stream.filter(keep),
              Stream.runHead,
              // Half the poll interval: a publish that waited for the next
              // tick would miss it.
              Effect.timeout("30 seconds"),
            );
          // The first tick has published once the reading carries a time; the
          // next one is a full poll interval (60 s) away.
          yield* reading((state) => state.observedAt !== undefined);
          yield* updatePolicy(policyPath(), (policy) => ({ ...policy, slots: 7 }));
          yield* reading((state) => state.policy.slots === 7);
        }),
      ).pipe(Effect.provide(layerFor(new World())));
    }),
  );
});

describe("change signals", () => {
  // File reads finish on the real event loop, and a tick sleeps on the test
  // clock itself (a probe's time limit), so a pending sleep does not say the
  // dispatcher is idle. It is idle when a tick has begun, none is still open,
  // and it waits on its poll, debounce or minimum gap again. The tick's own
  // span says when one ends.
  const ticksSeen = { begun: 0, open: 0 };
  const tickTracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (options.name !== "foreman.tick") return span;
      ticksSeen.begun += 1;
      ticksSeen.open += 1;
      return Object.assign(span, {
        end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
          if (span.status._tag !== "Ended") ticksSeen.open -= 1;
          Tracer.NativeSpan.prototype.end.call(span, endTime, exit);
        },
      });
    },
  });
  const settled = TestClock.testClockWith((clock) =>
    Effect.gen(function* () {
      while (
        ticksSeen.begun === 0 ||
        ticksSeen.open > 0 ||
        clock.stateUnsafe().sleeps.length === 0
      ) {
        yield* quiet(1);
      }
    }),
  );

  /**
   * Runs the dispatcher on a TestClock with the given signal stream, and hands
   * `use` a function counting the ticks so far (one tick's roster reads, from the first).
   */
  const driven = (
    signals: Stream.Stream<void>,
    use: (ticks: () => number) => Effect.Effect<void, unknown>,
  ) => {
    const world = new World();
    ticksSeen.begun = 0;
    ticksSeen.open = 0;
    return Effect.scoped(
      Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* Effect.forkScoped(dispatcher.run());
        yield* settled;
        const perTick = world.rosterReads;
        expect(perTick).toBeGreaterThan(0);
        yield* use(() => world.rosterReads / perTick);
      }),
    ).pipe(
      Effect.provide(
        Layer.merge(
          layerFor(world, undefined, undefined, Signals.fromStream(signals)),
          TestClock.layer(),
        ),
      ),
      Effect.provideService(Tracer.Tracer, tickTracer),
    );
  };
  const queued = () => Queue.unbounded<void>();
  const after = (millis: number) =>
    TestClock.adjust(Duration.millis(millis)).pipe(Effect.andThen(settled));

  it.live("a store change starts a tick when the debounce has passed, and not before", () =>
    Effect.gen(function* () {
      const q = yield* queued();
      yield* driven(Stream.fromQueue(q), (ticks) =>
        Effect.gen(function* () {
          yield* after(2000);
          expect(ticks()).toBe(1);
          yield* Queue.offer(q, undefined);
          yield* after(199);
          expect(ticks()).toBe(1);
          yield* after(1);
          expect(ticks()).toBe(2);
          yield* after(10_000);
          expect(ticks()).toBe(2);
        }),
      );
    }),
  );

  it.live("two changes in a burst make one tick, the debounce counted from the newest", () =>
    Effect.gen(function* () {
      const q = yield* queued();
      yield* driven(Stream.fromQueue(q), (ticks) =>
        Effect.gen(function* () {
          yield* after(2000);
          yield* Queue.offer(q, undefined);
          yield* after(100);
          yield* Queue.offer(q, undefined);
          yield* after(199);
          expect(ticks()).toBe(1);
          yield* after(1);
          expect(ticks()).toBe(2);
          yield* after(10_000);
          expect(ticks()).toBe(2);
        }),
      );
    }),
  );

  it.live("a steady stream of changes still ticks within a second of the first", () =>
    Effect.gen(function* () {
      const q = yield* queued();
      yield* driven(Stream.fromQueue(q), (ticks) =>
        Effect.gen(function* () {
          yield* after(2000);
          for (let i = 0; i < 9; i++) {
            yield* Queue.offer(q, undefined);
            yield* after(100);
          }
          yield* Queue.offer(q, undefined);
          yield* after(100);
          expect(ticks()).toBe(2);
        }),
      );
    }),
  );

  it.live("ticks start at least the minimum gap apart", () =>
    Effect.gen(function* () {
      const q = yield* queued();
      yield* driven(Stream.fromQueue(q), (ticks) =>
        Effect.gen(function* () {
          // The first tick began at time zero and the clock has not moved.
          yield* Queue.offer(q, undefined);
          yield* after(999);
          expect(ticks()).toBe(1);
          yield* after(1);
          expect(ticks()).toBe(2);
        }),
      );
    }),
  );

  it.live("with no signal the safety poll still ticks", () =>
    Effect.gen(function* () {
      yield* driven(Stream.never, (ticks) =>
        Effect.gen(function* () {
          yield* after(59_999);
          expect(ticks()).toBe(1);
          yield* after(1);
          expect(ticks()).toBe(2);
          yield* after(60_000);
          expect(ticks()).toBe(3);
        }),
      );
    }),
  );

  it.live("an hc events line that changes a terminal wakes a tick; a heartbeat does not", () =>
    Effect.gen(function* () {
      const lines = yield* Queue.unbounded<string>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: undefined as never,
            stdout: Stream.fromQueue(lines).pipe(
              Stream.map((line) => new TextEncoder().encode(`${line}\n`)),
            ),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => undefined as never,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );
      const heartbeat = JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 1 } });
      const finished = JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "finished", terminal: "t1", data: {}, seq: 2 },
      });
      yield* driven(
        hcSignals.pipe(Stream.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        (ticks) =>
          Effect.gen(function* () {
            yield* after(2000);
            yield* Queue.offer(lines, heartbeat);
            yield* after(500);
            expect(ticks()).toBe(1);
            yield* Queue.offer(lines, finished);
            yield* after(200);
            expect(ticks()).toBe(2);
          }),
      );
    }),
  );
});

describe("a route's workspace blocks", () => {
  const drawn = join(policies, "pipelines.json");
  const draw = (nodes: ReadonlyArray<PipelineNode>) =>
    writeFileSync(drawn, JSON.stringify({ pipelines: { test: { nodes } } }));
  afterEach(() => rmSync(drawn, { force: true }));

  const BRANCH_ONLY = EXAMPLE_PIPELINES.checkout.nodes;
  const DIRECT = EXAMPLE_PIPELINES.direct.nodes;

  const settled = (world: World, id: string, role: "author" | "review") => {
    const current = world.workers.get(id);
    if (current === undefined) throw new Error(`${id} has no worker`);
    world.workers.set(id, {
      ...current,
      roles: new Map([[role, { state: "settled", since: undefined }]]),
      state: "settled",
    });
  };
  const authorRuns = (world: World, id: string) =>
    world.tasks.get(id)?.runs.filter((run) => run.role === "author") ?? [];

  /**
   * Takes one task from the queue to the end of its route through the real
   * tick and `foreman exit`: the author commits and names `done`, the reviewer
   * names `approved` on the tip it read, and the task ends. `commit` stands
   * for the author's commit in git: a branch tip, or the checkout's HEAD moving.
   * Each exit takes one tick to close its run, once its pane is idle.
   */
  const drive = (world: World, id: string, commit: () => void) =>
    Effect.gen(function* () {
      yield* tick(world);
      expect(world.spawned.at(-1)).toEqual([id, "author"]);

      commit();
      yield* exit(world, id, "done");
      settled(world, id, "author");
      yield* tick(world);
      yield* tick(world);
      expect(world.spawned.at(-1)).toEqual([id, "review"]);

      yield* exit(world, id, "approved");
      settled(world, id, "review");
      yield* tick(world);
      yield* tick(world);
      expect(world.tasks.get(id)?.status).toBe("done");
    });
  const onBranch = (world: World, id: string) => () =>
    void world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      tip: "c1",
      merged: false,
      empty: false,
      stale: undefined,
    });

  it.live("worktree: the author works in its own worktree, and the approved commit merges", () =>
    Effect.gen(function* () {
      const task = item("ts-tree", "open", []);
      const world = new World(task);

      yield* drive(world, task.id, onBranch(world, task.id));

      expect(world.opened[0]).toBe(directoryFor("/build/test", task.id));
      expect(world.prompts).toEqual(["author", "review from base"]);
      expect(world.merged).toEqual(["c1"]);
      expect(authorRuns(world, task.id)[0]?.base).toEqual(Option.none());
      // Only the author's branch takes its target in, before setup installs
      // what the merged tree needs; the reviewer reads the tip it was sent.
      expect(world.caughtUp).toEqual([directoryFor("/build/test", task.id)]);
      expect(world.writes.indexOf("repository.catchUp")).toBeLessThan(
        world.writes.indexOf("repository.setup"),
      );
    }),
  );

  /** A world whose operator has a branch `patch` at `tip`, cut from the target. */
  const withPatch = (tip: string) => {
    const world = new World();
    world.forkedFrom = "base";
    world.branches.set("patch", {
      branch: "patch",
      tip,
      merged: false,
      empty: false,
      stale: undefined,
    });
    return world;
  };
  const submit = (world: World, branch: string, mode: "land" | "review", id?: string) =>
    Dispatcher.use((dispatcher) => dispatcher.submit("/build/test", branch, id, mode)).pipe(
      Effect.provide(layerFor(world)),
    );
  const moveTip = (world: World, branch: string, tip: string) =>
    void world.branches.set(branch, { ...world.branches.get(branch)!, tip });

  it.live("a submitted branch lands with no author and no reviewer", () =>
    Effect.gen(function* () {
      const world = withPatch("p1");

      const id = yield* submit(world, "patch", "land");
      expect(world.branches.get(`foreman/${id}`)?.tip).toBe("p1");
      expect(authorRuns(world, id)).toMatchObject([
        { submission: "land", rung: Option.none(), commit: Option.some("p1"), open: false },
      ]);
      yield* tick(world);
      yield* tick(world);

      expect(world.spawned).toEqual([]);
      expect(world.merged).toEqual(["p1"]);
      expect(world.tasks.get(id)?.status).toBe("done");
    }),
  );

  it.live("a worker or the checkup may not submit a branch", () =>
    Effect.gen(function* () {
      for (const role of ["worker", "checkup"] as const) {
        const world = withPatch("p1");
        world.callerRole = role;

        const refused = yield* Effect.flip(submit(world, "patch", "land"));

        expect(refused).toMatchObject({ detail: "only the operator can submit a branch" });
        expect(world.tasks.size).toBe(0);
      }
    }),
  );

  it.live("a submitted branch whose tip moved parks, and submitting its task branch lands it", () =>
    Effect.gen(function* () {
      const world = withPatch("p1");
      const id = yield* submit(world, "patch", "land");
      moveTip(world, `foreman/${id}`, "p2");

      yield* tick(world);
      expect(world.merged).toEqual([]);
      expect(world.spawned).toEqual([]);
      expect(world.tasks.get(id)).toMatchObject({ status: "open", parked: expect.any(String) });

      yield* submit(world, `foreman/${id}`, "land", id);
      yield* tick(world);
      yield* tick(world);
      expect(world.merged).toEqual(["p2"]);
      expect(world.tasks.get(id)?.status).toBe("done");
    }),
  );

  it.live("a reviewer's own commit on a submitted branch lands with its approval", () =>
    Effect.gen(function* () {
      const world = withPatch("p1");
      const id = yield* submit(world, "patch", "review");
      yield* tick(world);
      yield* tick(world);
      expect(world.spawned).toEqual([[id, "review"]]);

      moveTip(world, `foreman/${id}`, "p2");
      yield* exit(world, id, "approved");
      settled(world, id, "review");
      yield* tick(world);
      yield* tick(world);

      expect(world.merged).toEqual(["p2"]);
      expect(world.tasks.get(id)?.status).toBe("done");
    }),
  );

  it.live(
    "a returned submission parks with no author charged, and a new submission replaces it",
    () =>
      Effect.gen(function* () {
        const world = withPatch("p1");
        const id = yield* submit(world, "patch", "review");
        yield* tick(world);
        yield* tick(world);
        yield* exit(world, id, "returned");
        settled(world, id, "review");
        yield* tick(world);
        yield* tick(world);

        expect(world.tasks.get(id)).toMatchObject({
          status: "open",
          parked: expect.stringContaining("Review returned"),
          charges: [],
        });
        expect(world.spawned).toEqual([[id, "review"]]);

        // The returned review left the task branch out in its worktree.
        const worktree = directoryFor("/build/test", id);
        world.linkedWorktrees.set(worktree, `foreman/${id}`);
        moveTip(world, "patch", "p2");
        world.dirty.add(worktree);
        expect(yield* Effect.flip(submit(world, "patch", "review", id))).toMatchObject({
          detail: expect.stringContaining("uncommitted work"),
        });
        expect(world.branches.get(`foreman/${id}`)?.tip).toBe("p1");

        // An unread status is not a clean tree: the worktree stays.
        world.dirty.delete(worktree);
        world.unreadable.add(worktree);
        expect(yield* Effect.flip(submit(world, "patch", "review", id))).toMatchObject({
          detail: expect.stringContaining("git could not say"),
        });
        expect(world.closed).not.toContain(id);
        expect(world.branches.get(`foreman/${id}`)?.tip).toBe("p1");

        world.unreadable.delete(worktree);
        yield* submit(world, "patch", "review", id);
        expect(world.closed).toContain(id);
        expect(world.branches.get(`foreman/${id}`)?.tip).toBe("p2");
        expect(world.tasks.get(id)).toMatchObject({ status: "in_progress", parked: undefined });
        yield* tick(world);
        yield* tick(world);
        expect(world.spawned).toEqual([
          [id, "review"],
          [id, "review"],
        ]);
      }),
  );

  it.live("a parked submission handed to a fleet rung becomes that author's task", () =>
    Effect.gen(function* () {
      const world = withPatch("p1");
      const id = yield* submit(world, "patch", "review");
      yield* tick(world);
      yield* tick(world);
      yield* exit(world, id, "returned");
      settled(world, id, "review");
      yield* tick(world);
      yield* tick(world);
      expect(world.tasks.get(id)).toMatchObject({ status: "open", parked: expect.any(String) });

      // One dispatcher reads the world, then takes the operator's command.
      yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(
          Effect.andThen(
            dispatcher.continueAt({ task: world.tasks.get(id)!, worker: undefined }, "cheap"),
          ),
        ),
      ).pipe(Effect.provide(layerFor(world)));
      expect(world.spawned.at(-1)).toEqual([id, "author"]);
      expect(world.tasks.get(id)).toMatchObject({ status: "in_progress", parked: undefined });

      // The lap's author is now a fleet rung: its return charges that rung.
      moveTip(world, `foreman/${id}`, "f1");
      yield* exit(world, id, "done");
      settled(world, id, "author");
      yield* tick(world);
      yield* tick(world);
      expect(world.spawned.at(-1)).toEqual([id, "review"]);
      yield* exit(world, id, "returned");
      settled(world, id, "review");
      yield* tick(world);
      // The world's ladder has one rung, so the charge also exhausts it.
      const returned = world.tasks.get(id);
      expect(returned?.charges).toMatchObject([{ rung: "cheap" }]);
      expect(returned?.parked).not.toContain("submitted patch");
    }),
  );

  it.live("a submission may not replace commits on the task branch that it lacks", () =>
    Effect.gen(function* () {
      const world = withPatch("p1");
      const id = yield* submit(world, "patch", "review");
      yield* tick(world);
      yield* tick(world);
      // The reviewer committed a fix, then returned the patch.
      moveTip(world, `foreman/${id}`, "r1");
      yield* exit(world, id, "returned");
      settled(world, id, "review");
      yield* tick(world);
      yield* tick(world);

      moveTip(world, "patch", "p2");
      expect(yield* Effect.flip(submit(world, "patch", "review", id))).toMatchObject({
        detail: expect.stringContaining(`foreman/${id} holds commits patch does not`),
      });

      // The author merged the reviewer's fix into the new patch.
      world.ancestors.add("r1..p2");
      yield* submit(world, "patch", "review", id);
      expect(world.branches.get(`foreman/${id}`)?.tip).toBe("p2");
    }),
  );

  /** The author's and the reviewer's panes of a task, each set to a state. */
  const panes = (world: World, id: string, states: Partial<Record<AgentRole, WorkerState>>) => {
    const current = world.workers.get(id)!;
    const roles = new Map(current.roles);
    for (const [role, state] of Object.entries(states)) {
      roles.set(role as AgentRole, { state: state as WorkerState, since: undefined });
    }
    world.workers.set(id, { ...current, roles });
  };
  const correct = (world: World, id: string, text: string) =>
    Dispatcher.use((dispatcher) => dispatcher.correct(id, text)).pipe(
      Effect.provide(layerFor(world)),
    );

  /** A task under review: the author handed off c1, the reviewer's terminal works. */
  const underReview = (id: string, slots = 2) =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots });
      const world = new World(item(id, "open", []));
      yield* tick(world);
      onBranch(world, id)();
      world.sessions.set(id, "session-1");
      yield* exit(world, id, "done");
      settled(world, id, "author");
      yield* tick(world);
      yield* tick(world);
      yield* tick(world);
      expect(world.spawned.at(-1)).toEqual([id, "review"]);
      return world;
    });

  it.live("the author's terminal ends at its handoff, and its session id is kept for a round", () =>
    Effect.gen(function* () {
      const world = yield* underReview("ts-handoff-ends");

      expect(world.stopped).toContainEqual(["ts-handoff-ends", "author"]);
      expect(authorRuns(world, "ts-handoff-ends")[0]?.session).toEqual(Option.some("session-1"));
    }),
  );

  it.live(
    "a correction round is an author run of its own that resumes the author's session, and the review run stays open",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-open";
        const world = yield* underReview(id);

        const review = world.tasks.get(id)!.runs.find((run) => run.role === "review")!;
        expect(review.open).toBe(true);
        expect(yield* exit(world, id, "returned", "author")).toEqual({ _tag: "NoRun" });
        expect(world.tasks.get(id)!.runs.find((run) => run.role === "review")).toEqual(review);

        expect(yield* correct(world, id, "rename the helper")).toEqual({
          _tag: "Started",
          fresh: false,
        });
        expect(world.spawned.at(-1)).toEqual([id, "author"]);
        expect(world.spawnSessions.at(-1)?.resume).toBe("session-1");
        expect(world.prompts.at(-1)).toContain("rename the helper");
        const runs = world.tasks.get(id)!.runs;
        expect(runs.filter((run) => run.work === "correction")).toMatchObject([
          { role: "author", open: true },
        ]);
        expect(runs.filter((run) => run.role === "review").map((run) => run.open)).toEqual([true]);
        // The round's agent is launched for the round's own run, which fences its writes.
        expect(world.spawnRuns.at(-1)).toBe(runs.find((run) => run.work === "correction")!.id);

        // The round's author fixes, commits and names its exit; the reviewer's run is not its to end.
        world.branches.set(`foreman/${id}`, { ...world.branches.get(`foreman/${id}`)!, tip: "c2" });
        expect((yield* exit(world, id, "done", "author"))._tag).toBe("Named");
        panes(world, id, { author: "settled" });
        yield* tick(world);
        yield* tick(world);
        yield* tick(world);

        const after = world.tasks.get(id)!;
        expect(after.runs.filter((run) => run.work === "correction")).toMatchObject([
          { open: false },
        ]);
        expect(after.runs.filter((run) => run.role === "review").map((run) => run.open)).toEqual([
          true,
        ]);
        expect(after.charges).toEqual([]);
        expect(world.spawned.filter(([, role]) => role === "author")).toHaveLength(2);

        // The reviewer approves the tip the round left, and the task lands without a new author.
        yield* exit(world, id, "approved", "review");
        panes(world, id, { review: "settled" });
        yield* tick(world);
        yield* tick(world);

        expect(world.merged).toEqual(["c2"]);
        expect(world.tasks.get(id)?.status).toBe("done");
      }),
  );

  it.live(
    "a harness with no session to resume starts the round fresh, told to read the worktree",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-fresh";
        usePolicy({ ...ALLOWED, slots: 2 });
        const world = new World(item(id, "open", []));
        yield* tick(world);
        onBranch(world, id)();
        yield* exit(world, id, "done");
        settled(world, id, "author");
        yield* tick(world);
        yield* tick(world);
        yield* tick(world);

        expect(yield* correct(world, id, "fix it")).toEqual({ _tag: "Started", fresh: true });
        expect(world.spawnSessions.at(-1)?.resume).toBeUndefined();
        expect(world.prompts.at(-1)).toContain("git log");
      }),
  );

  /** The round's author fixes, commits and names its exit; its pane settles and settle ends it. */
  const finishRound = (world: World, id: string, tip: string) =>
    Effect.gen(function* () {
      world.branches.set(`foreman/${id}`, { ...world.branches.get(`foreman/${id}`)!, tip });
      yield* exit(world, id, "done", "author");
      panes(world, id, { author: "settled" });
      yield* tick(world);
      yield* tick(world);
    });

  it.live("a second round waits for the first to end, and a third is refused", () =>
    Effect.gen(function* () {
      const id = "ts-round-limit";
      const world = yield* underReview(id);

      expect((yield* correct(world, id, "one"))._tag).toBe("Started");
      expect(yield* correct(world, id, "again")).toEqual({ _tag: "RoundOpen" });
      yield* finishRound(world, id, "c2");
      expect((yield* correct(world, id, "two"))._tag).toBe("Started");
      yield* finishRound(world, id, "c3");
      expect(yield* correct(world, id, "three")).toEqual({ _tag: "Limit", max: 2 });
    }),
  );

  it.live("the round's author terminal is ended after its exit, as the first one was", () =>
    Effect.gen(function* () {
      const id = "ts-round-ends";
      const world = yield* underReview(id);
      yield* correct(world, id, "one");
      yield* finishRound(world, id, "c2");

      expect(world.stopped.filter(([, role]) => role === "author")).toHaveLength(2);
    }),
  );

  it.live(
    "a reviewer's exit while the round runs waits for the round: nothing lands, and the task goes back once the round ends",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-reviewer-first";
        const world = yield* underReview(id);
        yield* correct(world, id, "one");

        yield* exit(world, id, "returned", "review");
        panes(world, id, { review: "settled" });
        yield* tick(world);
        yield* tick(world);

        expect(world.merged).toEqual([]);
        expect(world.spawned.filter(([, role]) => role === "author")).toHaveLength(2);

        yield* finishRound(world, id, "c2");
        yield* tick(world);
        yield* tick(world);

        const runs = world.tasks.get(id)!.runs;
        expect(runs.some((run) => run.open && run.role === "review")).toBe(false);
        expect(runs.some((run) => run.work === "correction" && run.open)).toBe(false);
        expect(world.merged).toEqual([]);
      }),
  );

  /** Another task's live author, so the fleet's slots are taken by work that is not this task's. */
  const busyElsewhere = (world: World, other: string) => {
    world.tasks.set(other, item(other, "in_progress", []));
    world.workers.set(other, {
      ...world.workers.get("ts-round-full")!,
      task: other,
      roles: new Map([["author", { state: "working", since: undefined }]]),
      state: "working",
    });
  };
  const liveRoles = (world: World, id: string) =>
    [...(world.workers.get(id)?.roles ?? [])].filter(([, role]) => role.state !== "gone");

  it.live(
    "with no free slot a correction round takes the reviewer's slot: the author keeps its rung, nothing is charged, ready work waits, and a review reads the round's tip",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-full";
        const world = yield* underReview(id);
        busyElsewhere(world, "ts-other");
        const ready = "ts-ready";
        world.tasks.set(ready, item(ready, "open", []));
        const dispatchedReady = () => world.spawned.some(([task]) => task === ready);
        const rung = authorRuns(world, id)[0]?.rung;

        expect(yield* correct(world, id, "rename the helper")).toEqual({
          _tag: "Started",
          fresh: false,
        });
        expect(world.stopped).toContainEqual([id, "review"]);
        // The reviewer's pane runs the command, so it stops after the round starts:
        // one agent over the slots for that moment, and back at the slots after it.
        expect(world.peakLive).toBe(3);
        expect(liveRoles(world, id).map(([role]) => role)).toEqual(["author"]);
        const after = world.tasks.get(id)!;
        expect(after.runs.filter((run) => run.role === "review")).toMatchObject([
          { open: false, ending: Option.some("released") },
        ]);
        const round = after.runs.filter((run) => run.work === "correction");
        expect(round).toMatchObject([{ role: "author", open: true }]);
        expect(round[0]?.rung).toEqual(rung);
        expect(after.charges).toEqual([]);
        expect(world.logs.some(([, line]) => line.includes("rename the helper"))).toBe(true);
        yield* tick(world);
        expect(dispatchedReady()).toBe(false);

        yield* finishRound(world, id, "c2");
        yield* tick(world);
        yield* tick(world);
        yield* tick(world);
        // The slot the round frees goes to the review that follows it, not to the ready task.
        expect(world.spawned.at(-1)).toEqual([id, "review"]);
        expect(dispatchedReady()).toBe(false);
        const review = world.tasks.get(id)!.runs.findLast((run) => run.role === "review");
        expect(review?.open).toBe(true);
        expect(review?.commit).toEqual(Option.some("c2"));

        // The ready task is dispatchable: it takes the first slot nothing else holds.
        world.workers.delete("ts-other");
        yield* tick(world);
        expect(dispatchedReady()).toBe(true);
      }),
  );

  it.live(
    "foreman correct refuses a full fleet when the reviewer holds no slot, and the reviewer can return the task",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-full";
        const world = yield* underReview(id);
        busyElsewhere(world, "ts-other");
        busyElsewhere(world, "ts-another");
        panes(world, id, { review: "gone" });
        const spawned = world.spawned.length;
        const cli = Command.make("foreman").pipe(
          Command.withSubcommands(subcommands(layerFor(world))),
        );
        expect(
          (yield* Effect.flip(
            Command.runWith(cli, { version: "test" })(["correct", id, "rename the helper"]).pipe(
              Effect.provide(BunServices.layer),
            ),
          )).message,
        ).toMatch(
          `no free slot for a correction round, and the reviewer holds no slot to give; return the task with foreman exit ${id} returned`,
        );
        expect(world.spawned).toHaveLength(spawned);
        expect(world.tasks.get(id)!.runs.some((run) => run.work === "correction")).toBe(false);
        expect((yield* exit(world, id, "returned", "review"))._tag).toBe("Named");
      }),
  );

  // The round's run is written before its agent starts. A full fleet's write
  // also released the reviewer, whose findings are in the log by then.
  it.live(
    "a round whose agent does not start takes its run back, and a reviewer whose slot it took stops",
    () =>
      Effect.gen(function* () {
        const id = "ts-round-full";
        const world = yield* underReview(id);
        busyElsewhere(world, "ts-other");
        world.spawnFails.add(id);

        yield* Effect.flip(correct(world, id, "rename the helper"));

        const runs = world.tasks.get(id)!.runs;
        expect(runs.some((run) => run.work === "correction")).toBe(false);
        expect(runs.filter((run) => run.role === "review")).toMatchObject([
          { open: false, ending: Option.some("released") },
        ]);
        expect(world.stopped).toContainEqual([id, "review"]);
        expect(world.logs.some(([, line]) => line.includes("rename the helper"))).toBe(true);

        // The task still stands at its review: a fresh one follows, and the
        // author is neither requeued nor charged.
        world.spawnFails.clear();
        const authors = authorRuns(world, id).length;
        yield* tick(world);
        yield* tick(world);
        expect(world.spawned.at(-1)).toEqual([id, "review"]);
        const after = world.tasks.get(id)!;
        expect(after.runs.findLast((run) => run.role === "review")?.open).toBe(true);
        expect(authorRuns(world, id)).toHaveLength(authors);
        expect(after.status).toBe("in_progress");
        expect(after.charges).toEqual([]);
      }),
  );

  it.live("a round whose agent does not start beside a free slot leaves the reviewer at work", () =>
    Effect.gen(function* () {
      const id = "ts-round-open";
      const world = yield* underReview(id);
      world.spawnFails.add(id);
      const before = world.tasks.get(id)!.runs;

      yield* Effect.flip(correct(world, id, "rename the helper"));

      expect(world.tasks.get(id)!.runs).toEqual(before);
      expect(world.stopped).not.toContainEqual([id, "review"]);
    }),
  );

  it.live("a findings log that fails changes nothing: the reviewer stays and no round starts", () =>
    Effect.gen(function* () {
      const id = "ts-round-full";
      const world = yield* underReview(id);
      busyElsewhere(world, "ts-other");
      world.logRefusing = "rename the helper";
      const before = world.tasks.get(id)!.runs;
      const spawned = world.spawned.length;

      yield* Effect.flip(correct(world, id, "rename the helper"));

      expect(world.spawned).toHaveLength(spawned);
      expect(world.stopped).not.toContainEqual([id, "review"]);
      expect(world.tasks.get(id)!.runs).toEqual(before);
      expect(liveRoles(world, id).map(([role]) => role)).toEqual(["review"]);
    }),
  );

  for (const [step, refuse] of [
    ["round count", (world: World) => void (world.countRoundFails = true)],
    ["log", (world: World) => void (world.logRefusing = "correction round 1 sent")],
  ] as const) {
    it.live(
      `a ${step} that fails after the round took the reviewer's slot still stops the reviewer: the fleet is back at its slots`,
      () =>
        Effect.gen(function* () {
          const id = "ts-round-full";
          const world = yield* underReview(id);
          busyElsewhere(world, "ts-other");
          refuse(world);

          yield* Effect.flip(correct(world, id, "rename the helper"));

          const runs = world.tasks.get(id)!.runs;
          expect(runs.filter((run) => run.role === "review")).toMatchObject([
            { open: false, ending: Option.some("released") },
          ]);
          expect(runs.filter((run) => run.work === "correction")).toMatchObject([{ open: true }]);
          expect(world.stopped).toContainEqual([id, "review"]);
          expect(liveRoles(world, id).map(([role]) => role)).toEqual(["author"]);
          expect(liveRoles(world, "ts-other").map(([role]) => role)).toEqual(["author"]);
        }),
    );
  }

  const retry = (world: World, id: string) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.read.pipe(Effect.andThen(dispatcher.retry(world.tasks.get(id)!))),
    ).pipe(Effect.provide(layerFor(world)));
  /** The task's author whose terminal is gone, as the roster reads it. */
  const vanish = (world: World, id: string) =>
    world.workers.set(id, { ...worker(id, "author", "gone"), repository: "/build/test" });

  it.live("an author and a reviewer are each launched for the run their record opened", () =>
    Effect.gen(function* () {
      const id = "ts-launched-for-run";
      const world = yield* underReview(id);

      const runs = world.tasks.get(id)!.runs;
      const launched = [
        runs.find((run) => run.role === "author")!.id,
        runs.find((run) => run.role === "review")!.id,
      ];
      expect(world.spawned).toEqual([
        [id, "author"],
        [id, "review"],
      ]);
      expect(new Set(launched).size).toBe(2);
      expect(world.spawnRuns).toEqual(launched);
    }),
  );

  it.live("a salvage author is launched for the run its record opened", () =>
    Effect.gen(function* () {
      const id = "ts-salvage-run";
      usePolicy(ALLOWED);
      const world = new World(item(id, "open", [ONBOARD]));

      yield* retry(world, id);

      const open = authorRuns(world, id).filter((run) => run.open);
      expect(world.spawned).toEqual([[id, "author"]]);
      expect(open).toHaveLength(1);
      expect(world.spawnRuns).toEqual([open[0]!.id]);
    }),
  );

  it.live("a retried author is launched for the run that replaces the vanished one", () =>
    Effect.gen(function* () {
      const id = "ts-retry-run";
      usePolicy(ALLOWED);
      const world = new World(item(id, "open", []));
      yield* tick(world);
      vanish(world, id);

      yield* retry(world, id);

      const runs = authorRuns(world, id);
      expect(runs).toMatchObject([
        { open: false, ending: Option.some("vanished") },
        { open: true },
      ]);
      expect(runs[1]!.id).not.toBe(runs[0]!.id);
      expect(world.spawnRuns).toEqual([runs[0]!.id, runs[1]!.id]);
    }),
  );

  // The replacement is recorded before its spawn, so a failed spawn finds the
  // vanished run already closed: only the new run is taken back.
  it.live("a retry whose agent does not start leaves the vanished run closed and requeues", () =>
    Effect.gen(function* () {
      const id = "ts-retry-fails";
      usePolicy(ALLOWED);
      const world = new World(item(id, "open", []));
      yield* tick(world);
      vanish(world, id);
      world.spawnFails.add(id);

      yield* Effect.flip(retry(world, id));

      const task = world.tasks.get(id)!;
      expect(task.runs).toMatchObject([
        { role: "author", open: false, ending: Option.some("vanished") },
      ]);
      expect(task.status).toBe("open");
      expect(world.spawned).toEqual([[id, "author"]]);
      expect(world.writes.filter((write) => write.startsWith("records.abandon"))).toEqual([
        "records.abandon",
      ]);
    }),
  );

  it.live("a round's author whose pane vanished ends the round", () =>
    Effect.gen(function* () {
      const id = "ts-round-vanished";
      const world = yield* underReview(id);
      const printed: Array<string> = [];
      const cli = Command.make("foreman").pipe(
        Command.withSubcommands(subcommands(layerFor(world))),
      );
      yield* Command.runWith(cli, { version: "test" })(["correct", id, "rename the helper"]).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (...args: ReadonlyArray<string>) => printed.push(args.join(" ")),
        }),
        Effect.provide(BunServices.layer),
      );
      expect(printed).toContain(`${id}: round sent; run foreman wait ${id} --role author`);
      const current = world.workers.get(id)!;
      const roles = new Map(current.roles);
      roles.delete("author");
      world.workers.set(id, { ...current, roles });
      yield* tick(world);
      yield* tick(world);

      const runs = world.tasks.get(id)!.runs;
      expect(runs.some((run) => run.work === "correction" && run.open)).toBe(false);
      expect(runs.some((run) => run.role === "review" && run.open)).toBe(false);
      expect(world.stopped).toContainEqual([id, "review"]);
      expect(world.tasks.get(id)!.parked).toBeUndefined();
    }),
  );

  it.live(
    "a landing whose completion failed after its records is completed by the next landing",
    () =>
      Effect.gen(function* () {
        const task = item("ts-unfinished", "open", []);
        const world = new World(task);
        world.completeFails.add(task.id);

        yield* tick(world);
        onBranch(world, task.id)();
        yield* exit(world, task.id, "done");
        settled(world, task.id, "author");
        yield* tick(world);
        yield* tick(world);
        yield* exit(world, task.id, "approved");
        settled(world, task.id, "review");
        yield* tick(world);
        yield* tick(world);

        expect(world.merged).toEqual(["c1"]);
        expect(world.tasks.get(task.id)?.status).toBe("in_progress");
        expect(authorRuns(world, task.id).at(-1)?.landed).toBe(true);

        // The commits are in, so the retry finds the branch in the checkout and
        // completes the task without merging it again.
        world.landing = { _tag: "Present" };
        yield* tick(world);
        expect(world.tasks.get(task.id)?.status).toBe("done");
      }),
  );

  it.live("direct: a completion that failed after its records is completed by the next tick", () =>
    Effect.gen(function* () {
      draw(DIRECT);
      const task = item("ts-direct-unfinished", "open", []);
      const world = new World(task);
      world.completeFails.add(task.id);

      yield* tick(world);
      world.headCommit = "h1";
      yield* exit(world, task.id, "done");
      settled(world, task.id, "author");
      yield* tick(world);
      yield* tick(world);
      yield* exit(world, task.id, "approved");
      settled(world, task.id, "review");
      yield* tick(world);
      yield* tick(world);
      expect(world.tasks.get(task.id)?.status).toBe("in_progress");

      yield* tick(world);
      expect(world.tasks.get(task.id)?.status).toBe("done");
    }),
  );

  it.live(
    "branch only: the author works in the operator's checkout, and the approved commit merges",
    () =>
      Effect.gen(function* () {
        draw(BRANCH_ONLY);
        const task = item("ts-branch", "open", []);
        const world = new World(task);

        yield* drive(world, task.id, onBranch(world, task.id));

        expect(world.opened[0]).toBe("/build/test");
        expect(world.workers.get(task.id)?.worktree).toBeUndefined();
        // The operator's checkout is never merged into.
        expect(world.caughtUp).toEqual([]);
        expect(world.merged).toEqual(["c1"]);
      }),
  );

  it.live(
    "direct: the author commits on the operator's branch, the reviewer reads from where it started, and done merges nothing",
    () =>
      Effect.gen(function* () {
        draw(DIRECT);
        const task = item("ts-direct", "open", []);
        const world = new World(task);

        yield* drive(world, task.id, () => {
          world.headCommit = "h1";
        });

        expect(world.opened[0]).toBe("/build/test");
        expect(authorRuns(world, task.id)[0]?.base).toEqual(Option.some("h0"));
        expect(world.prompts).toEqual(["author", "review from h0"]);
        // The reviewer's approval holds for the commit the checkout had when it read.
        expect(world.tasks.get(task.id)?.runs.find((run) => run.role === "review")?.commit).toEqual(
          Option.some("h1"),
        );
        expect(world.merged).toEqual([]);
        expect(
          world.logs.some(([id, line]) => id === task.id && line.includes("completed at done")),
        ).toBe(true);
      }),
  );

  it.live(
    "direct: a check runs on the checkout's HEAD against where the first author started",
    () =>
      Effect.gen(function* () {
        draw(
          DIRECT.flatMap((node): ReadonlyArray<PipelineNode> =>
            node.kind === "agent" && node.role === "author"
              ? [
                  { ...node, exits: node.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
                  { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
                  {
                    kind: "command",
                    id: "lint",
                    of: "check",
                    set: { command: "bun run lint" },
                    exits: [
                      { id: "passed", name: "passed", to: "review-gate" },
                      { id: "failed", name: "failed", to: "queue", fails: "author" },
                    ],
                  },
                ]
              : [node],
          ),
        );
        const task = item("ts-direct-lint", "in_progress", [], "test", [
          authorRun("cheap", { base: "h0", open: false, ending: "done", commit: "h1" }),
        ]);
        const world = new World(task);
        world.headCommit = "h1";

        yield* tick(world);

        expect(world.checked).toEqual([["h1", "bun run lint"]]);
        expect(world.checkBases).toEqual(["h0"]);
        expect(world.tasks.get(task.id)?.runs.find((run) => run.role === "check")?.ending).toEqual(
          Option.some("passed"),
        );
        expect(world.spawned).toEqual([[task.id, "review"]]);
      }),
  );

  it.live("direct: an exit after a correction round records the checkout's HEAD", () =>
    Effect.gen(function* () {
      draw(DIRECT);
      const task = item("ts-direct-round", "in_progress", [], "test", [
        authorRun("cheap", { base: "h0", open: false, ending: "done", commit: "h1" }),
        reviewRun("cheap", { commit: "h1" }),
      ]);
      const world = new World(task);
      world.headCommit = "h2";

      yield* Dispatcher.use((dispatcher) =>
        dispatcher.exit(task.id, "approved", Option.none()),
      ).pipe(Effect.provide(layerFor(world)));

      expect(world.tasks.get(task.id)?.runs.find((run) => run.role === "review")?.commit).toEqual(
        Option.some("h2"),
      );
    }),
  );

  it.live(
    "direct: a commit after the approval stops the task completing, and it goes to review again",
    () =>
      Effect.gen(function* () {
        draw(DIRECT);
        const task = item("ts-moved", "in_progress", [], "test", [
          authorRun("cheap", { base: "h0", open: false, ending: "done", commit: "h1" }),
          reviewRun("cheap", { ending: "approved", commit: "h1", open: false }),
        ]);
        const world = new World(task);
        world.headCommit = "h2";

        yield* tick(world);

        expect(world.tasks.get(task.id)?.status).toBe("in_progress");
        expect(world.spawned).toEqual([[task.id, "review"]]);
      }),
  );

  for (const [shape, nodes] of [
    ["branch only", BRANCH_ONLY],
    ["direct", DIRECT],
  ] as const) {
    it.live(
      `${shape}: the checkout takes one task at a time, even with two candidates in one tick`,
      () =>
        Effect.gen(function* () {
          draw(nodes);
          usePolicy({ ...ALLOWED, slots: 2 });
          const first = item("ts-first", "open", []);
          const second = item("ts-second", "open", []);
          const world = new World(first, second);

          yield* tick(world);
          expect(world.spawned).toEqual([[first.id, "author"]]);

          // Its author stops and is sent back: the task still holds the checkout.
          settled(world, first.id, "author");
          yield* world.records.release(first.id, { author: "returned" });
          world.workers.delete(first.id);
          yield* tick(world);
          expect(world.spawned.map(([id]) => id)).not.toContain(second.id);

          yield* world.records.write(first, {
            ...NO_WRITES,
            move: "complete",
            close: { author: "released", review: "released" },
            land: "committed",
          });
          // The landing those records stand for checks the operator's branch out again.
          world.checkedOut = undefined;
          yield* tick(world);
          expect(world.spawned.at(-1)).toEqual([second.id, "author"]);
        }),
    );
  }

  /** `nodes` with every land landing onto `onto`. */
  const landingOnto = (nodes: ReadonlyArray<PipelineNode>, onto: string) =>
    nodes.map((node) => (node.kind === "land" ? { ...node, onto } : node));

  it.live("a target that does not exist holds the project, and names the target", () =>
    Effect.gen(function* () {
      draw(landingOnto(EXAMPLE_PIPELINES.worktree.nodes, "develop"));
      const world = new World(item("ts-new", "open", []));

      const state = yield* reading(world);

      expect(world.spawned).toEqual([]);
      expect(state.held).toEqual([
        {
          project: "test",
          reason: "noBranch",
          detail: "develop, the branch this project's work lands on, does not exist",
        },
      ]);
    }),
  );

  it.live("a worktree task is opened on the branch its route lands on", () =>
    Effect.gen(function* () {
      draw(landingOnto(EXAMPLE_PIPELINES.worktree.nodes, "develop"));
      const world = new World(item("ts-new", "open", []));
      world.movedTips.set("develop", "d1");

      const state = yield* reading(world);

      expect(state.held).toEqual([]);
      expect(world.spawned).toEqual([["ts-new", "author"]]);
      expect(world.ontos).toEqual(["develop"]);
    }),
  );

  it.live(
    "branch only holds a checkout that does not have the target out, and names both branches",
    () =>
      Effect.gen(function* () {
        draw(landingOnto(BRANCH_ONLY, "develop"));
        const world = new World(item("ts-new", "open", []));
        world.movedTips.set("develop", "d1");

        const state = yield* reading(world);

        expect(world.spawned).toEqual([]);
        expect(state.held).toEqual([
          {
            project: "test",
            reason: "noBranch",
            detail:
              "work in this checkout lands on develop, but the checkout has main out: check develop out",
          },
        ]);
      }),
  );

  const reading = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    ).pipe(Effect.provide(layerFor(world)));

  it.live("a task branch out in the checkout holds every other task, and not its own review", () =>
    Effect.gen(function* () {
      draw(BRANCH_ONLY);
      const own = item("ts-own", "in_progress", [], "test", [authorDone("cheap", "c1")]);
      const other = item("ts-other", "open", []);
      const world = new World(own, other);
      world.checkedOut = `foreman/${own.id}`;
      onBranch(world, own.id)();

      const state = yield* reading(world);

      expect(world.spawned).toEqual([[own.id, "review"]]);
      expect(world.opened).toEqual(["/build/test"]);
      expect(world.tasks.get(other.id)?.status).toBe("open");
      expect(state.held).toEqual([
        { project: "test", reason: "busy", detail: "busy", branch: `foreman/${own.id}` },
      ]);
    }),
  );

  it.live(
    "branch only: queued tasks with earlier author runs hold nothing while no branch is out",
    () =>
      Effect.gen(function* () {
        draw(BRANCH_ONLY);
        const stopped = () => authorRun("cheap", { open: false, ending: "stopped" });
        const first = item("ts-queued-a", "open", [], "test", [stopped()]);
        const second = item("ts-queued-b", "open", [], "test", [stopped()]);
        const world = new World(first, second);

        const state = yield* reading(world);

        expect(state.held).toEqual([]);
        expect(world.spawned).toEqual([[first.id, "author"]]);
      }),
  );

  /** Answers the task's `intervene` row with diagnose, as the command and the dashboard do. */
  const diagnose = (world: World, id: string) =>
    Dispatcher.use((dispatcher) =>
      Effect.gen(function* () {
        yield* dispatcher.read;
        const row = rowFor(yield* SubscriptionRef.get(dispatcher.state), id, "intervene");
        if (row === undefined) return yield* Effect.die(`no row of ${id} takes intervene`);
        const action = performIntervene(dispatcher, row, "diagnose", "cheap");
        if (action === undefined) return yield* Effect.die(`no intervention for ${id}`);
        return yield* action;
      }),
    ).pipe(Effect.provide(layerFor(world)));

  it.live.each([
    ["continue", "continue", "author"],
    ["diagnose", "diagnose", "author"],
    ["review of uncommitted work", "review", "author"],
    ["review of committed work", "review", "review"],
  ] as const)(
    "foreman intervene %s refuses a full fleet and can replace its own live pane over capacity",
    ([, how, role]) =>
      Effect.gen(function* () {
        usePolicy({ slots: 1, fallback: 0 });
        const committed = role === "review";
        const task = item("ts-intervene", "in_progress", [], "test", [
          committed ? authorDone("cheap", "c1") : authorRun("cheap"),
        ]);
        const other = item("ts-intervene-other", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task, other);
        world.workers.set(other.id, worker(other.id, "author", "working"));
        if (committed) {
          onBranch(world, task.id)();
        } else {
          const worktree = directoryFor("/build/test", task.id);
          world.linkedWorktrees.set(worktree, `foreman/${task.id}`);
          world.dirty.add(worktree);
        }

        const cli = Command.make("foreman").pipe(
          Command.withSubcommands(subcommands(layerFor(world))),
        );
        const args = [
          "intervene",
          task.id,
          "--how",
          how,
          ...(committed ? [] : ["--rung", "cheap"]),
        ];
        const run = () =>
          Command.runWith(cli, { version: "test" })(args).pipe(Effect.provide(BunServices.layer));

        expect((yield* Effect.flip(run())).message).toContain(
          "no free slot: 1 live agent is running and the policy allows 1",
        );
        expect(world.spawned).toEqual([]);
        expect(world.stopped).toEqual([]);

        world.workers.set(task.id, worker(task.id, "author", "working"));
        yield* run();
        expect(world.stopped).toEqual([[task.id, "author"]]);
        expect(world.spawned).toEqual([[task.id, role]]);
      }),
  );

  it.live(
    "branch only: a claimed task with no worker is resumable only while the checkout holds its edits",
    () =>
      Effect.gen(function* () {
        draw(BRANCH_ONLY);
        const task = item("ts-branch-holds", "in_progress", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.checkedOut = `foreman/${task.id}`;

        expect((yield* reading(world)).resumable.has(task.id)).toBe(false);

        world.dirty.add("/build/test");
        expect((yield* reading(world)).resumable.has(task.id)).toBe(true);
      }),
  );

  it.live(
    "branch only: diagnose with no worker runs only while the checkout holds the task's edits",
    () =>
      Effect.gen(function* () {
        draw(BRANCH_ONLY);
        const clean = item("ts-branch-clean", "in_progress", [], "test", [authorRun("cheap")]);
        const cleanWorld = new World(clean);
        cleanWorld.checkedOut = `foreman/${clean.id}`;

        yield* diagnose(cleanWorld, clean.id);
        expect(cleanWorld.spawned).toEqual([]);

        const held = item("ts-branch-held", "in_progress", [], "test", [authorRun("cheap")]);
        const heldWorld = new World(held);
        heldWorld.checkedOut = `foreman/${held.id}`;
        heldWorld.dirty.add("/build/test");

        yield* diagnose(heldWorld, held.id);
        expect(heldWorld.spawned).toEqual([[held.id, "author"]]);
        expect(heldWorld.prompts).toEqual(["diagnose"]);
      }),
  );

  it.live("worktree: diagnose finds uncommitted work in the task's registered worktree", () =>
    Effect.gen(function* () {
      draw(EXAMPLE_PIPELINES.worktree.nodes);
      const task = item("ts-tree-holds", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      const worktree = directoryFor("/build/test", task.id);
      world.linkedWorktrees.set(worktree, `foreman/${task.id}`);
      world.dirty.add(worktree);

      yield* diagnose(world, task.id);
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live("worktree: a worktree left off its branch still holds the task's edits", () =>
    Effect.gen(function* () {
      draw(EXAMPLE_PIPELINES.worktree.nodes);
      const task = item("ts-detached-holds", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      const worktree = directoryFor("/build/test", task.id);
      // An agent that died mid-rebase leaves the worktree detached at foreman's path.
      world.linkedWorktrees.set(worktree, undefined);
      world.dirty.add(worktree);

      expect((yield* reading(world)).resumable.has(task.id)).toBe(true);

      yield* diagnose(world, task.id);
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live(
    "a new worktree and the printed prompt both use the worktrees root and the checkout's folder",
    () =>
      Effect.gen(function* () {
        draw(EXAMPLE_PIPELINES.worktree.nodes);
        // The checkout's folder differs from the project's name, and the two roots differ.
        usePolicy({ ...ALLOWED, projects: { test: { checkout: "/build/checkout-folder" } } });
        const base = resolve();
        const paths = Layer.succeed(Paths, {
          ...base,
          worktrees: "/scratch/worktrees",
          checkouts: "/scratch/checkouts",
        });
        const printed = Layer.succeed(Prompts, {
          ...Effect.runSync(Effect.service(Prompts).pipe(Effect.provide(promptText))),
          agent: (_block: AgentNode, run: AgentRun) => Effect.succeed(run.worktree),
        });
        const expected = "/scratch/worktrees/checkout-folder/foreman-ts-paths";
        const task = item("ts-paths", "open", []);
        const world = new World(task);
        const layer = layerFor(world, undefined, paths, undefined, undefined, printed);

        // One dispatcher, so the prompt reads the state the tick built.
        const text = yield* Dispatcher.use((dispatcher) =>
          dispatcher.tick.pipe(Effect.flatMap(() => dispatcher.prompt("author", task.id))),
        ).pipe(Effect.provide(layer));
        expect(world.opened[0]).toBe(expected);
        expect(text).toBe(expected);
      }),
  );

  it.live("worktree: a new open tells the fleet where an earlier foreman's worktree would be", () =>
    Effect.gen(function* () {
      draw(EXAMPLE_PIPELINES.worktree.nodes);
      const task = item("ts-old-folder", "open", []);
      const world = new World(task);

      yield* tick(world);

      expect(world.earlier[0]).toBe(
        `${legacyWorktreeFolder(resolve().checkouts, "test")}/${task.id}`,
      );
    }),
  );

  it.live("worktree: a worktree on its branch at any path still holds the task's edits", () =>
    Effect.gen(function* () {
      draw(EXAMPLE_PIPELINES.worktree.nodes);
      const task = item("ts-anywhere", "in_progress", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.linkedWorktrees.set("/somewhere/else", `foreman/${task.id}`);
      world.dirty.add("/somewhere/else");

      yield* diagnose(world, task.id);
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live("direct: queued tasks whose author runs recorded no base hold nothing", () =>
    Effect.gen(function* () {
      draw(DIRECT);
      const elsewhere = () => authorRun("cheap", { open: false, ending: "stopped" });
      const first = item("ts-moved-a", "open", [], "test", [elsewhere()]);
      const second = item("ts-moved-b", "open", [], "test", [elsewhere()]);
      const world = new World(first, second);

      const state = yield* reading(world);

      expect(state.held).toEqual([]);
      expect(world.spawned).toEqual([[first.id, "author"]]);
    }),
  );

  it.live("a direct task in the checkout holds another task's landing, and names itself", () =>
    Effect.gen(function* () {
      // Tasks labelled `direct` take a route with no branch; the rest take the standard one.
      draw([
        { kind: "source", id: "queue", filter: "", next: "which" },
        {
          kind: "router",
          id: "which",
          routes: [{ when: "label:direct", to: "d-start" }],
          else: "branch",
        },
        ...EXAMPLE_PIPELINES.worktree.nodes.filter((node) => node.kind !== "source"),
        { kind: "gate", id: "d-start", step: "author", next: "d-author" },
        {
          kind: "agent",
          id: "d-author",
          role: "author",
          model: "ladder",
          exits: [
            { id: "done", name: "done", to: "d-review-gate" },
            { id: "already-done", name: "already-done", to: "d-review-gate" },
          ],
        },
        { kind: "gate", id: "d-review-gate", step: "review", next: "d-review" },
        {
          kind: "agent",
          id: "d-review",
          role: "review",
          model: "reviewers",
          exits: [
            { id: "approved", name: "approved", to: "d-land-gate" },
            { id: "returned", name: "returned", to: "queue", fails: "author" },
          ],
        },
        { kind: "gate", id: "d-land-gate", step: "land", next: "d-done" },
        { kind: "done", id: "d-done" },
      ]);
      const direct = item("ts-direct", "in_progress", ["direct"], "test", [
        authorRun("cheap", { base: "h0" }),
      ]);
      const approved = item("ts-approved", "in_progress", [], "test", [
        authorDone("cheap", "c1"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]);
      const world = new World(direct, approved);
      world.workers.set(direct.id, {
        ...worker(direct.id, "author", "working"),
        directory: "/build/test",
        repository: "/build/test",
        worktree: undefined,
      });
      onBranch(world, approved.id)();

      const state = yield* reading(world);

      expect(world.merged).toEqual([]);
      expect(world.tasks.get(approved.id)?.status).toBe("in_progress");
      expect(state.held).toEqual([
        {
          project: "test",
          reason: "busy",
          detail: `${direct.id} works in the checkout until it leaves the pipeline`,
          branch: `foreman/${direct.id}`,
        },
      ]);

      yield* world.records.write(direct, {
        ...NO_WRITES,
        move: "complete",
        close: { author: "released", review: "released" },
        land: "committed",
      });
      yield* tick(world);
      expect(world.merged).toEqual(["c1"]);
    }),
  );

  it.live(
    "a dirty checkout holds a checkout start, and does not hold an approved worktree task's landing",
    () =>
      Effect.gen(function* () {
        // Tasks labelled `direct` take a route with no branch; the rest take the standard one.
        draw([
          { kind: "source", id: "queue", filter: "", next: "which" },
          {
            kind: "router",
            id: "which",
            routes: [{ when: "label:direct", to: "d-start" }],
            else: "branch",
          },
          ...EXAMPLE_PIPELINES.worktree.nodes.filter((node) => node.kind !== "source"),
          { kind: "gate", id: "d-start", step: "author", next: "d-author" },
          {
            kind: "agent",
            id: "d-author",
            role: "author",
            model: "ladder",
            exits: [
              { id: "done", name: "done", to: "d-review-gate" },
              { id: "already-done", name: "already-done", to: "d-review-gate" },
            ],
          },
          { kind: "gate", id: "d-review-gate", step: "review", next: "d-review" },
          {
            kind: "agent",
            id: "d-review",
            role: "review",
            model: "reviewers",
            exits: [
              { id: "approved", name: "approved", to: "d-land-gate" },
              { id: "returned", name: "returned", to: "queue", fails: "author" },
            ],
          },
          { kind: "gate", id: "d-land-gate", step: "land", next: "d-done" },
          { kind: "done", id: "d-done" },
        ]);
        const waiting = item("ts-direct-waiting", "open", ["direct"]);
        const approved = item("ts-worktree-approved", "in_progress", [], "test", [
          authorDone("cheap"),
          reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
        ]);
        const world = new World(waiting, approved);
        world.treeDirty = true;
        world.workers.set(approved.id, worker(approved.id, "review", "settled"));
        world.branches.set(`foreman/${approved.id}`, {
          branch: `foreman/${approved.id}`,
          merged: false,
          empty: false,
          stale: undefined,
          tip: "c1",
        });

        const state = yield* reading(world);

        expect(world.spawned).toEqual([]);
        expect(state.held).toEqual([
          {
            project: "test",
            reason: "dirty",
            detail:
              "uncommitted changes to uncommitted.txt; a start in the checkout waits for them",
          },
        ]);
        expect(floorOf(state).stalls?.author).toEqual({
          _tag: "no-input",
          waiting: 1,
          why: "the checkout has uncommitted changes",
        });
        expect(world.merged).toEqual(["c1"]);
      }),
  );

  it.live("a dirty checkout holds a start there, and not a worktree start", () =>
    Effect.gen(function* () {
      draw(DIRECT);
      const direct = item("ts-dirty", "open", []);
      const world = new World(direct);
      world.treeDirty = true;

      yield* tick(world);
      expect(world.spawned).toEqual([]);

      draw(EXAMPLE_PIPELINES.worktree.nodes);
      yield* tick(world);
      expect(world.spawned).toEqual([[direct.id, "author"]]);
    }),
  );

  it.live(
    "a dirty checkout publishes a dirty hold naming the changed file, and starts nothing there",
    () =>
      Effect.gen(function* () {
        draw(DIRECT);
        const direct = item("ts-dirty-hold", "open", []);
        const world = new World(direct);
        world.treeDirty = true;

        const state = yield* reading(world);

        expect(world.spawned).toEqual([]);
        expect(state.held).toEqual([
          {
            project: "test",
            reason: "dirty",
            detail:
              "uncommitted changes to uncommitted.txt; a start in the checkout waits for them",
          },
        ]);
      }),
  );

  it.live("a dirty worktree project publishes no hold, and the worktree start goes ahead", () =>
    Effect.gen(function* () {
      draw(EXAMPLE_PIPELINES.worktree.nodes);
      const task = item("ts-dirty-worktree", "open", []);
      const world = new World(task);
      world.treeDirty = true;

      const state = yield* reading(world);

      expect(state.held).toEqual([]);
      expect(world.spawned).toEqual([[task.id, "author"]]);
    }),
  );

  it.live(
    "the dirty hold clears on the first tick after the tree is clean, and the start goes ahead",
    () =>
      Effect.gen(function* () {
        draw(DIRECT);
        const direct = item("ts-dirty-clears", "open", []);
        const world = new World(direct);
        world.treeDirty = true;
        expect((yield* reading(world)).held.map((entry) => entry.reason)).toEqual(["dirty"]);

        world.treeDirty = false;
        const state = yield* reading(world);

        expect(state.held).toEqual([]);
        expect(world.spawned).toEqual([[direct.id, "author"]]);
      }),
  );

  it.live(
    "a canceled task in the checkout has its workspace ended, which hands the checkout back",
    () =>
      Effect.gen(function* () {
        draw(BRANCH_ONLY);
        const task = item("ts-cancel-branch", "canceled", [], "test", [authorRun("cheap")]);
        const world = new World(task);
        world.workers.set(task.id, {
          ...worker(task.id, "author", "gone"),
          directory: "/build/test",
          repository: "/build/test",
          worktree: undefined,
        });

        yield* tick(world);

        expect(world.closed).toEqual([task.id]);
      }),
  );

  it.live("a canceled task's live agent is ended and its workspace closed", () =>
    Effect.gen(function* () {
      draw(BRANCH_ONLY);
      const task = item("ts-cancel-live", "canceled", [], "test", [authorRun("cheap")]);
      const world = new World(task);
      world.workers.set(task.id, worker(task.id, "author", "working"));

      yield* tick(world);

      expect(world.closed).toEqual([task.id]);
    }),
  );
});

describe("a reviewer that stops without naming an exit, and one that names returned", () => {
  /** Two reviewers on two accounts, so a review that stops has another to take. */
  const layerFor = (world: World) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        seatsLayer(
          [
            testRung("low", { model: "a/low" }),
            testRung("mid", { level: 1, model: "b/mid" }),
            testRung("high", { level: 2, model: "c/high" }),
          ],
          [testReviewer("mid", { model: "b/mid" }), testReviewer("high", { model: "c/high" })],
        ),
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        Layer.succeed(Quota, {
          usage: (spends: Spends) =>
            Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
        }),
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );

  const tick = (world: World) => {
    usePolicy({ ...ALLOWED, slots: 1 });
    return Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layerFor(world)));
  };

  /** A task whose `reviewer` rung stopped with the pane settled and no verdict. */
  const stopped = (id: string, runs: ReadonlyArray<Run>) => {
    const world = new World(item(id, "in_progress", [], "test", runs));
    world.workers.set(id, { ...worker(id, "review", "settled"), repository: "/build/test" });
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    return world;
  };

  it.live("keeps the task in review, charges no attempt, and dispatches another reviewer", () =>
    Effect.gen(function* () {
      const world = stopped("ts-stopped", [authorDone("low"), reviewRun("mid")]);

      yield* tick(world);

      const task = world.tasks.get("ts-stopped");
      expect(task?.status).toBe("in_progress");
      expect(task?.labels).toEqual([]);
      expect(task?.charges).toEqual([]);
      expect(task?.parked).toBeUndefined();
      expect(task?.runs.slice(1)).toMatchObject([
        { rung: Option.some("mid"), open: false, ending: Option.some("stopped") },
        { rung: Option.some("high"), open: true },
      ]);
      expect(world.spawned).toEqual([["ts-stopped", "review"]]);
    }),
  );

  it.live("keeps recorded reviewer failures and the already-done claim when a spawn fails", () =>
    Effect.gen(function* () {
      const world = stopped("ts-spawn", [
        authorRun("low", { open: false, ending: "already-done" }),
        reviewRun("mid"),
      ]);
      world.spawnFails.add("ts-spawn");

      yield* tick(world).pipe(Effect.ignore);

      const runs = world.tasks.get("ts-spawn")?.runs ?? [];
      expect(runs).toMatchObject([
        { role: "author", ending: Option.some("already-done") },
        { rung: Option.some("mid"), open: false, ending: Option.some("stopped") },
      ]);
      expect(world.tasks.get("ts-spawn")?.status).toBe("in_progress");
    }),
  );

  it.live("hands the task to the operator when no reviewer is left", () =>
    Effect.gen(function* () {
      const world = stopped("ts-last", [
        authorDone("low"),
        reviewRun("mid", { open: false, ending: "stopped" }),
        reviewRun("high"),
      ]);

      yield* tick(world);

      const task = world.tasks.get("ts-last");
      expect(task?.status).toBe("open");
      expect(task?.labels).toEqual([]);
      expect(task?.parked).toContain("no reviewer is left");
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live(
    "a standard returned review keeps its workspace and claim, then authors a rung up through climb",
    () =>
      Effect.gen(function* () {
        const id = "ts-returned";
        const world = new World(item(id, "open", ["size:1"]));
        const exitNamed = (name: string) =>
          Dispatcher.use((dispatcher) => dispatcher.exit(id, name, Option.none())).pipe(
            Effect.provide(layerFor(world)),
          );
        const settle = (role: "author" | "review") =>
          world.workers.set(id, {
            ...world.workers.get(id)!,
            roles: new Map([[role, { state: "settled", since: undefined }]]),
            state: "settled",
          });

        yield* tick(world);
        expect(authoredBy(world.tasks.get(id)!)).toBe("low");
        world.branches.set(`foreman/${id}`, {
          branch: `foreman/${id}`,
          tip: "c1",
          merged: false,
          empty: false,
          stale: undefined,
        });
        yield* exitNamed("done");
        settle("author");
        yield* tick(world);
        yield* tick(world);
        expect(world.spawned.at(-1)).toEqual([id, "review"]);

        const workspace = world.workers.get(id)?.directory;
        yield* exitNamed("returned");
        expect(world.tasks.get(id)?.status).toBe("in_progress");
        settle("review");
        // The settled review terminal holds the slot until a tick ends it.
        yield* tick(world);
        yield* tick(world);
        expect(failuresOf(world.tasks.get(id)!)).toContain("low");
        expect(world.spawned.at(-1)).toEqual([id, "author"]);
        expect(authoredBy(world.tasks.get(id)!)).toBe("mid");
        expect(world.workers.get(id)?.directory).toBe(workspace);
        expect(world.opened.every((directory) => directory === workspace)).toBe(true);
        expect(world.writes).not.toContain("records.release");
        expect(world.rows.map((row) => row.move)).not.toContain("reopen");
        expect(world.closed).toEqual([]);
        expect(world.removed).toEqual([]);
      }),
  );

  it.live(
    "a charging exit wired back to the author, not the queue, charges the author's rung when its run closes",
    () =>
      Effect.gen(function* () {
        const drawn = join(policies, "pipelines.json");
        const nodes = EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
          node.id === "review" && node.kind === "agent"
            ? {
                ...node,
                exits: [
                  { id: "approved", name: "approved", to: "land-gate" },
                  { id: "returned", name: "returned", to: "start", fails: "author" as const },
                ],
              }
            : node,
        );
        writeFileSync(drawn, JSON.stringify({ pipelines: { test: { nodes } } }));
        try {
          const id = "ts-looped";
          const world = new World(item(id, "open", ["size:1"]));
          const exitNamed = (name: string) =>
            Dispatcher.use((dispatcher) => dispatcher.exit(id, name, Option.none())).pipe(
              Effect.provide(layerFor(world)),
            );
          const settle = (role: "author" | "review") =>
            world.workers.set(id, {
              ...world.workers.get(id)!,
              roles: new Map([[role, { state: "settled", since: undefined }]]),
              state: "settled",
            });

          yield* tick(world);
          world.branches.set(`foreman/${id}`, {
            branch: `foreman/${id}`,
            tip: "c1",
            merged: false,
            empty: false,
            stale: undefined,
          });
          yield* exitNamed("done");
          settle("author");
          yield* tick(world);
          yield* tick(world);
          expect(world.spawned.at(-1)).toEqual([id, "review"]);

          yield* exitNamed("returned");
          expect(world.tasks.get(id)?.status).toBe("in_progress");
          settle("review");
          yield* tick(world);
          yield* tick(world);

          expect(failuresOf(world.tasks.get(id)!)).toContain("low");
          // The wire leads back to the author, so the next tick dispatches the next
          // author a rung up, with no trip through the queue.
          expect(world.spawned.at(-1)).toEqual([id, "author"]);
          expect(authoredBy(world.tasks.get(id)!)).toBe("mid");
        } finally {
          rmSync(drawn, { force: true });
        }
      }),
  );
});

describe("a drawn pipeline", () => {
  const drawn = join(policies, "pipelines.json");
  const draw = (nodes: ReadonlyArray<PipelineNode>) =>
    writeFileSync(drawn, JSON.stringify({ pipelines: { test: { nodes } } }));
  afterEach(() => rmSync(drawn, { force: true }));

  /** The example pipeline with `change` made to its author block. */
  const withAuthor = (change: (author: AgentNode) => ReadonlyArray<PipelineNode>) =>
    EXAMPLE_PIPELINES.worktree.nodes.flatMap((node) =>
      node.kind === "agent" && node.id === "author" ? change(node) : [node],
    );

  /** A task its author handed off on commit c1, which is its branch's tip. */
  const handedOver = (id: string) => {
    const world = new World(item(id, "in_progress", [], "test", [authorDone("cheap", "c1")]));
    world.workers.set(id, worker(id, "author", "settled"));
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    return world;
  };

  /** The example pipeline with the author's `done` exit given the name `name` and the id `id`. */
  const authorDoneAs = (name: string, id: string) =>
    withAuthor((author) => [
      {
        ...author,
        exits: author.exits.map((exit) => (exit.id === "done" ? { ...exit, id, name } : exit)),
      },
    ]);

  /** The reading a tick publishes. */
  const readingOf = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.read.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    ).pipe(Effect.provide(layerFor(world)));

  it.live("a renamed exit keeps a task in flight at the block it leads to", () =>
    Effect.gen(function* () {
      draw(authorDoneAs("handed-off", "done"));
      const world = handedOver("ts-renamed");
      yield* tick(world);

      expect(world.spawned).toEqual([["ts-renamed", "review"]]);
      expect((yield* readingOf(world)).decisions).toEqual([]);
    }),
  );

  it.live("a returned review waiting at an author is no vanished author", () =>
    Effect.gen(function* () {
      const world = new World({
        ...item("ts-held", "in_progress", [], "test", [
          authorDone("cheap", "c1"),
          reviewRun("dear", { ending: "returned", commit: "c1", open: false }),
        ]),
        charges: [charged("cheap")],
      });
      world.workers.set("ts-held", worker("ts-held", "author", "gone"));
      world.branches.set("foreman/ts-held", {
        branch: "foreman/ts-held",
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      const reading = yield* readingOf(world);

      expect(reading.decisions).toEqual([]);
      expect(reading.working.map((row) => row.task.id)).toEqual(["ts-held"]);
      expect(rowsForView("working", reading).map((row) => row.detail)).toEqual([
        expect.stringContaining("at author"),
      ]);
      expect(
        publishedOf(reading, Option.none()).placements.find((row) => row.key === "ts-held")?.column,
      ).toBe("fixing");
    }),
  );

  it.live("a returned review waiting at climb for a slot is one row, not a decision", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 1 });
      const world = new World(
        item("ts-slotless", "in_progress", [], "test", [
          authorDone("cheap", "c1"),
          reviewRun("cheap", { ending: "returned", commit: "c1", open: false }),
        ]),
        item("ts-busy", "in_progress", [], "test", [authorRun("cheap")]),
      );
      world.workers.set("ts-busy", worker("ts-busy", "author", "working"));
      world.branches.set("foreman/ts-slotless", {
        branch: "foreman/ts-slotless",
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      const reading = yield* readingOf(world);

      expect(reading.decisions).toEqual([]);
      expect(rowsForView("attention", reading)).toEqual([]);
      expect(
        rowsForView("working", reading)
          .filter((row) => row.key === "ts-slotless")
          .map((row) => row.detail),
      ).toEqual([expect.stringContaining("at author")]);
      expect(
        publishedOf(reading, Option.none()).placements.find((row) => row.key === "ts-slotless")
          ?.column,
      ).toBe("fixing");
    }),
  );

  /** A task whose review returned on c1 a day ago, its author and reviewer panes idle and live. */
  const returnedWithIdlePanes = (id: string) => {
    const world = new World({
      ...item(id, "in_progress", [], "test", [
        authorDone("cheap", "c1"),
        reviewRun("dear", { ending: "returned", commit: "c1", open: false }),
      ]),
      // The fixture's ladder is one rung, so a charge on it would park the task.
      charges: [],
    });
    world.workers.set(id, {
      ...worker(id, "author", "settled"),
      roles: new Map([
        ["author", { state: "settled", since: Date.now() - 24 * 60 * 60_000 }],
        ["review", { state: "settled", since: Date.now() - 24 * 60 * 60_000 }],
      ]),
    });
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    return world;
  };

  it.live("a returned review dispatches its next author past the last lap's idle panes", () =>
    Effect.gen(function* () {
      const world = returnedWithIdlePanes("ts-granted");

      // The first tick ends the idle panes, which hold the slot until they are gone.
      yield* tick(world);
      yield* tick(world);

      expect(world.spawned).toEqual([["ts-granted", "author"]]);
    }),
  );

  it.live("a task whose last exit the drawing lost is a decision, not placed from its source", () =>
    Effect.gen(function* () {
      // The `done` exit removed and another added under its name: a fresh id.
      draw(authorDoneAs("done", "exit-qzvmktrwpa"));
      const world = handedOver("ts-lost");
      yield* tick(world);

      expect(world.spawned).toEqual([]);
      expect(world.writes).not.toContain("records.release");
      expect(world.tasks.get("ts-lost")?.status).toBe("in_progress");
      const reading = yield* readingOf(world);
      expect(reading.decisions.map((decision) => [decision.task.id, decision.cause])).toEqual([
        [
          "ts-lost",
          {
            _tag: "ExitGone",
            detail: "author no longer has the exit done the task's run named there",
          },
        ],
      ]);
      expect(reading.queue.map((task) => task.id)).not.toContain("ts-lost");
    }),
  );

  /** The example pipeline with the author's gate and the review's gate wired to nothing. */
  const IDLE_GATES = EXAMPLE_PIPELINES.worktree.nodes.map((node): PipelineNode =>
    node.kind === "gate" && (node.id === "start" || node.id === "review-gate")
      ? { kind: "gate", id: node.id, step: node.step }
      : node,
  );

  it.live(
    "a task before an idle block takes no step: an open one is not claimed, a claimed one keeps its claim",
    () =>
      Effect.gen(function* () {
        draw(IDLE_GATES);
        const world = handedOver("ts-idle-claimed");
        world.tasks.set("ts-idle-open", item("ts-idle-open", "open", [], "test"));
        yield* tick(world);

        expect(world.spawned).toEqual([]);
        expect(world.writes).not.toContain("records.release");
        expect(world.tasks.get("ts-idle-claimed")?.status).toBe("in_progress");
        expect(world.tasks.get("ts-idle-open")?.status).toBe("open");
        expect([...world.branches.keys()]).toEqual(["foreman/ts-idle-claimed"]);
        const reading = yield* readingOf(world);
        expect(
          reading.placed
            .map(({ task, placement }) => [task.id, placement])
            .sort(([one], [other]) => String(one).localeCompare(String(other))),
        ).toEqual([
          ["ts-idle-claimed", { _tag: "Idle", node: "review-gate", loose: ["next"] }],
          ["ts-idle-open", { _tag: "Idle", node: "start", loose: ["next"] }],
        ]);
      }),
  );

  it.live("a task before an idle block keeps its claim past the stale window", () =>
    Effect.gen(function* () {
      draw(IDLE_GATES);
      const world = handedOver("ts-idle-stale");
      const task = world.tasks.get("ts-idle-stale")!;
      world.tasks.set("ts-idle-stale", {
        ...task,
        lastActivityAt: new Date(task.lastActivityAt.getTime() - 48 * 60 * 60 * 1000),
      });
      world.workers.delete("ts-idle-stale");
      yield* tick(world);

      expect(world.writes).not.toContain("records.release");
      expect(world.tasks.get("ts-idle-stale")?.status).toBe("in_progress");
    }),
  );

  it.live("a task whose last exit the drawing lost keeps its claim past the stale window", () =>
    Effect.gen(function* () {
      draw(authorDoneAs("done", "exit-qzvmktrwpa"));
      const world = handedOver("ts-lost-stale");
      const task = world.tasks.get("ts-lost-stale")!;
      world.tasks.set("ts-lost-stale", {
        ...task,
        lastActivityAt: new Date(task.lastActivityAt.getTime() - 48 * 60 * 60 * 1000),
      });
      world.workers.delete("ts-lost-stale");
      yield* tick(world);

      expect(world.writes).not.toContain("records.release");
      expect(world.tasks.get("ts-lost-stale")?.status).toBe("in_progress");
    }),
  );
  it.live("an agent block pinned to a rung dispatches that rung", () =>
    Effect.gen(function* () {
      draw(withAuthor((author) => [{ ...author, model: "dear" }]));
      const world = new World(item("ts-pinned", "open", []));
      yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
        Effect.provide(
          Layer.provideMerge(
            Dispatcher.Default,
            Layer.mergeAll(
              noJudge,
              seatsLayer([testRung("cheap"), testRung("dear", { level: 1 })]),
              Layer.succeed(Fleet, world.fleet),
              Layer.succeed(Records, world.records),
              Layer.succeed(Tracker, world.tracker),
              Layer.succeed(Repository, world.repository),
              world.github,
              Quota.Default,
              fakeMachine,
              prompts,
              BunServices.layer,
            ),
          ),
        ),
      );

      expect(world.spawned).toEqual([["ts-pinned", "author"]]);
      expect(authoredBy(world.tasks.get("ts-pinned")!)).toBe("dear");
    }),
  );

  it.live("an agent block with slots of its own runs no more of its tasks at once", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 3 });
      draw(withAuthor((author) => [{ ...author, slots: 1 }]));
      const world = new World(item("ts-first", "open", []), item("ts-second", "open", []));
      yield* tick(world);
      expect(world.spawned).toEqual([["ts-first", "author"]]);

      // The first author is still at work, so the block stays full.
      yield* tick(world);
      expect(world.spawned).toEqual([["ts-first", "author"]]);
    }),
  );

  it.live("a park block hands the task to the operator once", () =>
    Effect.gen(function* () {
      draw(
        EXAMPLE_PIPELINES.worktree.nodes
          .map((node) =>
            node.kind === "router" && node.id === "retry"
              ? { ...node, routes: [{ when: "label:hold", to: "operator" }, ...node.routes] }
              : node,
          )
          .concat([{ kind: "park", id: "operator" }]),
      );
      const world = new World(item("ts-parked", "open", ["hold"]));
      yield* tick(world);
      yield* tick(world);

      expect(world.tasks.get("ts-parked")?.labels).toEqual(["hold"]);
      expect(world.tasks.get("ts-parked")?.parked).toBeDefined();
      expect(world.writes.filter((write) => write === "records.park")).toHaveLength(1);
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("a fallback task waits to park until an account has room", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 1 });
      draw([
        { kind: "source", id: "queue", filter: "", next: "operator" },
        { kind: "park", id: "operator" },
      ]);
      const task = item("ts-fallback-park", "open", []);
      const world = new World(task);
      const rung = testRung("cheap", { harness: "opencode", model: "openai/gpt" });
      const seats = Layer.merge(
        Layer.succeed(Settings, { ...testSettings(), idleGrace: 0 }),
        registryOf([rung], []),
      );
      const layer = (spent: ReadonlyArray<string>) =>
        layerFor(world, seats, Paths.layer, Signals.silent, quotaSpending(spent));

      const spentReading = yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
      ).pipe(Effect.provide(layer([spendsName(rung.spends)])));
      expect(spentReading.idle?.why).toEqual({ _tag: "NothingStartable", queued: 1 });
      expect(world.tasks.get(task.id)?.parked).toBeUndefined();
      expect(world.writes).not.toContain("records.park");
      expect(world.spawned).toEqual([]);

      yield* Dispatcher.use((dispatcher) =>
        dispatcher.tick.pipe(Effect.andThen(dispatcher.tick)),
      ).pipe(Effect.provide(layer([])));
      expect(world.tasks.get(task.id)?.parked).toBe("test's pipeline parks it at operator.");
      expect(world.writes.filter((write) => write === "records.park")).toHaveLength(1);
      expect(world.spawned).toEqual([]);
    }),
  );

  it.live("a claimed task whose exit leads to a park block is parked once", () =>
    Effect.gen(function* () {
      draw(
        withAuthor((author) => [
          // A claim must pass a review before a park, so only `done` is checked.
          {
            ...author,
            exits: author.exits.map((exit) =>
              exit.name === "done" ? { ...exit, to: "lint-gate" } : exit,
            ),
          },
          { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
          {
            kind: "command",
            id: "lint",
            of: "check",
            set: { command: "bun run lint" },
            exits: [
              { id: "passed", name: "passed", to: "review-gate" },
              { id: "failed", name: "failed", to: "operator" },
            ],
          },
          { kind: "park", id: "operator" },
        ]),
      );
      const world = handedOver("ts-to-park");
      world.checking = { _tag: "Failed", output: "lint: 3 problems" };
      yield* tick(world);
      yield* tick(world);
      yield* tick(world);

      const task = world.tasks.get("ts-to-park");
      expect(task?.parked).toBeDefined();
      expect(world.writes.filter((write) => write === "records.park")).toHaveLength(1);
      expect(world.spawned).toEqual([]);
    }),
  );

  describe("the floor's stalls follow the drawn route", () => {
    const IDLE = { _tag: "no-input", waiting: 0, why: null };
    const lint = (
      failed: Extract<PipelineNode, { kind: "command" }>["exits"][number],
    ): ReadonlyArray<PipelineNode> =>
      withAuthor((author) => [
        { ...author, exits: author.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
        { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
        {
          kind: "command",
          id: "lint",
          of: "check",
          set: { command: "bun run lint" },
          exits: [{ id: "passed", name: "passed", to: "review-gate" }, failed],
        },
      ]);

    /** The stalls after one tick over `id` with these runs, while another task's author holds the one slot. */
    const stallsWith = (
      id: string,
      runs: ReadonlyArray<Run>,
      tip = "c1",
      status: Item["status"] = "in_progress",
    ) =>
      Effect.gen(function* () {
        const world = new World(
          item(id, status, [], "test", runs),
          item("ts-busy", "in_progress", [], "test", [authorRun("cheap")]),
        );
        world.workers.set("ts-busy", worker("ts-busy", "author", "working"));
        world.branches.set(`foreman/${id}`, {
          branch: `foreman/${id}`,
          merged: false,
          empty: false,
          stale: undefined,
          tip,
        });
        const state = yield* Dispatcher.use((dispatcher) =>
          dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
        ).pipe(Effect.provide(layerFor(world)));
        expect(world.spawned).toEqual([]);
        return floorOf(state).stalls;
      });

    it.live("a check drawn before the review is output-full while the work it passed waits", () =>
      Effect.gen(function* () {
        draw(lint({ id: "failed", name: "failed", to: "queue", fails: "author" }));
        const stalls = yield* stallsWith("ts-passed", [
          authorDone("cheap", "c1"),
          checkRun("lint", "c1", "passed"),
        ]);

        expect(stalls?.proof).toEqual({ _tag: "output-full", waitsOn: "review" });
        expect(stalls?.review).toMatchObject({ _tag: "no-input", waiting: 1 });
        expect(stalls?.author).toEqual({ _tag: "working" });
      }),
    );

    it.live("a check that fails work back to the queue fills the queue, not proof", () =>
      Effect.gen(function* () {
        draw(lint({ id: "failed", name: "failed", to: "queue", fails: "author" }));
        // Settling the failed check reopened the task: it is queued again.
        const stalls = yield* stallsWith(
          "ts-requeued",
          [authorDone("cheap", "c1"), checkRun("lint", "c1", "failed")],
          "c1",
          "open",
        );

        expect(stalls?.proof).toEqual(IDLE);
        expect(stalls?.queue).toEqual({ _tag: "output-full", waitsOn: "author" });
      }),
    );

    it.live("a check that fails work back to its author fills no stage", () =>
      Effect.gen(function* () {
        draw(lint({ id: "failed", name: "failed", to: "climb", fails: "author" }));
        const stalls = yield* stallsWith("ts-failed", [
          authorDone("cheap", "c1"),
          checkRun("lint", "c1", "failed"),
        ]);

        expect(stalls?.proof).toEqual(IDLE);
        expect(stalls?.queue).toEqual(IDLE);
      }),
    );

    it.live("a review that returns work to its author fills no stage", () =>
      Effect.gen(function* () {
        const stalls = yield* stallsWith("ts-returned", [
          authorDone("cheap", "c1"),
          reviewRun("cheap", { ending: "returned", commit: "c1", open: false }),
        ]);

        expect(stalls?.review).toEqual(IDLE);
        expect(stalls?.queue).toEqual(IDLE);
      }),
    );

    it.live("a landing is output-full while the check drawn after it is held", () =>
      Effect.gen(function* () {
        draw([
          ...EXAMPLE_PIPELINES.worktree.nodes.map((node): PipelineNode =>
            node.kind === "land" ? { ...node, exits: [{ ...LANDED_EXIT, to: "smoke" }] } : node,
          ),
          {
            kind: "command",
            id: "smoke",
            of: "check",
            set: { command: "./scripts/smoke" },
            exits: [
              { id: "passed", name: "passed", to: "finished" },
              { id: "failed", name: "failed", to: "held" },
            ],
          },
          { kind: "done", id: "finished" },
          { kind: "park", id: "held" },
        ]);
        usePolicy({ ...ALLOWED, mode: "paused" });
        const stalls = yield* stallsWith(
          "ts-landed",
          [
            authorDone("cheap", "c1"),
            reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
            landRun("land", "m1"),
          ],
          "m1",
        );

        expect(stalls?.landing).toEqual({ _tag: "output-full", waitsOn: "proof" });
        expect(stalls?.proof).toEqual({ _tag: "no-input", waiting: 1, why: "the fleet is paused" });
      }),
    );
  });

  describe("with a check after the author", () => {
    beforeEach(() =>
      draw(
        withAuthor((author) => [
          { ...author, exits: author.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
          { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
          {
            kind: "command",
            id: "lint",
            of: "check",
            set: { command: "bun run lint" },
            exits: [
              { id: "passed", name: "passed", to: "review-gate" },
              { id: "failed", name: "failed", to: "queue", fails: "author" },
            ],
          },
        ]),
      ),
    );

    it.live("a pass records the commit it ran on, and the same tick sends the reviewer", () =>
      Effect.gen(function* () {
        const world = handedOver("ts-lint");
        yield* tick(world);

        expect(world.checked).toEqual([["c1", "bun run lint"]]);
        expect(world.tasks.get("ts-lint")?.runs.find((run) => run.role === "check")).toMatchObject({
          node: Option.some("lint"),
          commit: Option.some("c1"),
          ending: Option.some("passed"),
        });
        expect(world.spawned).toEqual([["ts-lint", "review"]]);
      }),
    );

    it.live("a commit after the pass is checked again before the next review", () =>
      Effect.gen(function* () {
        const world = handedOver("ts-moved");
        yield* tick(world);
        // The reviewer approves c1, and then someone commits c2 on the branch.
        yield* world.records.endReview("ts-moved", "approved");
        world.workers.set("ts-moved", worker("ts-moved", "review", "settled"));
        world.branches.set("foreman/ts-moved", {
          ...world.branches.get("foreman/ts-moved")!,
          tip: "c2",
        });
        yield* tick(world);

        expect(world.checked).toEqual([
          ["c1", "bun run lint"],
          ["c2", "bun run lint"],
        ]);
        expect(world.merged).toEqual([]);
      }),
    );

    it.live("a failure returns the task a rung up with the output in its log", () =>
      Effect.gen(function* () {
        const world = handedOver("ts-red");
        world.checking = { _tag: "Failed", output: "lint: 3 problems" };
        yield* tick(world);

        const task = world.tasks.get("ts-red");
        expect(task?.status).toBe("open");
        expect(failuresOf(task!)).toContain("cheap");
        expect(task?.runs.at(-1)).toMatchObject({
          role: "check",
          commit: Option.some("c1"),
          ending: Option.some("failed"),
        });
        expect(
          world.logs.some(
            ([id, message]) => id === "ts-red" && message.includes("lint: 3 problems"),
          ),
        ).toBe(true);
        expect(world.notifications).toContain("Check failed");
      }),
    );

    it.live("a ground that is not ready records nothing, and the check runs again", () =>
      Effect.gen(function* () {
        const world = handedOver("ts-held");
        world.checking = { _tag: "Held", detail: "index.lock" };
        yield* tick(world);
        expect(world.tasks.get("ts-held")?.runs.filter((run) => run.role === "check")).toEqual([]);

        world.checking = { _tag: "Passed", verified: true };
        yield* tick(world);
        expect(world.checked).toHaveLength(2);
      }),
    );
  });
});

describe("a route that goes on past its land", () => {
  const drawn = join(policies, "pipelines.json");
  afterEach(() => rmSync(drawn, { force: true }));

  /** The worktree example, its land going on to a smoke check, then a done or a park. */
  const drawOnward = () =>
    writeFileSync(
      drawn,
      JSON.stringify({
        pipelines: {
          test: {
            nodes: [
              ...EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
                node.kind === "land" ? { ...node, exits: [{ ...LANDED_EXIT, to: "smoke" }] } : node,
              ),
              {
                kind: "command",
                id: "smoke",
                of: "check",
                set: { command: "bun run smoke" },
                exits: [
                  { id: "passed", name: "passed", to: "finished" },
                  { id: "failed", name: "failed", to: "held" },
                ],
              },
              { kind: "done", id: "finished" },
              { kind: "park", id: "held" },
            ],
          },
        },
      }),
    );

  /**
   * A task its reviewer approved on c1, its branch's tip, which lands as the
   * merge m1 onto t0. The fake merge leaves the branch as it found it, so the
   * landing answer marks it merged, as git would read it after: an unmerged
   * branch of a done task is work `recover` claims back.
   */
  const approved = (id: string) => {
    const world = new World(
      item(id, "in_progress", [], "test", [
        authorDone("cheap"),
        reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
      ]),
    );
    world.branches.set(`foreman/${id}`, {
      branch: `foreman/${id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    world.landing = () => {
      const branch = world.branches.get(`foreman/${id}`);
      if (branch !== undefined) world.branches.set(branch.branch, { ...branch, merged: true });
      return { _tag: "Merged", commit: "m1", base: "t0", verified: true };
    };
    return world;
  };
  const completions = (world: World) => world.rows.filter((row) => row.move === "complete");

  it.live(
    "the landed commit is checked once, and the task completes once at the done after it",
    () =>
      Effect.gen(function* () {
        drawOnward();
        const world = approved("ts-onward");
        yield* tick(world);

        const landed = world.tasks.get("ts-onward");
        expect(world.merged).toEqual(["c1"]);
        expect(landed?.status).toBe("in_progress");
        expect(landed?.runs.find((run) => run.role === "land")).toMatchObject({
          node: Option.some("land"),
          commit: Option.some("m1"),
          base: Option.some("t0"),
          ending: Option.some("landed"),
        });
        expect(world.closed).toEqual(["ts-onward"]);

        // The branch is not what the rest of the route reads: a pull-request
        // landing drops it at once, and the sweep may prune it.
        world.branches.delete("foreman/ts-onward");
        yield* tick(world);
        yield* tick(world);
        yield* tick(world);

        // The check judged the landed commit against the target before the landing.
        expect(world.checked).toEqual([["m1", "bun run smoke"]]);
        expect(world.checkBases).toEqual(["t0"]);
        expect(world.tasks.get("ts-onward")?.status).toBe("done");
        expect(completions(world)).toHaveLength(1);
        expect(world.merged).toEqual(["c1"]);
        expect(world.spawned).toEqual([]);
      }),
  );

  it.live("a failed check after the land parks the task, and lands nothing again", () =>
    Effect.gen(function* () {
      drawOnward();
      const world = approved("ts-smoky");
      world.checking = { _tag: "Failed", output: "smoke: 502 from /health" };
      yield* tick(world);
      yield* tick(world);
      yield* tick(world);

      const task = world.tasks.get("ts-smoky");
      expect(task?.parked).toBeDefined();
      expect(world.writes.filter((write) => write === "records.park")).toHaveLength(1);
      expect(world.checked).toEqual([["m1", "bun run smoke"]]);
      expect(world.merged).toEqual(["c1"]);
      expect(completions(world)).toEqual([]);
    }),
  );

  it.live("a check of the project waits until the project's proof is done", () =>
    Effect.gen(function* () {
      drawOnward();
      const world = approved("ts-first");
      yield* Dispatcher.use((dispatcher) =>
        Effect.gen(function* () {
          // The first task lands and waits at its smoke check.
          yield* dispatcher.tick;
          expect(world.merged).toEqual(["c1"]);
          expect(world.checked).toEqual([]);

          // A second approved task's proof holds the project's ground.
          const second = item("ts-second", "in_progress", [], "test", [
            authorDone("cheap"),
            reviewRun("cheap", { ending: "approved", commit: "c2", open: false }),
          ]);
          world.tasks.set(second.id, second);
          world.branches.set("foreman/ts-second", {
            branch: "foreman/ts-second",
            merged: false,
            empty: false,
            stale: undefined,
            tip: "c2",
          });
          world.proofGate = yield* Deferred.make<void>();
          yield* dispatcher.tick;
          expect(world.proofsStarted).toEqual(["c1", "c2"]);
          expect(world.checked).toEqual([]);

          // Once the proof is read, the check takes its turn.
          yield* Deferred.succeed(world.proofGate, undefined);
          yield* quiet();
          yield* dispatcher.tick;
          yield* dispatcher.tick;
          expect(world.checked.map(([commit]) => commit)).toContain("m1");
        }),
      ).pipe(Effect.provide(layerFor(world)));
    }),
  );

  // A landing interrupted after its merge finds the commits already in the
  // target next time. The branch tip is no landed commit, and the commits it
  // started from hold the same work, so the land run names the move the
  // target's reflog records: the merge and the tip before it.
  it.live("an interrupted landing writes the move its target's reflog records", () =>
    Effect.gen(function* () {
      drawOnward();
      const world = approved("ts-resumed");
      world.landing = () => {
        world.branches.set("foreman/ts-resumed", {
          ...world.branches.get("foreman/ts-resumed")!,
          merged: true,
        });
        return { _tag: "Present" };
      };
      world.arrived = { commit: "m1", base: "t0" };
      yield* tick(world);
      yield* tick(world);
      yield* tick(world);

      const task = world.tasks.get("ts-resumed");
      expect(task?.runs.find((run) => run.role === "land")).toMatchObject({
        commit: Option.some("m1"),
        base: Option.some("t0"),
      });
      expect(world.checked).toEqual([["m1", "bun run smoke"]]);
      expect(world.checkBases).toEqual(["t0"]);
      expect(task?.status).toBe("done");
      expect(completions(world)).toHaveLength(1);
    }),
  );

  it.live("an interrupted landing whose move the reflog lost holds, and completes nothing", () =>
    Effect.gen(function* () {
      drawOnward();
      const world = approved("ts-lost");
      world.landing = { _tag: "Present" };
      const holds = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        yield* dispatcher.tick;
        return (yield* SubscriptionRef.get(dispatcher.state)).landingHolds;
      }).pipe(Effect.provide(layerFor(world)));

      expect(holds.get("ts-lost")).toContain("does not record the move");
      const task = world.tasks.get("ts-lost");
      expect(task?.status).toBe("in_progress");
      expect(task?.runs.filter((run) => run.role === "land")).toEqual([]);
      expect(world.checked).toEqual([]);
      expect(completions(world)).toEqual([]);
    }),
  );

  // A confirmed claim brought nothing into the target, so there is no landing
  // for the blocks after the land to check: the task completes there.
  it.live("a confirmed claim completes at a land that goes on, and writes no land run", () =>
    Effect.gen(function* () {
      drawOnward();
      const world = new World(
        item("ts-claimed", "in_progress", [], "test", [
          authorRun("cheap", { open: false, ending: "already-done" }),
          reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
        ]),
      );
      world.landing = { _tag: "Present" };
      world.arrived = { commit: "m1", base: "t0" };
      world.branches.set("foreman/ts-claimed", {
        branch: "foreman/ts-claimed",
        merged: true,
        empty: true,
        stale: undefined,
        tip: "c1",
      });
      yield* tick(world);

      const task = world.tasks.get("ts-claimed");
      expect(task?.status).toBe("done");
      expect(task?.runs.filter((run) => run.role === "land")).toEqual([]);
      expect(world.checked).toEqual([]);
    }),
  );

  it.live("a land with no exits completes its task at the landing and writes no land run", () =>
    Effect.gen(function* () {
      writeFileSync(drawn, JSON.stringify({ pipelines: { test: EXAMPLE_PIPELINES.worktree } }));
      const world = approved("ts-ends");
      yield* tick(world);

      const task = world.tasks.get("ts-ends");
      expect(task?.status).toBe("done");
      expect(task?.runs.filter((run) => run.role === "land")).toEqual([]);
      expect(completions(world)).toHaveLength(1);
    }),
  );

  it.live("a land that declares an empty exit list ends its route like one with none", () =>
    Effect.gen(function* () {
      const pipeline = EXAMPLE_PIPELINES.worktree;
      const nodes = pipeline.nodes.map((node) =>
        node.kind === "land" ? { ...node, exits: [] } : node,
      );
      writeFileSync(drawn, JSON.stringify({ pipelines: { test: { ...pipeline, nodes } } }));
      const world = approved("ts-empty");
      yield* tick(world);

      const task = world.tasks.get("ts-empty");
      expect(task?.status).toBe("done");
      expect(task?.runs.filter((run) => run.role === "land")).toEqual([]);
      expect(completions(world)).toHaveLength(1);
    }),
  );
});

describe("foreman pipeline place", () => {
  it.live("prints where each task stands, and writes nothing", () =>
    Effect.gen(function* () {
      const queued = item("ts-queued", "open", []);
      const approved = withRuns(
        item("ts-approved", "in_progress", [], "test", [authorDone("cheap", "c1")]),
        [reviewRun("cheap", { ending: "approved", commit: "c1", open: false })],
        "c1",
      );
      const world = new World(queued, approved);
      world.branches.set(`foreman/${approved.id}`, {
        branch: `foreman/${approved.id}`,
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });
      const printed: Array<string> = [];

      yield* Command.runWith(
        pipelineCommand(
          layerFor(
            world,
            seatsLayer(
              [testRung("cheap", { harness: "opencode", model: "openai/gpt" })],
              [testReviewer("cheap", { harness: "opencode", model: "openai/gpt" })],
            ),
          ),
        ),
        { version: "test" },
      )(["place"]).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          log: (...args: ReadonlyArray<string>) => printed.push(args.join(" ")),
        }),
        Effect.provide(
          Layer.merge(
            Registry.layerSql.pipe(
              Layer.provideMerge(ScratchStore.connected),
              Layer.provide(testLoginsLayer),
            ),
            Paths.layer.pipe(Layer.provideMerge(BunServices.layer)),
          ),
        ),
      );

      expect(printed).toEqual([
        "ts-queued  test  at author waiting  gates: start (author)  ahead: 2  ts-queued",
        "ts-approved  test  at land waiting  gates: land-gate (land)  ahead: 0  ts-approved",
      ]);
      expect(world.writes).toEqual([]);
      expect(world.spawned).toEqual([]);
    }),
  );
});

describe("foreman pipeline trace", () => {
  const drawn = join(policies, "pipelines.json");
  afterEach(() => rmSync(drawn, { force: true }));
  /** Three rungs on one bare harness, so a review always has a rung above its author. */
  const THREE: Ladder = [
    {
      name: "low",
      harness: "test",
      level: 0,
      model: "a/low",
      spends: spendsUnder("test", "a/low"),
      enabled: true,
      author: true,
      unmetered: false,
    },
    {
      name: "mid",
      harness: "test",
      level: 1,
      model: "b/mid",
      spends: spendsUnder("test", "b/mid"),
      enabled: true,
      author: true,
      unmetered: false,
    },
    {
      name: "high",
      harness: "test",
      level: 2,
      model: "c/high",
      spends: spendsUnder("test", "c/high"),
      enabled: true,
      author: true,
      unmetered: false,
    },
  ];
  /** A free opencode rung, whose screen can show a usage wall, then a rung on another account. */
  const WALLED: Ladder = [
    {
      name: "free",
      harness: "opencode",
      level: 0,
      model: "opencode/free-model",
      spends: spendsUnder("opencode", "opencode/free-model"),
      enabled: true,
      author: true,
      unmetered: false,
    },
    {
      name: "dear",
      harness: "test",
      level: 1,
      model: "anthropic/claude",
      spends: spendsUnder("test", "anthropic/claude"),
      enabled: true,
      author: true,
      unmetered: false,
    },
  ];

  /**
   * Each rung above the bottom as a reviewer of its own name and model, so a
   * review of the bottom's work and of the next rung's work each has a reader
   * of another model.
   */
  const reviewersOf = (ladder: Ladder): ReadonlyArray<Reviewer> =>
    ladder.slice(1).map((rung) => ({
      name: rung.name,
      harness: rung.harness,
      model: rung.model ?? rung.name,
      spends: rung.spends,
      thinking: "high",
      unmetered: false,
    }));

  const layerWith = (world: World, ladder: Ladder) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        seatsLayer(ladder, reviewersOf(ladder)),
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        Layer.succeed(Quota, {
          usage: (spends: Spends) =>
            Effect.succeed({ account: spendsName(spends), plan: undefined, allowances: [] }),
        }),
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );

  /**
   * Plays the events in a world, as an agent's pane, the operator and the
   * proving ground would make them, and answers where the task stands after
   * the start and after each event. A check or a landing is held until its
   * event says how it ends, so the task waits at that block as the trace's
   * does.
   *
   * One dispatcher plays the whole walk, as `foreman serve` runs one for
   * every tick. Its layer migrates and seeds a fresh SQLite registry, which
   * costs dozens of ticks, so the layer is built once per walk.
   */
  const played = (ladder: Ladder, pipeline: Pipeline, events: ReadonlyArray<TraceEvent>) => {
    const id = "ts-traced";
    const branch = `foreman/${id}`;
    // Size 1, as the trace pretends: the same start rung on both sides of the comparison.
    const world = new World(item(id, "open", ["size:1"]));
    world.branches.set(branch, {
      branch,
      tip: "c0",
      merged: false,
      empty: false,
      stale: undefined,
    });
    const settle = Effect.gen(function* () {
      for (let round = 0; round < 3; round++) yield* Dispatcher.use((d) => d.tick);
      hold(world);
      world.screens.delete(id);
      const task = world.tasks.get(id)!;
      // A landed branch is pruned, so its tip is gone: the placement is read without it.
      return place(pipeline, factsOf({ ...task, tip: world.branches.get(branch)?.tip }, pipeline));
    });

    return Effect.gen(function* () {
      hold(world);
      const placements = [yield* settle];
      for (const event of events) {
        yield* happen(world, id, event, pipeline);
        placements.push(yield* settle);
      }
      return { placements, parked: world.tasks.get(id)!.parked };
    }).pipe(Effect.provide(layerWith(world, ladder)));
  };

  const hold = (world: World) => {
    world.checking = { _tag: "Held", detail: "held for the trace" };
    world.landing = { _tag: "Held", detail: "held for the trace" };
  };

  /** How the proving ground ends a held check or landing, by the trace's event. */
  const OUTCOMES: Record<string, (world: World) => void> = {
    passed: (world) => (world.checking = { _tag: "Passed", verified: true }),
    failed: (world) => (world.checking = { _tag: "Failed", output: "lint: 3 problems" }),
    landed: (world) =>
      (world.landing = { _tag: "Merged", commit: "m1", base: "t0", verified: true }),
  };

  /**
   * Makes one event happen to the task's open agent: an author commits on the
   * next made-up commit before its exit, a wall shows on its screen, and its
   * pane goes idle. A check's or a landing's event sets its outcome.
   */
  const happen = (world: World, id: string, event: TraceEvent, pipeline: Pipeline) =>
    Effect.gen(function* () {
      OUTCOMES[event]?.(world);
      const role = openAgentOf(pipeline, world.tasks.get(id)!)?.block.role;
      if (role === undefined) return;
      const branch = world.branches.get(`foreman/${id}`)!;
      if (event.startsWith("exit:")) {
        if (role === "author") {
          world.branches.set(branch.branch, {
            ...branch,
            tip: `c${Number(branch.tip.slice(1)) + 1}`,
          });
        }
        yield* Dispatcher.use((d) => d.exit(id, event.slice("exit:".length), Option.none()));
      }
      if (event === "wall") world.screens.set(id, "Free usage limit reached. Connect a provider");
      world.workers.set(id, {
        ...world.workers.get(id)!,
        roles: new Map([[role, { state: "settled", since: undefined }]]),
        state: "settled",
      });
    });

  /** Runs the events through the dispatcher and through the trace, and compares where each puts the task. */
  const agree = (ladder: Ladder, pipeline: Pipeline, events: ReadonlyArray<TraceEvent>) =>
    Effect.gen(function* () {
      if (pipeline !== EXAMPLE_PIPELINES.worktree) {
        writeFileSync(drawn, JSON.stringify({ pipelines: { test: pipeline } }));
      }
      const world = yield* played(ladder, pipeline, events);
      const trace = traceOf(
        // Size 1: these traces test failures and climbs, not the start rung.
        { labels: [], size: 1, priority: 1, parent: undefined },
        events,
        {
          ladder,
          reviewers: reviewersOf(ladder),
          attemptsPerLevel: 2,
          pipeline,
        },
      );
      expect(trace.refused).toBeUndefined();
      expect(trace.steps.map((step) => step.placement)).toEqual(world.placements);
      expect(trace.steps.at(-1)?.parked).toBe(world.parked);
      return trace;
    });

  /** The example pipeline with `change` made to its author block. */
  const withAuthor = (change: (author: AgentNode) => ReadonlyArray<PipelineNode>): Pipeline => ({
    nodes: EXAMPLE_PIPELINES.worktree.nodes.flatMap((node) =>
      node.kind === "agent" && node.id === "author" ? change(node) : [node],
    ),
  });

  it.live("an approved review lands", () =>
    Effect.gen(function* () {
      const trace = yield* agree(THREE, EXAMPLE_PIPELINES.worktree, [
        "exit:done",
        "exit:approved",
        "landed",
      ]);
      expect(trace.steps.at(-1)?.placement).toEqual({ _tag: "Outside" });
    }),
  );

  it.live("a returned review fails its author, and the next author climbs", () =>
    Effect.gen(function* () {
      const trace = yield* agree(THREE, EXAMPLE_PIPELINES.worktree, [
        "exit:done",
        "exit:returned",
        "exit:done",
        "exit:approved",
      ]);
      expect(
        trace.steps.map((step) => step.rung?._tag === "Dispatch" && step.rung.seat.name),
      ).toEqual(["low", "mid", "mid", "high", false]);
      expect(trace.steps.at(-1)?.tip).toBe("c2");
    }),
  );

  it.live("stops spend a rung's attempts, then climb", () =>
    Effect.gen(function* () {
      const trace = yield* agree(THREE, EXAMPLE_PIPELINES.worktree, ["stop", "stop", "stop"]);
      expect(
        trace.steps.map((step) => step.rung?._tag === "Dispatch" && step.rung.seat.name),
      ).toEqual(["low", "low", "mid", "mid"]);
      // The test harness prints no wall text foreman knows, so a wall reads as a stop.
      expect(trace.steps[0]?.offers).not.toContain("wall");
    }),
  );

  it.live("a wall moves the author to another account", () =>
    Effect.gen(function* () {
      const trace = yield* agree(WALLED, EXAMPLE_PIPELINES.worktree, ["wall"]);
      expect(trace.steps[0]?.offers).toContain("wall");
      expect(trace.steps.at(-1)?.rung).toMatchObject({ _tag: "Dispatch", seat: { name: "dear" } });
    }),
  );

  it.live("a failed check returns the task, and a pass sends it on to review", () =>
    Effect.gen(function* () {
      const trace = yield* agree(
        THREE,
        withAuthor((author) => [
          { ...author, exits: author.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
          { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
          {
            kind: "command",
            id: "lint",
            of: "check",
            set: { command: "bun run lint" },
            exits: [
              { id: "passed", name: "passed", to: "review-gate" },
              { id: "failed", name: "failed", to: "queue", fails: "author" },
            ],
          },
        ]),
        ["exit:done", "failed", "exit:done", "passed", "exit:approved", "landed"],
      );
      expect(trace.steps.map((step) => step.offers[0])).toEqual([
        "exit:done",
        "passed",
        "exit:done",
        "passed",
        "exit:approved",
        "landed",
        undefined,
      ]);
    }),
  );

  it.live("a block that parks a stop parks the task, and offers nothing", () =>
    Effect.gen(function* () {
      const trace = yield* agree(
        THREE,
        withAuthor((author) => [{ ...author, stopped: "park" }]),
        ["stop"],
      );
      expect(trace.steps.at(-1)?.parked).toContain("stopped without naming an exit");
      expect(trace.steps.at(-1)?.offers).toEqual([]);
    }),
  );
});

describe("a pull-request landing", () => {
  const drawn = join(policies, "pipelines.json");
  // The worktree example, landing by pull request, with a publish
  // gate between the review and the land gate.
  const PULL_REQUEST: Pipeline = {
    nodes: [
      ...EXAMPLE_PIPELINES.worktree.nodes.map((node): PipelineNode =>
        node.kind === "land"
          ? { ...node, how: "pull-request" }
          : node.kind === "agent" && node.role === "review"
            ? {
                ...node,
                exits: node.exits.map((exit) =>
                  exit.to === "land-gate" ? { ...exit, to: "publish-gate" } : exit,
                ),
              }
            : node,
      ),
      { kind: "gate", id: "publish-gate", step: "publish", next: "land-gate" },
    ],
  };
  beforeEach(() => writeFileSync(drawn, JSON.stringify({ pipelines: { test: PULL_REQUEST } })));

  const steps = (extra: object = {}) => usePolicy({ ...ALLOWED, slots: 1, ...extra });

  interface Pull {
    readonly number: number;
    readonly url: string;
    readonly state: "OPEN" | "CLOSED" | "MERGED";
    readonly headRefOid: string;
    readonly baseRefName: string;
    readonly mergeStateStatus: string;
    readonly reviews: ReadonlyArray<{ readonly commit: { readonly oid: string } }>;
  }
  const pull = (overrides: Partial<Pull> = {}): Pull => ({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    headRefOid: "c1",
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    reviews: [],
    ...overrides,
  });

  /**
   * A task approved on c1, whose branch the world holds at c1, over a GitHub
   * that holds `pulls` for its branch and answers `checks` for any PR. A
   * `pr create` fails while `createFails` is set.
   */
  const approvedOn = (
    pulls: Array<Pull>,
    checks: ReadonlyArray<{ name: string; bucket: string }> = [{ name: "ci", bucket: "pass" }],
  ) => {
    const task = item("ts-pr", "in_progress", [], "test", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
    ]);
    const world = new World(task);
    world.branches.set("foreman/ts-pr", {
      branch: "foreman/ts-pr",
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    const github = { pulls, createFails: false };
    world.answerGh = (args) => {
      const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
      const [noun, verb] = args;
      if (noun === "repo") return ok("o/r\n");
      if (noun !== "pr") return { exitCode: 1, stdout: "", stderr: `unexpected gh ${noun}` };
      switch (verb) {
        case "list":
          return ok(JSON.stringify(github.pulls));
        case "checks":
          return checks.length === 0
            ? {
                exitCode: 1,
                stdout: "",
                stderr: "no required checks reported on the 'foreman/ts-pr' branch",
              }
            : ok(JSON.stringify(checks));
        case "create":
          if (github.createFails) return { exitCode: 1, stdout: "", stderr: "HTTP 502" };
          github.pulls.push(pull());
          return ok("https://github.com/o/r/pull/7\n");
        default:
          return ok("");
      }
    };
    return { task, world, github };
  };
  const verbs = (world: World) =>
    world.ghCalls.filter(([noun]) => noun === "pr").map(([, verb]) => verb);
  /** The returned-landing decisions a fresh reading lists, with their reasons. */
  const returnedOf = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.read.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    ).pipe(
      Effect.provide(layerFor(world)),
      Effect.map((state) =>
        state.decisions.flatMap(({ task, cause }) =>
          cause?._tag === "LandingReturned" ? [[task.id, cause.detail]] : [],
        ),
      ),
    );

  it.live("publish pushes the approved commit and opens a pull request", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([]);

      yield* tick(world);

      expect(world.pushed).toEqual([["foreman/ts-pr", "c1"]]);
      const create = world.ghCalls.find(([noun, verb]) => noun === "pr" && verb === "create")!;
      expect(create).toEqual(expect.arrayContaining(["--head", "foreman/ts-pr", "--base", "main"]));
      expect(world.merged).toEqual([]);
      expect(world.tasks.get("ts-pr")?.status).toBe("in_progress");
    }),
  );

  it.live("a publish stopped after its push pushes again and opens one pull request", () =>
    Effect.gen(function* () {
      steps();
      const { world, github } = approvedOn([]);
      github.createFails = true;

      const { failed, published } = yield* Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.tick;
        expect(world.pushed).toEqual([["foreman/ts-pr", "c1"]]);
        expect(github.pulls).toEqual([]);
        github.createFails = false;
        yield* dispatcher.tick;
        const failed = yield* SubscriptionRef.get(dispatcher.state);
        yield* dispatcher.tick;
        return { failed, published: yield* SubscriptionRef.get(dispatcher.state) };
      }).pipe(Effect.provide(layerFor(world)));
      expect(failed.landingHolds.get("ts-pr")).toContain("502");
      expect(published.landingHolds.has("ts-pr")).toBe(false);

      expect(world.pushed).toEqual([
        ["foreman/ts-pr", "c1"],
        ["foreman/ts-pr", "c1"],
      ]);
      expect(github.pulls).toHaveLength(1);
      expect(verbs(world).filter((verb) => verb === "create")).toHaveLength(2);
    }),
  );

  it.live("an open pull request behind the approved commit takes the push and no new PR", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ headRefOid: "c0" })]);
      world.ancestors.add("c0..c1");

      yield* tick(world);

      expect(world.pushed).toEqual([["foreman/ts-pr", "c1"]]);
      expect(verbs(world)).not.toContain("create");
    }),
  );

  it.live("land on posts a comment review and merges at the approved commit", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull()]);

      yield* tick(world);

      const review = world.ghCalls.find(([, verb]) => verb === "review")!;
      expect(review).toContain("--comment");
      const merge = world.ghCalls.find(([, verb]) => verb === "merge")!;
      expect(merge).toEqual(expect.arrayContaining(["--merge", "--match-head-commit", "c1"]));
      // GitHub merges; the task completes on the reading that says so.
      expect(world.tasks.get("ts-pr")?.status).toBe("in_progress");
    }),
  );

  it.live("a review already posted on the approved commit is not posted again", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ reviews: [{ commit: { oid: "c1" } }] })]);

      yield* tick(world);

      expect(verbs(world)).not.toContain("review");
      expect(verbs(world)).toContain("merge");
    }),
  );

  it.live("the approve kind posts an approval with the token its variable names", () =>
    Effect.gen(function* () {
      process.env["FOREMAN_TEST_REVIEW_TOKEN"] = "secret";
      steps({
        projects: {
          test: { pullRequest: { review: "approve", reviewTokenEnv: "FOREMAN_TEST_REVIEW_TOKEN" } },
        },
      });
      const { world } = approvedOn([pull()]);

      yield* tick(world);
      delete process.env["FOREMAN_TEST_REVIEW_TOKEN"];

      const at = world.ghCalls.findIndex(([, verb]) => verb === "review");
      expect(world.ghCalls[at]).toContain("--approve");
      expect(world.ghOptions[at]?.env).toEqual({ GH_TOKEN: "secret" });
    }),
  );

  it.live("the approve kind with its variable unset reads as unreachable and takes no step", () =>
    Effect.gen(function* () {
      steps({
        projects: {
          test: { pullRequest: { review: "approve", reviewTokenEnv: "FOREMAN_TEST_UNSET" } },
        },
      });
      const { world } = approvedOn([pull()]);

      yield* tick(world);

      expect(verbs(world)).toEqual([]);
    }),
  );

  it.live("required checks still pending hold the merge", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull()], [{ name: "ci", bucket: "pending" }]);

      yield* tick(world);

      expect(verbs(world)).not.toContain("merge");
    }),
  );

  /** The floor after one tick over a pull request that already carries the review of c1. */
  const floorAfterTick = (world: World) =>
    Dispatcher.use((dispatcher) =>
      dispatcher.tick.pipe(Effect.andThen(SubscriptionRef.get(dispatcher.state))),
    ).pipe(Effect.provide(layerFor(world)), Effect.map(floorOf));
  const reviewed = { reviews: [{ commit: { oid: "c1" } }] };

  it.live("a reviewed pull request whose checks are pending holds the landing, on the floor", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull(reviewed)], [{ name: "ci", bucket: "pending" }]);

      const { stalls } = yield* floorAfterTick(world);

      expect(verbs(world)).not.toContain("merge");
      expect(stalls?.landing).toEqual({
        _tag: "no-input",
        waiting: 1,
        why: "pull request #7 waits for its required checks",
      });
      expect(stalls?.review).toEqual({ _tag: "output-full", waitsOn: "landing" });
    }),
  );

  it.live("a reviewed pull request GitHub does not merge yet holds the landing, on the floor", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ ...reviewed, mergeStateStatus: "BLOCKED" })]);

      const { stalls } = yield* floorAfterTick(world);

      expect(verbs(world)).not.toContain("merge");
      expect(stalls?.landing).toEqual({
        _tag: "no-input",
        waiting: 1,
        why: "GitHub does not merge pull request #7 yet (BLOCKED)",
      });
      expect(stalls?.review).toEqual({ _tag: "output-full", waitsOn: "landing" });
    }),
  );

  it.live("a pull request the landing still posts its review on works", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull()], [{ name: "ci", bucket: "pending" }]);

      const { stalls } = yield* floorAfterTick(world);

      expect(verbs(world)).toContain("review");
      expect(stalls?.landing).toEqual({ _tag: "working" });
    }),
  );

  it.live("a repo with no required checks merges on review alone, and says so", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull()], []);

      yield* tick(world);

      expect(verbs(world)).toContain("merge");
      expect(world.logs.some(([, line]) => line.includes("merges on review alone"))).toBe(true);
    }),
  );

  it.live("a head that moved is fetched into the branch, which voids the approval", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ headRefOid: "c9" })]);
      world.remoteHeads.set("foreman/ts-pr", "c9");
      world.ancestors.add("c1..c9");

      yield* tick(world);

      expect(world.branches.get("foreman/ts-pr")?.tip).toBe("c9");
      expect(verbs(world)).not.toContain("merge");
      expect(world.pushed).toEqual([]);
    }),
  );

  it.live("a head rewritten past the branch parks the task", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ headRefOid: "c9" })]);
      world.remoteHeads.set("foreman/ts-pr", "c9");

      yield* tick(world);

      expect(world.tasks.get("ts-pr")?.parked).toContain("was rewritten");
    }),
  );

  it.live("a conflict returns the task to the queue at the same rung", () =>
    Effect.gen(function* () {
      steps({ fallback: 0 });
      const { world } = approvedOn([pull({ mergeStateStatus: "DIRTY" })]);

      yield* tick(world);

      expect(world.tasks.get("ts-pr")?.status).toBe("open");
      expect(world.tasks.get("ts-pr")?.charges).toEqual([]);
      expect(verbs(world)).not.toContain("merge");
      expect(yield* returnedOf(world)).toEqual([
        ["ts-pr", "pull request #7 no longer merges into its base"],
      ]);
    }),
  );

  it.live("a failed required check returns the task a rung up, with the checks in its log", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull()], [{ name: "ci", bucket: "fail" }]);

      yield* tick(world);

      const task = world.tasks.get("ts-pr")!;
      expect(task.status).toBe("open");
      expect(failuresOf(task)).toEqual(["cheap"]);
      expect(world.logs.some(([, line]) => line.includes("fail\tci"))).toBe(true);
      expect(verbs(world)).not.toContain("merge");
    }),
  );

  it.live("a pull request closed without a merge parks the task by default", () =>
    Effect.gen(function* () {
      steps();
      const { world } = approvedOn([pull({ state: "CLOSED" })]);

      yield* tick(world);

      expect(world.tasks.get("ts-pr")?.parked).toContain("closed without a merge");
    }),
  );

  it.live("closed: requeue returns the task to the queue with no charge", () =>
    Effect.gen(function* () {
      steps({ fallback: 0, projects: { test: { pullRequest: { closed: "requeue" } } } });
      const { world } = approvedOn([pull({ state: "CLOSED" })]);

      yield* tick(world);

      const task = world.tasks.get("ts-pr")!;
      expect(task.status).toBe("open");
      expect(task.parked).toBeUndefined();
      expect(task.charges).toEqual([]);
      expect(yield* returnedOf(world)).toEqual([
        ["ts-pr", "pull request #7 was closed without a merge"],
      ]);
    }),
  );

  it.live("closed: cancel cancels the task", () =>
    Effect.gen(function* () {
      steps({ projects: { test: { pullRequest: { closed: "cancel" } } } });
      const { world } = approvedOn([pull({ state: "CLOSED" })]);

      yield* tick(world);

      expect(world.tasks.get("ts-pr")?.status).toBe("canceled");
    }),
  );

  it.live(
    "a pull request closed at another commit is passed over, and publish opens a new one",
    () =>
      Effect.gen(function* () {
        steps();
        const { world, github } = approvedOn([pull({ state: "CLOSED", headRefOid: "c0" })]);

        yield* tick(world);

        expect(world.pushed).toEqual([["foreman/ts-pr", "c1"]]);
        expect(github.pulls).toHaveLength(2);
      }),
  );

  it.live("a pull-request landing pushes nothing to the forge", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 1, projects: { test: { forge: "forge" } } });
      const { world } = approvedOn([pull()]);
      world.remotes.set("forge", ["ssh://forge.example.net/r.git"]);

      yield* tick(world);

      // GitHub merged the pull request, so the landing reached its merge call.
      expect(world.ghCalls.some(([, verb]) => verb === "merge")).toBe(true);
      expect(world.forgePushes).toEqual([]);
    }),
  );

  it.live(
    "a merged pull request completes the task, removes its branch and closes its worker",
    () =>
      Effect.gen(function* () {
        steps();
        const { world } = approvedOn([pull({ state: "MERGED" })]);
        world.workers.set("ts-pr", worker("ts-pr", "review", "settled"));

        yield* tick(world);

        expect(world.tasks.get("ts-pr")?.status).toBe("done");
        expect(world.removed).toContain("foreman/ts-pr");
        expect(world.closed).toContain("ts-pr");
      }),
  );

  it.live("a paused project reads its pull request and writes nothing", () =>
    Effect.gen(function* () {
      steps({ projects: { test: { paused: true } } });
      const { world } = approvedOn([pull({ state: "MERGED" })]);

      yield* tick(world);

      expect(world.tasks.get("ts-pr")?.status).toBe("in_progress");
      expect(world.writes).toEqual([]);
    }),
  );
});

describe("ladder levels", () => {
  /** Three peers between a bottom and a top level, all on one bare harness. */
  const LEVELS: Ladder = [
    testRung("low"),
    testRung("one", { level: 1 }),
    testRung("two", { level: 1 }),
    testRung("three", { level: 1 }),
    testRung("high", { level: 2 }),
  ];
  const layerFor = (world: World) =>
    Layer.provideMerge(
      Dispatcher.Default,
      Layer.mergeAll(
        noJudge,
        seatsLayer(LEVELS),
        Layer.succeed(Fleet, world.fleet),
        Layer.succeed(Records, world.records),
        Layer.succeed(Tracker, world.tracker),
        Layer.succeed(Repository, world.repository),
        world.github,
        Quota.Default,
        fakeMachine,
        prompts,
        BunServices.layer,
      ),
    );
  const tick = (world: World) =>
    Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layerFor(world)));
  /** A queued task the bottom level has failed. */
  const pastLow = (id: string) => ({ ...item(id, "open", []), charges: [charged("low")] });
  const authors = (world: World) =>
    [...world.tasks.values()].map((task) => authoredBy(task)).filter((rung) => rung !== undefined);

  it.live("one tick spreads its free slots over the peers of a level", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 3 });
      const world = new World(pastLow("ts-a"), pastLow("ts-b"), pastLow("ts-c"));
      yield* tick(world);

      expect(authors(world).toSorted()).toEqual(["one", "three", "two"]);
    }),
  );

  it.live("the next tick takes the peer that started longest ago", () =>
    Effect.gen(function* () {
      const world = new World(pastLow("ts-first"));
      yield* tick(world);
      expect(authors(world)).toEqual(["one"]);

      world.tasks.set("ts-second", pastLow("ts-second"));
      usePolicy({ ...ALLOWED, slots: 2 });
      yield* tick(world);
      expect(authors(world)).toEqual(["one", "two"]);
    }),
  );

  it.live("one failure on a peer sends the task past the whole level", () =>
    Effect.gen(function* () {
      const world = new World({ ...item("ts-up", "open", []), charges: [charged("two")] });
      yield* tick(world);

      expect(authors(world)).toEqual(["high"]);
    }),
  );

  it.live("descend takes back every charge at the highest failed level", () =>
    Effect.gen(function* () {
      const task = {
        ...item("ts-down", "open", []),
        charges: [charged("low"), charged("one"), charged("three")],
      };
      const world = new World(task);
      yield* Dispatcher.use((dispatcher) => dispatcher.descend(task)).pipe(
        Effect.provide(layerFor(world)),
      );

      expect([...world.tasks.values()].map(failuresOf)).toEqual([["low"]]);
    }),
  );

  it.live("descend on a parked task whose charges exhaust the ladder leaves it dispatchable", () =>
    Effect.gen(function* () {
      const task = {
        ...item("ts-yours", "open", []),
        parked: "reviewer stopped without a verdict",
        charges: [charged("low"), charged("one"), charged("high")],
      };
      const world = new World(task);
      yield* Dispatcher.use((dispatcher) => dispatcher.descend(task)).pipe(
        Effect.provide(layerFor(world)),
      );

      const left = world.tasks.get("ts-yours")!;
      expect(left.parked).toBeUndefined();
      expect(authorFor(LEVELS, failuresOf(left), countOf(left, SIZE))._tag).toBe("Dispatch");
    }),
  );
});

/** A closed author run that counts as landed for a schedule. */
const landedRun = (
  id: number,
  task: string,
  closedAt: Date,
  project = "test",
  outcome: "committed" | "answered" = "committed",
): RunRecord => ({
  id,
  wall: Option.none(),
  project,
  task,
  work: "build",
  rung: Option.some("cheap"),
  model: Option.none(),
  node: Option.some("author"),
  commit: Option.some("c1"),
  ending: Option.some("done"),
  outcome: Option.some(outcome),
  rounds: Option.none(),
  notes: Option.none(),
  startedAt: Option.some(closedAt),
  closedAt: Option.some(closedAt),
  costUsd: Option.none(),
  activeMinutes: Option.none(),
  tokens: Option.none(),
});

describe("Dispatcher verify request", () => {
  const asks = (world: World) =>
    [...world.tasks.values()].filter((task) => task.labels.includes(VERIFY_REQUEST_LABEL));

  it.live("a project with no scripts/verify is asked for one, in a task of its own", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, fallback: 0 });
      const world = new World();
      world.verify = undefined;
      yield* tick(world);
      expect(asks(world)).toHaveLength(1);
      expect(asks(world)[0]).toMatchObject({ status: "open", title: "Write scripts/verify" });
      expect(asks(world)[0]?.description).toContain("typecheck, lint and tests");
    }),
  );

  it.live("it asks once: a task with the label in any status holds the request", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, fallback: 0 });
      const world = new World(item("ts-asked", "canceled", [VERIFY_REQUEST_LABEL]));
      world.verify = undefined;
      yield* tick(world);
      yield* tick(world);
      expect(asks(world).map((task) => task.id)).toEqual(["ts-asked"]);
      expect(world.writes).not.toContain("tracker.add");
    }),
  );

  it.live("a project that keeps scripts/verify is not asked", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, fallback: 0 });
      const world = new World();
      yield* tick(world);
      expect(asks(world)).toEqual([]);
    }),
  );

  it.live("a project being removed is not asked", () =>
    Effect.gen(function* () {
      usePolicy({
        ...ALLOWED,
        fallback: 0,
        projects: { test: { checkout: "/build/test", removing: true } },
      });
      const world = new World();
      world.verify = undefined;
      yield* tick(world);
      expect(asks(world)).toEqual([]);
    }),
  );
});

describe("Dispatcher schedules", () => {
  const schedule = {
    name: "retro",
    every: { landed: 2 },
    title: "Retro: {{ project }} since {{ since }}",
    template: "retro",
    labels: ["research"],
  };

  const withSchedule = (extra: object = {}) =>
    usePolicy({
      ...ALLOWED,
      projects: { test: { schedules: [schedule], ...extra } },
    });

  const filed = (world: World) =>
    [...world.tasks.values()].filter((task) => task.labels.includes(scheduleLabel("retro")));

  it.live("files nothing below the landed count", () =>
    Effect.gen(function* () {
      withSchedule();
      const world = new World(item("ts-a", "done", []));
      world.closedRuns.push(landedRun(1, "ts-a", now));
      yield* tick(world);
      expect(filed(world)).toEqual([]);
      expect(world.writes).not.toContain("tracker.add");
    }),
  );

  it.live("files one task when the landed count is reached", () =>
    Effect.gen(function* () {
      // Author off so fill does not claim the filing in the same tick: the
      // assertion is about what the schedule filed, not what the author gate did.
      usePolicy({
        slots: 1,
        fallback: 0,
        projects: { test: { schedules: [schedule] } },
      });
      const world = new World(item("ts-a", "done", []), item("ts-b", "done", []));
      world.closedRuns.push(landedRun(1, "ts-a", now), landedRun(2, "ts-b", now));
      yield* tick(world);
      const made = filed(world);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({
        status: "open",
        labels: ["research", "schedule:retro"],
        title: `Retro: test since ${new Date(0).toISOString()}`,
        description: `template:retro:test:${new Date(0).toISOString()}`,
      });
    }),
  );

  it.live("files nothing while a schedule task is still open", () =>
    Effect.gen(function* () {
      withSchedule();
      const open = {
        ...item("ts-prev", "open", ["research", scheduleLabel("retro")]),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      const world = new World(open, item("ts-a", "done", []), item("ts-b", "done", []));
      world.closedRuns.push(landedRun(1, "ts-a", now), landedRun(2, "ts-b", now));
      yield* tick(world);
      expect(filed(world).map((task) => task.id)).toEqual(["ts-prev"]);
      expect(world.writes).not.toContain("tracker.add");
    }),
  );

  it.live("closed schedule filings stay in the window when the tracker list omits them", () =>
    Effect.gen(function* () {
      withSchedule();
      const previous = {
        ...item("ts-prev", "done", ["research", scheduleLabel("retro")]),
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      };
      const world = new World(previous, item("ts-a", "done", []));
      world.hiddenFromList.add("ts-prev");
      world.closedRuns.push(landedRun(1, "ts-a", new Date("2026-06-02T00:00:00.000Z")));

      yield* tick(world);

      expect(filed(world).map((task) => task.id)).toEqual(["ts-prev"]);
      expect(world.writes).not.toContain("tracker.add");
    }),
  );

  it.live("the next window starts at the newest scheduled task's creation", () =>
    Effect.gen(function* () {
      withSchedule();
      const previous = {
        ...item("ts-prev", "done", ["research", scheduleLabel("retro")]),
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      };
      const world = new World(previous, item("ts-old", "done", []), item("ts-new", "done", []));
      // An old landing before the previous filing must not count.
      world.closedRuns.push(
        landedRun(1, "ts-old", new Date("2026-05-01T00:00:00.000Z")),
        landedRun(2, "ts-new", new Date("2026-07-01T00:00:00.000Z")),
      );
      yield* tick(world);
      expect(filed(world).map((task) => task.id)).toEqual(["ts-prev"]);
      expect(world.writes).not.toContain("tracker.add");

      world.closedRuns.push(landedRun(3, "ts-newer", new Date("2026-08-01T00:00:00.000Z")));
      world.tasks.set("ts-newer", item("ts-newer", "done", []));
      yield* tick(world);
      expect(filed(world)).toHaveLength(2);
      expect(
        filed(world)
          .map((task) => task.id)
          .toSorted(),
      ).toEqual(["ts-filed-1", "ts-prev"]);
    }),
  );

  it.live("the schedule's own tasks are not counted as landed work", () =>
    Effect.gen(function* () {
      withSchedule();
      const own = {
        ...item("ts-own", "done", [scheduleLabel("retro")]),
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      const world = new World(own, item("ts-a", "done", []));
      world.closedRuns.push(
        landedRun(1, "ts-own", new Date("2026-02-01T00:00:00.000Z")),
        landedRun(2, "ts-a", new Date("2026-03-01T00:00:00.000Z")),
      );
      yield* tick(world);
      // Only one non-schedule landing after the own filing's creation — below N=2.
      expect(world.writes).not.toContain("tracker.add");
    }),
  );

  it.live("a paused tick files nothing", () =>
    Effect.gen(function* () {
      usePolicy({
        ...ALLOWED,
        mode: "paused",
        projects: { test: { schedules: [schedule] } },
      });
      const world = new World(item("ts-a", "done", []), item("ts-b", "done", []));
      world.closedRuns.push(landedRun(1, "ts-a", now), landedRun(2, "ts-b", now));
      yield* tick(world);
      expect(filed(world)).toEqual([]);
      expect(world.writes).toEqual([]);
    }),
  );
});

/** A clock schedule's ledger rows, oldest first. */
const clockFirings = (schedule: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      slot_at: string;
      ended_at: string | null;
      pid: number;
      exit_code: number | null;
      signature: string | null;
      task: string | null;
    }>`SELECT slot_at, ended_at, pid, exit_code, signature, task FROM schedule_firings
       WHERE schedule = ${schedule} ORDER BY id`;
  }).pipe(Effect.provide(store));

/** The heavy runs a schedule's command made, oldest first. */
const clockHeavyRuns = (schedule: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ exit_code: number }>`SELECT exit_code FROM heavy_runs
       WHERE label = ${`schedule ${schedule}`} ORDER BY id`;
  }).pipe(Effect.provide(store));

/** Seeds one firing row directly, as a process that claimed a slot would. */
const seedFiring = (schedule: string, slot: string, pid: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO schedule_firings (project, schedule, slot_at, started_at, pid)
      VALUES ('test', ${schedule}, ${slot}, ${slot}, ${pid})`;
  }).pipe(Effect.provide(store));

/** Refuses every outcome write on the firing ledger, as a store that will not take it. */
const refuseFiringWrites = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER refuse_firing_writes BEFORE UPDATE ON schedule_firings
    BEGIN SELECT RAISE(ABORT, 'the store refused the write'); END`;
  }).pipe(Effect.provide(store));
const allowFiringWrites = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER refuse_firing_writes`;
  }).pipe(Effect.provide(store));

/** Refuses only the write that records a report's task, as a store that will not take it. */
const refuseTaskRecording = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER refuse_task_recording
    BEFORE UPDATE ON schedule_firings WHEN new.task IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'the store refused the write'); END`;
  }).pipe(Effect.provide(store));
const allowTaskRecording = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER refuse_task_recording`;
  }).pipe(Effect.provide(store));

describe("Dispatcher clock schedules", () => {
  // The command runs in the project's checkout, so the checkout must be a
  // real directory even though the repository under test is a fake.
  const checkout = mkdtempSync(join(tmpdir(), "foreman-clock-"));
  const heavyRuntime = mkdtempSync(join(tmpdir(), "foreman-clock-heavy-"));
  const operatorRuntime = process.env["XDG_RUNTIME_DIR"];
  // A suite run through foreman heavy inherits FOREMAN_HEAVY_HELD, which
  // would run the schedule's command outside the queue it is proving: the
  // dispatcher this test stands in for holds no slot.
  const operatorHeld = ["FOREMAN_HEAVY_HELD", "HEAVY_RUN_LOCK_HELD"].map(
    (key) => [key, process.env[key]] as const,
  );

  beforeAll(() => {
    process.env["XDG_RUNTIME_DIR"] = heavyRuntime;
    for (const [key] of operatorHeld) delete process.env[key];
  });
  afterAll(() => {
    if (operatorRuntime === undefined) delete process.env["XDG_RUNTIME_DIR"];
    else process.env["XDG_RUNTIME_DIR"] = operatorRuntime;
    for (const [key, value] of operatorHeld) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(checkout, { recursive: true, force: true });
    rmSync(heavyRuntime, { recursive: true, force: true });
  });

  const withClockSchedules = (schedules: ReadonlyArray<object>) =>
    usePolicy({
      slots: 1,
      // No queued work and no fallback, so nothing claims the failure task in
      // the same tick: the assertion is about what the schedule filed.
      fallback: 0,
      projects: { test: { checkout, schedules } },
    });

  // The schedule starts when the test clock does, at the epoch, so the
  // first tick's slot is its own.
  const withClockSchedule = (command: string, cron: string, name: string) =>
    withClockSchedules([{ name, every: { cron, from: new Date(0).toISOString() }, command }]);

  /**
   * Adds a clock schedule through `foreman schedule add`, on a test clock at
   * `at`, so the start the tick reads is the one the command wrote.
   */
  const addClockSchedule = (name: string, cron: string, at: Duration.Duration) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(at);
      yield* Command.runWith(scheduleCommand, { version: "test" })([
        "add",
        "test",
        name,
        "--cron",
        cron,
        "--command",
        "echo clock ran",
      ]);
    }).pipe(
      Effect.provideService(Console.Console, { ...console, log: () => {} }),
      Effect.provide(Layer.mergeAll(BunServices.layer, callerFleet("operator"), TestClock.layer())),
    );

  /**
   * Ticks under one test clock, so `advance` moves the clock between the
   * ticks and a cron slot is a fact of the clock, not of wall time. The
   * heavy run itself is a real `sh`.
   */
  const clockTick = (world: World, advance?: Duration.Duration) =>
    Effect.gen(function* () {
      if (advance !== undefined) yield* TestClock.adjust(advance);
      yield* Dispatcher.use((dispatcher) => dispatcher.tick);
    }).pipe(Effect.provide(Layer.merge(layerFor(world), TestClock.layer())));

  const failureTasks = (world: World, name: string) =>
    [...world.tasks.values()].filter((task) => task.labels.includes(scheduleLabel(name)));

  /**
   * The slot a tick at `advance` on the test clock will find due. The clock
   * starts at the epoch and every tick builds a fresh one, so this is the
   * tick's own arithmetic — the same search the dispatcher runs — never a
   * timestamp written by hand.
   */
  const pendingSlot = (advance: Duration.Duration) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(advance);
      const now = yield* DateTime.now;
      return slotAtOrBefore("* * * * *", new Date(DateTime.toEpochMillis(now)))!.toISOString();
    }).pipe(Effect.provide(TestClock.layer()));

  it.live(
    "a due slot runs the command once through the heavy queue, and a pass files nothing",
    () =>
      Effect.gen(function* () {
        withClockSchedule("echo clock ran", "* * * * *", "clock-pass");
        const world = new World();
        yield* clockTick(world);
        // The same slot, again: the recorded row covers it.
        yield* clockTick(world);
        expect(yield* clockHeavyRuns("clock-pass")).toEqual([{ exit_code: 0 }]);
        const firings = yield* clockFirings("clock-pass");
        expect(firings).toHaveLength(1);
        expect(firings[0]).toMatchObject({ exit_code: 0, ended_at: expect.any(String) });
        expect(failureTasks(world, "clock-pass")).toEqual([]);
        expect(world.writes).not.toContain("tracker.add");
      }),
  );

  it.live("a failure files one task with the signature on it", () =>
    Effect.gen(function* () {
      withClockSchedule("echo the probe says boom >&2; exit 3", "* * * * *", "clock-fail");
      const world = new World();
      yield* clockTick(world);
      const tasks = failureTasks(world, "clock-fail");
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        status: "open",
        title: "schedule clock-fail failed (exit 3)",
      });
      expect(tasks[0]?.labels).toContain("schedule:clock-fail");
      expect(tasks[0]?.labels.some((label) => label.startsWith("failure:3:"))).toBe(true);
      expect(tasks[0]?.description).toContain("the probe says boom");
      const firings = yield* clockFirings("clock-fail");
      expect(firings).toHaveLength(1);
      expect(firings[0]).toMatchObject({
        exit_code: 3,
        signature: expect.stringMatching(/^[0-9a-f]{12}$/),
        task: tasks[0]?.id,
      });
    }),
  );

  it.live("a second failure with the same signature logs on that task", () =>
    Effect.gen(function* () {
      withClockSchedule("echo the probe says boom >&2; exit 3", "* * * * *", "clock-again");
      const world = new World();
      yield* clockTick(world);
      const first = failureTasks(world, "clock-again")[0];
      // The next slot: the same command fails the same way.
      yield* clockTick(world, Duration.minutes(2));
      const tasks = failureTasks(world, "clock-again");
      if (first === undefined) throw new Error("the failure task did not file");
      expect(tasks.map((task) => task.id)).toEqual([first.id]);
      const logged = world.logs.some(
        ([task, message]) => task === first.id && message.includes("failed the same way again"),
      );
      expect(logged).toBe(true);
    }),
  );

  it.live("a missed firing runs once on the next tick, not once per missed slot", () =>
    Effect.gen(function* () {
      withClockSchedule("echo clock ran", "* * * * *", "clock-miss");
      const world = new World();
      yield* clockTick(world);
      // A machine off for two days: the next tick owes one firing, the latest
      // slot's.
      yield* clockTick(world, Duration.days(2));
      expect(yield* clockFirings("clock-miss")).toHaveLength(2);
      // And the same slot is covered from then on.
      yield* clockTick(world);
      expect(yield* clockFirings("clock-miss")).toHaveLength(2);
    }),
  );

  it.live("the covered slot is not re-fired, in this process or a restarted one", () =>
    Effect.gen(function* () {
      withClockSchedule("echo clock ran", "* * * * *", "clock-covered");
      const world = new World();
      yield* clockTick(world);
      // A restart in process is the same ledger: the next tick re-reads it and
      // the covered slot does not fire again.
      yield* clockTick(world);
      expect(yield* clockFirings("clock-covered")).toHaveLength(1);
      expect(yield* clockHeavyRuns("clock-covered")).toEqual([{ exit_code: 0 }]);
    }),
  );

  it.live("a claim a dead process left on the pending slot runs once more, at that slot", () =>
    Effect.gen(function* () {
      withClockSchedule("echo clock ran", "* * * * *", "clock-dead-claim");
      const world = new World();
      // The slot the next tick — four minutes on the test clock — will find due.
      const pending = yield* pendingSlot(Duration.minutes(4));
      yield* seedFiring("clock-dead-claim", pending, 2147483646);
      yield* clockTick(world, Duration.minutes(4));
      const rows = yield* clockFirings("clock-dead-claim");
      expect(rows).toHaveLength(2);
      // The re-run records the pending slot itself, the one the dead claim held.
      expect(rows[1]).toMatchObject({
        slot_at: pending,
        exit_code: 0,
        ended_at: expect.any(String),
      });
      expect(yield* clockHeavyRuns("clock-dead-claim")).toEqual([{ exit_code: 0 }]);
    }),
  );

  it.live("a claim a reboot left, whose pid another process now owns, runs once more", () =>
    Effect.gen(function* () {
      withClockSchedule("echo clock ran", "* * * * *", "clock-reused-pid");
      const world = new World();
      // The claim outlived the boot and its pid number now belongs to some
      // other process — pid 1 is alive and is not the reader. Nothing holds:
      // the ledger's cover is the recorded outcome, never the pid.
      yield* seedFiring("clock-reused-pid", "1969-12-01T00:00:00.000Z", 1);
      yield* clockTick(world);
      const rows = yield* clockFirings("clock-reused-pid");
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        slot_at: yield* pendingSlot(Duration.zero),
        exit_code: 0,
        ended_at: expect.any(String),
      });
      expect(yield* clockHeavyRuns("clock-reused-pid")).toEqual([{ exit_code: 0 }]);
    }),
  );

  it.live("a refused outcome write stops nothing: later slots still fire", () =>
    Effect.gen(function* () {
      withClockSchedule("echo clock ran", "* * * * *", "clock-write-refused");
      const world = new World();
      yield* refuseFiringWrites();
      try {
        yield* clockTick(world);
      } finally {
        yield* allowFiringWrites();
      }
      // Two days later, with the write restored: the later slot fires. The
      // refused write left the first claim unconfirmed, and an unconfirmed
      // claim never holds the schedule back.
      yield* clockTick(world, Duration.days(2));
      // And the restored write covers again: the same slot does not re-fire.
      yield* clockTick(world);
      const firings = yield* clockFirings("clock-write-refused");
      expect(firings).toHaveLength(2);
      expect(firings[1]).toMatchObject({ exit_code: 0, ended_at: expect.any(String) });
      expect(yield* clockHeavyRuns("clock-write-refused")).toEqual([
        { exit_code: 0 },
        { exit_code: 0 },
      ]);
    }),
  );

  it.live("a new schedule waits for its next slot, then fires it once", () =>
    Effect.gen(function* () {
      withClockSchedules([]);
      // Added a minute past the epoch, so the latest 9 o'clock is before the
      // start in every zone, the one where the epoch is 09:00 included.
      yield* addClockSchedule("clock-first", "0 9 * * *", Duration.minutes(1));
      const world = new World();
      // The morning's 9 o'clock passed before the schedule was added: not its.
      yield* clockTick(world, Duration.minutes(1));
      expect(yield* clockFirings("clock-first")).toEqual([]);
      expect(yield* clockHeavyRuns("clock-first")).toEqual([]);
      // A day on, the next 9 o'clock has passed: it fires, once.
      yield* clockTick(world, Duration.days(1));
      yield* clockTick(world, Duration.days(1));
      const firings = yield* clockFirings("clock-first");
      expect(firings).toHaveLength(1);
      expect(firings[0]?.slot_at).toBe(
        slotAtOrBefore("0 9 * * *", new Date(Duration.toMillis(Duration.days(1))))!.toISOString(),
      );
      expect(Date.parse(firings[0]!.slot_at)).toBeGreaterThan(0);
    }),
  );

  it.live("a schedule added while the dispatcher is off fires its latest slot once", () =>
    Effect.gen(function* () {
      withClockSchedules([]);
      yield* addClockSchedule("clock-added-off", "0 9 * * *", Duration.zero);
      const world = new World();
      // No tick until three days on: three slots passed since the start, and
      // the missed-firing rule runs the latest of them once.
      yield* clockTick(world, Duration.days(3));
      const firings = yield* clockFirings("clock-added-off");
      expect(firings).toHaveLength(1);
      expect(firings[0]?.slot_at).toBe(
        slotAtOrBefore("0 9 * * *", new Date(Duration.toMillis(Duration.days(3))))!.toISOString(),
      );
    }),
  );

  it.live("adding a schedule again starts it again: the new cadence waits for its next slot", () =>
    Effect.gen(function* () {
      withClockSchedules([]);
      yield* addClockSchedule("clock-readded", "* * * * *", Duration.zero);
      const world = new World();
      yield* clockTick(world);
      expect(yield* clockFirings("clock-readded")).toHaveLength(1);
      // Replaced with an hourly cadence at 2h10m: its latest top of the hour
      // is after every old row, so the old rows cannot cover it, and before
      // the new start, so it is not the new schedule's to fire.
      const readded = Duration.sum(Duration.hours(2), Duration.minutes(10));
      yield* addClockSchedule("clock-readded", "0 * * * *", readded);
      yield* clockTick(world, readded);
      expect(yield* clockFirings("clock-readded")).toHaveLength(1);
      // The next top of the hour is the new cadence's first slot.
      yield* clockTick(world, Duration.sum(readded, Duration.hours(1)));
      expect(yield* clockFirings("clock-readded")).toHaveLength(2);
    }),
  );

  it.live("a tracker that refuses the filing loses no report", () =>
    Effect.gen(function* () {
      withClockSchedule("echo the probe says boom >&2; exit 3", "* * * * *", "clock-report-retry");
      const world = new World();
      world.addRefuses = 1;
      yield* clockTick(world);
      // The command failed and the filing was refused. The outcome is
      // recorded, so the report can be filed without running it again.
      expect(failureTasks(world, "clock-report-retry")).toEqual([]);
      yield* clockTick(world);
      const tasks = failureTasks(world, "clock-report-retry");
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.description).toContain("the probe says boom");
      expect(tasks[0]?.labels.some((label) => label.startsWith("failure:3:"))).toBe(true);
      expect(yield* clockHeavyRuns("clock-report-retry")).toEqual([{ exit_code: 3 }]);
      const firings = yield* clockFirings("clock-report-retry");
      expect(firings).toHaveLength(1);
      expect(firings[0]).toMatchObject({
        exit_code: 3,
        task: tasks[0]?.id,
        ended_at: expect.any(String),
      });
    }),
  );

  it.live("a report the store would not record logs on the task it belongs to", () =>
    Effect.gen(function* () {
      withClockSchedule(
        "echo the probe says boom >&2; exit 3",
        "* * * * *",
        "clock-report-unrecorded",
      );
      const world = new World();
      // The filing lands; the write that records it on the firing is refused.
      yield* refuseTaskRecording();
      let filed: ReadonlyArray<Item>;
      try {
        yield* clockTick(world);
        filed = failureTasks(world, "clock-report-unrecorded");
        expect(filed).toHaveLength(1);
        expect(yield* clockFirings("clock-report-unrecorded")).toMatchObject([
          { exit_code: 3, task: null },
        ]);
      } finally {
        yield* allowTaskRecording();
      }
      yield* clockTick(world);
      // The recovered report finds the task the same failure filed and logs
      // on it, as a repeat failure would.
      expect(failureTasks(world, "clock-report-unrecorded")).toHaveLength(1);
      expect(
        world.logs.some(
          ([task, message]) =>
            task === filed[0]?.id && message.includes("failed the same way again"),
        ),
      ).toBe(true);
      const rows = yield* clockFirings("clock-report-unrecorded");
      expect(rows[0]?.task).toBe(filed[0]?.id);
      expect(yield* clockHeavyRuns("clock-report-unrecorded")).toEqual([{ exit_code: 3 }]);
    }),
  );
});

describe("the registry decides the project set", () => {
  const readState = (world: World) =>
    Effect.gen(function* () {
      const dispatcher = yield* Dispatcher;
      yield* dispatcher.tick;
      return yield* SubscriptionRef.get(dispatcher.state);
    }).pipe(Effect.provide(layerFor(world)));

  // Authored tasks of a project: at the review handoff, under review, and
  // approved awaiting its landing. Each is in_progress in the store.
  const midPipeline = () => {
    const handoff = item("ts-pg-handoff", "in_progress", [], "pg", [authorDone("cheap")]);
    const review = item("ts-pg-review", "in_progress", [], "pg", [
      authorDone("cheap"),
      reviewRun("cheap", { open: true }),
    ]);
    const approved = item("ts-pg-approved", "in_progress", [], "pg", [
      authorDone("cheap"),
      reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
    ]);
    const world = new World(handoff, review, approved);
    world.branches.set(`foreman/${approved.id}`, {
      branch: `foreman/${approved.id}`,
      merged: false,
      empty: false,
      stale: undefined,
      tip: "c1",
    });
    return world;
  };

  const pipelinesFor = (...projects: Array<"pg" | "bare">) =>
    writeFileSync(
      join(policies, "pipelines.json"),
      JSON.stringify({
        pipelines: {
          test: EXAMPLE_PIPELINES.worktree,
          ...Object.fromEntries(projects.map((name) => [name, EXAMPLE_PIPELINES.checkout])),
        },
      }),
    );

  it.live("a project that is not registered takes no step, whatever its tasks say", () =>
    Effect.gen(function* () {
      const world = midPipeline();

      const state = yield* readState(world);

      expect(state.projects.map((project) => project.name)).toEqual(["test"]);
      expect(world.writes).toEqual([]);
      expect(world.closed).toEqual([]);
      expect(world.tasks.get("ts-pg-approved")?.status).toBe("in_progress");
    }),
  );

  it.live("registering the project resumes its pipeline: the approved task lands", () =>
    Effect.gen(function* () {
      const world = midPipeline();
      pipelinesFor("pg");
      usePolicy({ ...ALLOWED, projects: { pg: { checkout: "/build/pg" } } });

      yield* readState(world);

      expect(world.closed).toContain("ts-pg-approved");
      expect(world.tasks.get("ts-pg-approved")?.status).toBe("done");
    }),
  );

  it.live(
    "with no project registered, foreman's workers still running are untouched and no tick writes",
    () =>
      Effect.gen(function* () {
        const world = new World(item("ts-live", "in_progress", [], "test", [authorDone("cheap")]));
        world.workers.set("ts-live", {
          ...worker("ts-live", "author", "working"),
          repository: "/build/test",
        });
        usePolicy({ ...ALLOWED, projects: { test: { checkout: undefined } } });
        const before = JSON.stringify([...world.workers.keys()]);

        const state = yield* readState(world);

        expect(state.projects).toEqual([]);
        expect(state.held).toEqual([]);
        expect(state.orphans).toEqual([]);
        expect(state.working).toEqual([]);
        expect(world.writes).toEqual([]);
        expect(world.stopped).toEqual([]);
        expect(JSON.stringify([...world.workers.keys()])).toBe(before);
        expect(world.tasks.get("ts-live")?.status).toBe("in_progress");
      }),
  );

  it.live(
    "a registered project whose checkout is gone is held with its path, and takes no step",
    () =>
      Effect.gen(function* () {
        const world = new World(item("ts-open", "open", []));
        world.absent.add("/build/test");

        const state = yield* readState(world);

        expect(state.held.map((held) => [held.project, held.reason])).toEqual([
          ["test", "missing"],
        ]);
        expect(state.held[0]?.detail).toContain("/build/test");
        expect(world.spawned).toEqual([]);
      }),
  );

  it.live(
    "a project with no drawing takes no step: its claimed task keeps its claim and its open task waits",
    () =>
      Effect.gen(function* () {
        const world = new World(
          item("ts-bare-claimed", "in_progress", [], "bare", [authorDone("cheap")]),
          item("ts-bare-open", "open", [], "bare"),
        );
        usePolicy({ ...ALLOWED, projects: { bare: { checkout: "/build/bare" } } });

        yield* tick(world);

        expect(world.tasks.get("ts-bare-claimed")?.status).toBe("in_progress");
        expect(world.tasks.get("ts-bare-open")?.status).toBe("open");
        expect(world.spawned).toEqual([]);
        expect(world.stopped).toEqual([]);
        expect([...world.closed, ...world.removed, ...world.merged]).toEqual([]);
      }),
  );

  it.live("a registered project whose tracker does not answer is held", () =>
    Effect.gen(function* () {
      const world = new World(item("ts-probe", "in_progress", [], "test", [authorDone("cheap")]));
      world.unreachable.add("test");

      const state = yield* readState(world);

      expect(state.held.map((held) => [held.project, held.reason])).toEqual([
        ["test", "unreachable"],
      ]);
    }),
  );

  describe("foreman project remove", () => {
    const remove = (world: World, mode: "refuse" | "stop" | "drain") =>
      projectRemove({ name: "test", mode }).pipe(Effect.provide(layerFor(world)));
    const claimed = () => {
      const world = new World(
        item("ts-live", "in_progress", [], "test", [authorRun("cheap", { open: true })]),
      );
      world.workers.set("ts-live", worker("ts-live", "author", "working"));
      return world;
    };
    const registration = () =>
      JSON.parse(readFileSync(process.env["FOREMAN_POLICY"] ?? "", "utf8")).projects.test;

    it.live("refuses while work is under way and changes nothing", () =>
      Effect.gen(function* () {
        expect((yield* Effect.flip(remove(claimed(), "refuse"))).message).toMatch("--stop");
        expect(registration().checkout).toBe("/build/test");
      }),
    );

    it.live("--drain marks the project and ends nothing", () =>
      Effect.gen(function* () {
        const world = claimed();

        expect(yield* remove(world, "drain")).toMatchObject({ outcome: "Draining", stopped: [] });

        expect(registration()).toEqual({ checkout: "/build/test", removing: true });
        expect(world.stopped).toEqual([]);
      }),
    );

    it.live("--stop ends foreman's agents, then drops the registration", () =>
      Effect.gen(function* () {
        const world = claimed();

        expect(yield* remove(world, "stop")).toMatchObject({
          outcome: "Removed",
          stopped: ["ts-live"],
        });

        expect(world.stopped.map(([task]) => task)).toContain("ts-live");
        expect(
          JSON.parse(readFileSync(process.env["FOREMAN_POLICY"] ?? "", "utf8")).projects,
        ).toEqual({});
      }),
    );

    it.live("drops the registration at once when nothing is under way", () =>
      Effect.gen(function* () {
        expect(yield* remove(new World(), "refuse")).toMatchObject({ outcome: "Removed" });
      }),
    );

    it.live("refuses a project that is not registered", () =>
      Effect.gen(function* () {
        expect(
          (yield* Effect.flip(
            projectRemove({ name: "nowhere", mode: "stop" }).pipe(
              Effect.provide(layerFor(new World())),
            ),
          )).message,
        ).toMatch("not a registered project");
      }),
    );
  });

  it.live("a draining project with nothing left drops its registration", () =>
    Effect.gen(function* () {
      const world = new World();
      usePolicy({ ...ALLOWED, projects: { test: { checkout: "/build/test", removing: true } } });

      yield* tick(world);

      const policy = JSON.parse(readFileSync(process.env["FOREMAN_POLICY"] ?? "", "utf8"));
      // Nothing else was set, so the entry goes with the registration.
      expect(policy.projects?.test).toBeUndefined();
    }),
  );
});

/**
 * A dispatcher over one registry. The layer is built once by the caller, so
 * the registry it holds outlives each tick and a test can change it between
 * ticks.
 */
const ladderLayer = (world: World, ladder: Ladder) =>
  Layer.provideMerge(
    Dispatcher.Default,
    Layer.mergeAll(
      noJudge,
      seatsLayer(ladder),
      Layer.succeed(Fleet, world.fleet),
      Layer.succeed(Records, world.records),
      Layer.succeed(Tracker, world.tracker),
      Layer.succeed(Repository, world.repository),
      world.github,
      Quota.Default,
      fakeMachine,
      prompts,
      BunServices.layer,
    ),
  );

describe("the ladder a tick reads", () => {
  it.live("a rung disabled between two ticks is skipped by the next tick", () =>
    Effect.gen(function* () {
      usePolicy({ ...ALLOWED, slots: 3 });
      const world = new World(item("ts-first", "open", ["size:1"]));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            ladderLayer(world, [testRung("cheap"), testRung("dear", { level: 1 })]),
          );
          const tick = Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
            Effect.provideContext(context),
          );
          const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(context));

          yield* tick;
          expect(authoredBy(world.tasks.get("ts-first")!)).toBe("cheap");

          yield* sql`UPDATE ladder SET enabled = 0 WHERE rung = 'cheap'`;
          world.tasks.set("ts-second", item("ts-second", "open", ["size:1"]));
          yield* tick;
          expect(authoredBy(world.tasks.get("ts-second")!)).toBe("dear");
        }),
      );
    }),
  );

  it.live(
    "an all-disabled ladder dispatches nothing, holds each open project with the reason, and the next tick still runs",
    () =>
      Effect.gen(function* () {
        const world = new World(item("ts-held", "open", []));
        // Retiring a model is how a rung leaves the ladder: its rungs read as disabled.
        const seen = yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(
              ladderLayer(world, [testRung("cheap"), testRung("dear", { level: 1 })]),
            );
            const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(context));
            const tick = Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
              Effect.provideContext(context),
            );
            const state = Dispatcher.use((dispatcher) =>
              SubscriptionRef.get(dispatcher.state),
            ).pipe(Effect.provideContext(context));

            yield* sql`UPDATE models SET retired = 1`;
            yield* tick;
            yield* tick;
            const held = yield* state;
            const spawnedWhileHeld = world.spawned.length;

            yield* sql`UPDATE models SET retired = 0`;
            yield* tick;
            return { held, spawnedWhileHeld, after: yield* state };
          }),
        );

        expect(seen.spawnedWhileHeld).toBe(0);
        expect(seen.held.held.map((row) => row.reason)).toEqual(["ladder"]);
        expect(seen.held.held[0]?.detail).toContain("disabled");
        // Re-enabled: the next tick dispatches, and the hold is gone with the reason it named.
        expect(world.spawned).toEqual([["ts-held", "author"]]);
        expect(seen.after.held.map((row) => row.reason)).not.toContain("ladder");
      }),
  );

  it.live(
    "an unreadable registry holds each open project, naming the read, and the next tick still runs",
    () =>
      Effect.gen(function* () {
        const world = new World(item("ts-unreadable", "open", []));
        const state = yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(ladderLayer(world, [testRung("cheap")]));
            const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(context));
            // A store whose ladder table is gone: the registry's read fails with a SQL error.
            yield* sql`DROP TABLE ladder`;
            yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
              Effect.provideContext(context),
            );
            yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(
              Effect.provideContext(context),
            );
            return yield* Dispatcher.use((dispatcher) =>
              SubscriptionRef.get(dispatcher.state),
            ).pipe(Effect.provideContext(context));
          }),
        );

        expect(world.spawned).toEqual([]);
        expect(state.held.map((row) => row.reason)).toEqual(["ladder"]);
        expect(state.held[0]?.detail).toMatch(/^registry unreadable: /);
      }),
  );
});

describe("the work queue and fallback", () => {
  const policy = () => JSON.parse(readFileSync(process.env["FOREMAN_POLICY"] ?? "", "utf8"));

  it.live("queued work goes before fallback", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 1, queue: ["ts-queued"] });
      const world = new World(
        { ...item("ts-fallback", "open", []), priority: 1 },
        { ...item("ts-queued", "open", []), priority: 3 },
      );

      yield* tick(world);

      // Two slots are free, but fallback never starts while a queued task is ready.
      expect(world.spawned).toEqual([["ts-queued", "author"]]);
      expect(world.tasks.get("ts-fallback")?.status).toBe("open");
      expect(policy().queue).toEqual(["ts-queued"]);
    }),
  );

  it.live("a review of fallback work holds the fallback slot across ticks", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 1 });
      const reviewed = item("ts-review", "in_progress", [], "test", [authorDone("cheap")]);
      const fresh = item("ts-fresh", "open", []);
      const world = new World(reviewed, fresh);
      world.branches.set("foreman/ts-review", {
        branch: "foreman/ts-review",
        merged: false,
        empty: false,
        stale: undefined,
        tip: "c1",
      });

      yield* tick(world);
      // The review is the one fallback task in flight, so it takes the slot and
      // no fresh task starts beside it.
      expect(world.spawned).toEqual([["ts-review", "review"]]);

      yield* tick(world);
      expect(world.spawned).toHaveLength(1);
      expect(world.tasks.get("ts-fresh")?.status).toBe("open");
    }),
  );

  it.live("queued work starts in the operator's order across pipelines of different lengths", () =>
    Effect.gen(function* () {
      // An author followed by a lint gate, so this task starts three work blocks
      // from the end of its pipeline; the worktree example starts two.
      const linted = EXAMPLE_PIPELINES.worktree.nodes.flatMap(
        (node): ReadonlyArray<PipelineNode> =>
          node.kind === "agent" && node.id === "author"
            ? [
                { ...node, exits: node.exits.map((exit) => ({ ...exit, to: "lint-gate" })) },
                { kind: "gate", id: "lint-gate", step: "review", next: "lint" },
                {
                  kind: "command",
                  id: "lint",
                  of: "check",
                  set: { command: "bun run lint" },
                  exits: [
                    { id: "passed", name: "passed", to: "review-gate" },
                    { id: "failed", name: "failed", to: "queue", fails: "author" },
                  ],
                },
              ]
            : [node],
      );
      writeFileSync(
        join(policies, "pipelines.json"),
        JSON.stringify({
          pipelines: {
            alpha: { nodes: linted },
            beta: EXAMPLE_PIPELINES.worktree,
          },
        }),
      );
      usePolicy({
        slots: 1,
        fallback: 0,
        queue: ["ts-long", "ts-short"],
        projects: {
          alpha: { checkout: "/build/alpha" },
          beta: { checkout: "/build/beta" },
        },
      });
      const world = new World(
        item("ts-long", "open", [], "alpha"),
        item("ts-short", "open", [], "beta"),
      );

      yield* tick(world);

      expect(world.spawned).toEqual([["ts-long", "author"]]);
    }),
  );

  it.live("fallback 0 starts nothing unqueued", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 0 });
      const world = new World(item("ts-a", "open", []), item("ts-b", "open", []));

      yield* tick(world);

      expect(world.spawned).toEqual([]);
      expect(world.tasks.get("ts-a")?.status).toBe("open");
    }),
  );

  it.live("fallback N stops at N slots", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 5, fallback: 2 });
      const world = new World(
        { ...item("ts-a", "open", []), priority: 1 },
        { ...item("ts-b", "open", []), priority: 2 },
        { ...item("ts-c", "open", []), priority: 3 },
      );

      yield* tick(world);
      expect(world.spawned).toEqual([
        ["ts-a", "author"],
        ["ts-b", "author"],
      ]);

      // The two fallback agents still hold the two fallback slots.
      yield* tick(world);
      expect(world.spawned).toHaveLength(2);
      expect(world.tasks.get("ts-c")?.status).toBe("open");
    }),
  );

  it.live("fallback stops when quota is not spare", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 2 });
      const world = new World(item("ts-a", "open", []));
      const layer = Layer.provideMerge(
        Dispatcher.Default,
        Layer.mergeAll(
          noJudge,
          seatsLayer(
            [
              testRung("cheap", { harness: "opencode", model: "openai/gpt" }),
              // Unmetered, so its seat is dispatchable whatever the metered
              // account says: only the fallback gate can stop this author.
              testRung("free", { harness: "opencode", model: "opencode/free", unmetered: true }),
            ],
            [testReviewer("cheap", { harness: "opencode", model: "openai/gpt" })],
          ),
          Layer.succeed(Fleet, world.fleet),
          Layer.succeed(Records, world.records),
          Layer.succeed(Tracker, world.tracker),
          Layer.succeed(Repository, world.repository),
          world.github,
          quotaSpending(["openai subscription"]),
          fakeMachine,
          prompts,
          BunServices.layer,
        ),
      );
      yield* Dispatcher.use((dispatcher) => dispatcher.tick).pipe(Effect.provide(layer));

      expect(world.spawned).toEqual([]);
      expect(world.tasks.get("ts-a")?.status).toBe("open");
    }),
  );

  it.live("an unreadable work-queue entry keeps its grant and does not stop other work", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ts-remote", "ts-local"] });
      const world = new World(item("ts-local", "open", []));
      world.lookupFails.add("ts-remote");

      yield* tick(world);

      expect(world.spawned).toEqual([["ts-local", "author"]]);
      expect(policy().queue).toEqual(["ts-remote", "ts-local"]);
    }),
  );

  it.live("cleanup drops a gone entry while an unreadable one stays", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ts-remote", "ts-nowhere"] });
      const world = new World();
      world.lookupFails.add("ts-remote");

      yield* tick(world);

      // The confirmed-gone entry is dropped; the grant whose tracker did not
      // answer is not mistaken for a finished one.
      expect(policy().queue).toEqual(["ts-remote"]);
    }),
  );

  it.live("done tasks and closed epics leave the work queue", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ts-done", "ep-closed", "ts-missing"] });
      const done = { ...item("ts-done", "done", []) };
      const epic = { ...item("ep-closed", "open", []), type: "epic" as const };
      const world = new World(done, epic);

      yield* tick(world);

      expect(policy().queue).toEqual(["ep-closed"]);
      expect(world.spawned).toEqual([]);

      world.tasks.set("ep-closed", { ...epic, status: "canceled" });
      yield* tick(world);

      expect(policy().queue).toEqual([]);
    }),
  );

  it.live(
    "a claim made outside foreman and a task parked for the operator hold no fallback slot",
    () =>
      Effect.gen(function* () {
        usePolicy({ slots: 3, fallback: 1 });
        const hand = item("ts-hand", "in_progress", [], "test");
        const parked = {
          ...item("ts-parked", "in_progress", [], "test"),
          parked: "waits for a person",
        };
        const fresh = item("ts-fresh", "open", [], "test");
        const world = new World(hand, parked, fresh);
        world.workers.set("ts-hand", { ...worker("ts-hand", "author", "working"), owner: "hand" });
        world.workers.set("ts-parked", worker("ts-parked", "author", "working"));

        yield* tick(world);

        expect(world.spawned).toEqual([["ts-fresh", "author"]]);
      }),
  );

  it.live("a queued outer epic grants the tasks under its inner epics", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 1, fallback: 0, queue: ["ep-outer"] });
      const outer = { ...item("ep-outer", "open", []), type: "epic" as const };
      const inner = {
        ...item("ep-inner", "open", []),
        type: "epic" as const,
        parent: Option.some("ep-outer"),
      };
      const deep = { ...item("ts-deep", "open", [], "test"), parent: Option.some("ep-inner") };
      const world = new World(outer, inner, deep);

      yield* tick(world);

      expect(world.spawned).toEqual([["ts-deep", "author"]]);
    }),
  );

  it.live("a task under a queued outer epic's inner epic is not fallback work", () =>
    Effect.gen(function* () {
      usePolicy({ slots: 2, fallback: 1, queue: ["ep-outer"] });
      const outer = { ...item("ep-outer", "open", []), type: "epic" as const };
      const inner = {
        ...item("ep-inner", "open", []),
        type: "epic" as const,
        parent: Option.some("ep-outer"),
      };
      const inFlight = {
        ...item("ts-inflight", "in_progress", [], "test"),
        parent: Option.some("ep-inner"),
      };
      const fresh = item("ts-fresh", "open", [], "test");
      const world = new World(outer, inner, inFlight, fresh);
      world.workers.set("ts-inflight", worker("ts-inflight", "author", "working"));

      yield* tick(world);

      // The in-flight task belongs to the queued epic, so the one fallback slot is still free.
      expect(world.spawned).toEqual([["ts-fresh", "author"]]);
    }),
  );

  it.live(
    "an epic entry expands to its ready tasks in score order and leaves when the epic closes",
    () =>
      Effect.gen(function* () {
        usePolicy({ slots: 1, fallback: 0, queue: ["ep-abc"] });
        const epic = { ...item("ep-abc", "open", []), type: "epic" as const };
        const low = {
          ...item("ts-low", "open", [], "test"),
          parent: Option.some("ep-abc"),
          priority: 3,
        };
        const high = {
          ...item("ts-high", "open", [], "test"),
          parent: Option.some("ep-abc"),
          priority: 1,
        };
        const world = new World(epic, low, high);

        yield* tick(world);

        expect(world.spawned).toEqual([["ts-high", "author"]]);
        expect(policy().queue).toEqual(["ep-abc"]);

        world.tasks.set("ep-abc", { ...epic, status: "done" });
        yield* tick(world);

        expect(policy().queue).toEqual([]);
      }),
  );
});
