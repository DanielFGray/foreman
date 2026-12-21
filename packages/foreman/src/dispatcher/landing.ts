import {
  parkForProtection,
  protectedDetails,
  protectedFingerprint,
  protectionVerdictOf,
} from "../protected-hold.ts";
import { Effect, Exit, FiberMap, Match, Predicate, Queue, Ref, SubscriptionRef } from "effect";
import { Fleet, labelFor, type Worker } from "../fleet.ts";
import { Github, createPullRequest, mergePullRequest, reviewPullRequest } from "../github.ts";
import { closingLine, openLandingOf } from "../pull-request-landing.ts";
import { type Policy, pullRequestOf, trackerOf } from "../policy.ts";
import { type CommandNode, type DoneNode, exitsOf, LANDED, type LandNode } from "../pipeline.ts";
import { Paths, verifyIn } from "../paths.ts";
import { readCommandKinds } from "../command-kinds-file.ts";
import { readPolicy } from "../policy-file.ts";
import { reuseGreen, reuseMessage } from "../heavy-reuse.ts";
import { recordHeavyRun } from "../heavy-records.ts";
import { type HeavyRequest, runtimeDir } from "../heavy-queue.ts";
import { store, RED_TARGET_LABEL } from "tasks";
import { FIX, fixedInLabel, fixesRedTarget, type Item, isResearch, valueOf } from "../records.ts";
import type { Project } from "../projects.ts";
import { outputTail } from "../output-tail.ts";
import { type Landing, Repository, VERIFY_COMMAND, type Verifying } from "../repository.ts";
import type { LandingBranch } from "../repository.ts";
import { HeavyError, RepositoryError } from "../errors.ts";
import { landedCommit, routedCommit, submissionOf } from "../lap.ts";
import { isPublicRemote } from "../forge.ts";
import { Tracker } from "../tracker.ts";
import { makeAgents } from "./agents.ts";
import { makeDispatch } from "./dispatch.ts";
import { claimsAlreadyDone } from "./placement.ts";
import { type PullRequestLanding } from "./model.ts";
import { makeRunActions } from "./run-actions.ts";
import { DispatcherState, type Proved, type RedTarget } from "./state.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { reviewToken } from "./world.ts";

/**
 * Landing a finished branch, and running a command block.
 *
 * Landing is the only code path that moves the operator's branch. No agent
 * holds merge rights, reviewer or author, so every branch passes the same
 * clean-checkout and verification gate. A command block runs on the branch tip
 * in the project's proving ground and records its run.
 */
export const makeLanding = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const github = yield* Github;
  const paths = yield* Paths;
  const dispatcherState = yield* DispatcherState;
  const state = dispatcherState.fleet;
  const repoOf = dispatcherState.repoOf;
  const platform = dispatcherState.platform;
  const { record } = yield* makeRunActions;
  const { park } = yield* makeDispatch;
  const { projectFor, tipOf, baseOf, teardown } = yield* makeWorkspaces;
  const { stopAgents } = yield* makeAgents;

  /**
   * Takes the one step a pull-request landing's reading calls for
   * (docs/issue-trackers.md, section 3). A task foreman started runs its
   * whole pipeline: publish, review post and merge happen with no ask.
   *
   * The local proving ground does not run: the repo's required checks are
   * the verification, and the operator's checkout is never written.
   */
  const landPullRequest = Effect.fn("foreman.landPullRequest")(function* (
    task: Item,
    worker: Worker | undefined,
    project: Project,
    block: LandNode,
    { reading }: PullRequestLanding,
    policy: Policy,
  ) {
    const branch = labelFor(task.id);
    const approved = routedCommit(task);
    if (approved === undefined) return;
    const settings = pullRequestOf(policy, task.project);
    switch (reading._tag) {
      case "Unreadable":
        return;

      // Push first: a publish that stopped after the push finds no PR on
      // the next reading, pushes the same commit again (a no-op) and opens
      // the PR then. An open PR behind the approved commit only takes the push.
      case "Unpublished": {
        const inspected = yield* inspectProtection(task, worker, project, approved, {
          base: reading.open?.base,
        });
        if (inspected === undefined) return;
        const repo = yield* repoOf(task.project);
        yield* repository.push(project.directory, approved, branch);
        if (reading.open !== undefined) {
          return yield* Effect.logInfo(`pushed ${task.id} to PR #${reading.open.number}`);
        }
        const closes = closingLine(task.id, trackerOf(policy, task.project));
        const number = yield* createPullRequest(repo, {
          head: branch,
          base: inspected.target,
          title: task.title,
          body: [`foreman: ${task.id}, reviewed and approved at ${block.id}.`, closes]
            .filter((line) => line !== undefined)
            .join("\n\n"),
        });
        yield* tracker.log(task.id, `foreman: opened pull request #${number} in ${repo}.`);
        return yield* Effect.logInfo(`opened PR #${number} for ${task.id} (${project.name})`);
      }

      // Somebody pushed to the PR. The head is the task's tip, so the
      // approval is void and placement sends the task to review again.
      case "Moved": {
        const fetched = yield* repository.fetchBranch(project.directory, branch);
        if (fetched === "Updated") {
          return yield* tracker.log(
            task.id,
            `foreman: pull request #${reading.pr.number} has a new head, ${reading.pr.head}, which the review did not read. It is fetched into ${branch} for the next review.`,
          );
        }
        return yield* park({
          task,
          worker,
          why: `pull request #${reading.pr.number} was rewritten: its head ${reading.pr.head} does not descend from ${branch}`,
        });
      }

      case "Merged": {
        yield* tracker.log(
          task.id,
          `foreman: pull request #${reading.pr.number} is merged, so the work is on the remote trunk.`,
        );
        yield* Effect.logInfo(`landed ${task.id} (${project.name}) by PR #${reading.pr.number}`);
        // The approved commit is what the pull request merged; the remote
        // trunk's own merge commit is not in this checkout.
        const move = baseOf(task, project).pipe(
          Effect.map((base): Move =>
            base === undefined
              ? { _tag: "Untold", why: `no commit ${task.id}'s work started from` }
              : { _tag: "Moved", commit: approved, base },
          ),
        );
        if (!(yield* landed(task, block, move, project, approved))) return;
        yield* fleet.notify("Task landed", `${task.id} ${task.title}`);
        yield* teardown(task);
        // The commits are on the remote trunk, which the checkout has not
        // pulled, so `remove` keeps the branch as unmerged work.
        return yield* repository.dropBranch(project.directory, branch);
      }

      case "Closed":
        return yield* Match.value(settings.closed).pipe(
          Match.when("park", () =>
            park({
              task,
              worker,
              why: `pull request #${reading.pr.number} was closed without a merge`,
            }),
          ),
          Match.when("requeue", () =>
            tracker
              .log(
                task.id,
                `foreman: pull request #${reading.pr.number} was closed without a merge. The task is ${returnDestination(task)}. The next publish opens a new pull request.`,
              )
              .pipe(Effect.andThen(record(task, { _tag: "Withdrawn" }, undefined))),
          ),
          Match.when("cancel", () =>
            tracker
              .log(
                task.id,
                `foreman: pull request #${reading.pr.number} was closed without a merge, so the task is canceled.`,
              )
              .pipe(Effect.andThen(tracker.cancel(task.id))),
          ),
          Match.exhaustive,
        );

      case "Open": {
        const { pr, checks } = reading;
        const repo = yield* repoOf(task.project);
        const step = openLandingOf(reading, approved);
        if (step._tag === "Conflicted") {
          yield* tracker.log(
            task.id,
            `foreman: pull request #${pr.number} no longer merges into its base, because the trunk moved after the branch was cut. The task is ${returnDestination(task)}. Merge the current trunk into ${branch} and resolve the conflicts before anything else.`,
          );
          yield* record(task, { _tag: "Conflicted" }, undefined);
          return yield* fleet.notify("Landing failed", `${task.id}: PR #${pr.number} conflicts`);
        }
        if (step._tag === "Broke") {
          yield* tracker.log(
            task.id,
            `foreman: a required check failed on pull request #${pr.number}, so it was not merged and the task is ${returnDestination(task)}.\n\n${checks.output}`,
          );
          yield* record(task, { _tag: "Broke" }, undefined);
          return yield* fleet.notify("Landing failed", `${task.id}: PR #${pr.number} check failed`);
        }
        if (!(yield* inspectProtection(task, worker, project, approved, { base: pr.base }))) return;
        // The review run's verdict goes on the PR once per approved commit.
        if (step.review) {
          const token = reviewToken(settings.reviewTokenEnv);
          yield* reviewPullRequest(
            repo,
            pr.number,
            settings.review === "approve" && token !== undefined
              ? { kind: "approve", token }
              : { kind: "comment" },
            yield* reviewSummary(task),
          );
        }
        if (step._tag === "Waits") {
          if (step.on === "behind") yield* Effect.logWarning(`${task.id}: ${step.why}`);
          return;
        }
        if (checks.verdict === "none") {
          yield* tracker.log(
            task.id,
            `foreman: ${repo} requires no checks, so pull request #${pr.number} merges on review alone.`,
          );
        }
        yield* mergePullRequest(repo, pr.number, approved);
        return yield* Effect.logInfo(`merged PR #${pr.number} of ${task.id} (${project.name})`);
      }
    }
  });

  /**
   * The verdict a reviewer left in the task's log: its latest entry that
   * foreman did not write.
   */
  const reviewSummary = (task: Item) =>
    tracker
      .logs(task.id)
      .pipe(
        Effect.map(
          (logs) =>
            logs.findLast((entry) => !entry.message.startsWith("foreman:"))?.message ??
            `foreman: approved at ${routedCommit(task) ?? "?"}.`,
        ),
      );

  /**
   * Says why a task's landing did not happen. The next reading keeps it only
   * while the plan still lands the task.
   */
  const holdLanding = (task: Item, why: string) =>
    Ref.update(dispatcherState.landingHolds, (current) => new Map(current).set(task.id, why));

  /**
   * Settles the papercuts an author filed against this task, once its work is
   * in the target. A papercut names the task whose branch holds its fix
   * (`fixed-in:<task>`) and the fix commit (`fix:<sha>`), and waits `proposed`
   * so it is not dispatched before that work lands.
   *
   * A fix is in the landed range when its commit is an ancestor of `approved`
   * and no commit after it reverses its patch. A kept fix completes the
   * papercut; one the reviewer reverted opens it, with a line saying why, so
   * the work goes back to the queue as its own task. A papercut never holds
   * the landing: a read or write that fails is logged and the landing stands.
   */
  const settlePapercuts = (task: Item, project: Project, approved: string) =>
    Effect.gen(function* () {
      const filed = yield* tracker.labeled(project.name, fixedInLabel(task.id));
      for (const papercut of filed) {
        if (papercut.status !== "proposed" && papercut.status !== "open") continue;
        yield* Effect.gen(function* () {
          const fix = papercut.labels
            .map((label) => valueOf(label, FIX))
            .find((value): value is string => value !== undefined && value !== "");
          const inRange =
            fix !== undefined && (yield* repository.descends(project.directory, fix, approved));
          const reverted =
            inRange && fix !== undefined
              ? yield* repository.reverses(project.directory, fix, fix, approved)
              : false;
          const kept = inRange && !reverted;
          // A papercut already open was opened by an earlier settlement of this
          // task, on a route that lands and then completes: leave its log alone.
          if (!kept && papercut.status === "open") return;
          if (papercut.status === "proposed") yield* tracker.reopen(papercut.id);
          if (kept && fix !== undefined) {
            yield* tracker.log(
              papercut.id,
              `foreman: its fix ${fix.slice(0, 8)} landed with ${task.id}, so the papercut is done.`,
            );
            yield* tracker.complete(papercut.id);
            return;
          }
          const why =
            fix === undefined
              ? "no fix:<sha> label names its fix commit"
              : reverted
                ? `its fix ${fix.slice(0, 8)} was reverted (the reviewer reverted it)`
                : `its fix ${fix.slice(0, 8)} is not in the landed work`;
          yield* tracker.log(
            papercut.id,
            `foreman: ${task.id} landed without its fix: ${why}, so the work is open as its own task.`,
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`settling papercut ${papercut.id} of ${task.id} failed: ${error}`),
          ),
        );
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`reading the papercuts of ${task.id} failed: ${error}`),
      ),
    );

  /**
   * Records that the task's work is in its target. A land whose route goes on
   * past it writes its land run, which names its `landed` exit and the
   * target's move (`move`, read only then), and the task stays claimed for
   * the blocks after it. Any other landing completes the task, and so does
   * one that never moved the target, which leaves nothing for those blocks
   * to check. A move the landing cannot tell holds the landing, and answers
   * false, rather than complete the task.
   */
  const landed = (
    task: Item,
    block: LandNode,
    move: Effect.Effect<Move, RepositoryError>,
    project: Project,
    approved: string,
  ) =>
    Effect.gen(function* () {
      const moved = exitsOf(block).length === 0 ? undefined : yield* move;
      if (moved === undefined || moved._tag === "Unmoved") {
        yield* record(task, { _tag: "Landed" }, undefined);
        yield* settlePapercuts(task, project, approved);
        return true;
      }
      if (moved._tag === "Untold") {
        yield* holdLanding(task, `${moved.why}, for its land run`);
        yield* Effect.logWarning(
          `landing ${task.id} at ${block.id}: ${moved.why}, for its land run`,
        );
        return false;
      }
      const onward = {
        project: task.project,
        task: task.id,
        node: block.id,
        ending: LANDED,
        commit: moved.commit,
        base: moved.base,
      };
      yield* record(task, { _tag: "Landed", onward }, undefined);
      yield* settlePapercuts(task, project, approved);
      return true;
    });

  /**
   * Records what a landing learned about the landing target's own state: for
   * attention to show, and for later landings to wait on without a run.
   *
   * `red` is the target failing its verification on its own, at the tip it
   * was proved against. `undefined` is evidence the other way — a run that
   * passed on the merged tree, or a break the target did not share — and
   * takes the entry out.
   */
  const surfaceTarget = (project: string, red: RedTarget | undefined) =>
    Ref.update(dispatcherState.targetRed, (current) => {
      if (red !== undefined) return new Map(current).set(project, red);
      if (!current.has(project)) return current;
      const next = new Map(current);
      next.delete(project);
      return next;
    });

  /**
   * Pushes the target a merge just landed on to the project's `forge` remote,
   * so the forge's mirror publishes it. The merge is final by the time this
   * runs, so no failure here may hold the landing: every failure, including a
   * read that errors, ends as one `forgeStalled` row for the project, and the
   * next push that succeeds clears it. A remote whose push URLs name a public
   * host is refused before anything is sent.
   */
  const pushForge = (project: Project, task: Item) =>
    Effect.gen(function* () {
      const remote = project.forge;
      if (remote === undefined) return;
      const failure = yield* sendToForge(project, remote, task);
      if (failure === undefined) {
        yield* Ref.update(dispatcherState.forgeStalled, (current) => {
          if (!current.has(project.name)) return current;
          const next = new Map(current);
          next.delete(project.name);
          return next;
        });
        return;
      }
      yield* Ref.update(dispatcherState.forgeStalled, (current) =>
        new Map(current).set(project.name, failure),
      );
      yield* Effect.logWarning(
        `${task.id} merged onto ${project.name}, but the push to ${remote} failed: ${failure}`,
      );
    });

  /** The failure's reason, or undefined when the forge has the target's tip. Never fails. */
  const sendToForge = (project: Project, remote: string, task: Item) =>
    Effect.gen(function* () {
      const target = yield* repository.upstream(project.directory, labelFor(task.id));
      if (target === undefined) return `${labelFor(task.id)} records no branch it lands on`;
      const urls = yield* repository.pushUrls(project.directory, remote);
      if (urls === undefined || urls.length === 0) {
        return `the checkout has no remote named ${remote}`;
      }
      if (urls.some(isPublicRemote)) {
        return `${remote} pushes to a public host, and foreman pushes only to a private forge`;
      }
      const commit = yield* repository.tip(project.directory, target);
      if (commit === undefined) return `${target} has no commit to push`;
      return yield* repository.push(project.directory, commit, target, remote);
    }).pipe(Effect.catch((error) => Effect.succeed(String(error))));

  /**
   * Files the one task that asks for a red landing target to be made green,
   * once per red spell. The task is deduplicated by its label: any unfinished
   * task already carrying `RED_TARGET_LABEL` in this project means the request
   * is out, so nothing new is filed. A landed fix completes the task, and the
   * next red spell files another. The label also ranks the task first through
   * the queue score (`packages/tasks/src/rank.ts`).
   */
  const fileRedFix = (project: Project, red: string) =>
    Effect.gen(function* () {
      if (yield* redFixOpen(project.name)) return;
      const id = yield* tracker.add({
        project: project.name,
        title: `make ${project.name} green`,
        description: `${project.name}'s landing target fails its own verification, so every landing in ${project.name} holds until it passes again. Done when the project's verification passes on the target with this task's branch merged; a merge that is still red returns this task to its author. Fix the failure on this task's branch even when another task already tracks it: this task is the one path that lands while the target is red. The output below is only the end of the target's own output, so it may not hold the failing step; run the verification to find it.\n\n${red}`,
        labels: [RED_TARGET_LABEL],
      });
      yield* Effect.logInfo(`filed ${id} to make ${project.name}'s red landing target green`);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `could not file the task to make ${project.name}'s landing target green: ${error}`,
        ),
      ),
    );

  /**
   * Whether the request to make a project's red target green is out: any fix
   * task that is not finished — filed, claimed by an author, or parked. It
   * goes away when the fix task completes or the operator cancels it. A
   * tracker that does not answer reads as no request, so the caller proves or
   * files again rather than waiting on a request that may not exist.
   */
  const redFixOpen = (project: string) =>
    tracker.labeled(project, RED_TARGET_LABEL).pipe(
      Effect.map((tasks) =>
        tasks.some((task) => task.status !== "done" && task.status !== "canceled"),
      ),
      Effect.orElseSucceed(() => false),
    );

  /** Why a landing waits on its target's redness, as the hold shows it. */
  const redHold = (project: string, tip: string) =>
    `${project}'s landing target fails its verification on its own at ${tip.slice(0, 8)}, so nothing lands until it is green; the landing is proved again once the target moves or its fix task closes`;

  /**
   * Returns a task whose merge fails the project's verification to the
   * queue, with the merged tree's output: the next author's whole job is the
   * failure below. Nothing reached the checkout.
   */
  const returnBroken = (task: Item, project: Project, output: string) =>
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan("verification", "broken");
      yield* Effect.logWarning(`landing ${task.id} broke ${project.name}'s verification`);
      yield* tracker.log(
        task.id,
        `foreman: merging this branch fails ${project.name}'s verification, so it was not landed and the task is ${returnDestination(task)}.\n\n${output}`,
      );
      yield* record(task, { _tag: "Broke" }, undefined);
      yield* fleet.notify(
        "Landing reverted",
        `${task.id} broke ${project.name} and is ${returnDestination(task)}`,
      );
    });

  /**
   * The protected patch of a task's tip, and whether it lets the task land:
   * it touches no protected path, or the operator approved this patch on this
   * target. Writes nothing.
   */
  const protectionOf = (
    task: Item,
    project: Project,
    tip: string,
    pullRequest?: { readonly base: string | undefined },
  ) =>
    repository.protectedPatch(project.directory, labelFor(task.id), tip, pullRequest).pipe(
      Effect.map((snapshot) => ({
        snapshot,
        clear:
          snapshot.patch === "" ||
          protectionVerdictOf(task.runs) === protectedFingerprint(snapshot.target, snapshot.patch),
      })),
    );

  /**
   * The protected patch of a task's tip when it lets the task land. Otherwise
   * parks the task for the operator, with a new hold, and answers undefined.
   */
  const inspectProtection = (
    task: Item,
    worker: Worker | undefined,
    project: Project,
    tip: string,
    pullRequest?: { readonly base: string | undefined },
  ) =>
    Effect.gen(function* () {
      const { snapshot, clear } = yield* protectionOf(task, project, tip, pullRequest);
      if (clear) return snapshot;
      const hold = { ...snapshot, id: crypto.randomUUID() };
      yield* record(task, { _tag: "ProtectedHeld", reason: parkForProtection(hold) }, undefined);
      yield* tracker
        .log(task.id, `foreman: ${protectedDetails(hold)}`)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(`logging the protected patch of ${task.id} failed: ${error}`),
          ),
        );
      yield* stopAgents(worker);
      yield* fleet.notify("Protected landing", `${task.id} ${task.title}`);
      return undefined;
    });

  /**
   * A peer's branch, when it could land now beside a landing whose protection
   * was read as `inspected`: approved at its branch tip, clear of protected
   * paths, and read against the same target tip. Otherwise undefined, and so
   * is a read that fails; the peer's own landing meets the failure.
   */
  const branchBeside = (
    peer: Item,
    project: Project,
    inspected: { readonly target: string; readonly base: string },
  ) =>
    Effect.gen(function* () {
      const commit = routedCommit(peer);
      if (commit === undefined) return undefined;
      if ((yield* repository.tip(project.directory, labelFor(peer.id))) !== commit)
        return undefined;
      const { snapshot, clear } = yield* protectionOf(peer, project, commit);
      if (!clear || snapshot.target !== inspected.target || snapshot.base !== inspected.base) {
        return undefined;
      }
      return {
        task: peer.id,
        branch: labelFor(peer.id),
        commit,
        message: `Merge ${labelFor(peer.id)}: ${peer.title}`,
        how: "merge",
      } satisfies LandingBranch;
    }).pipe(Effect.orElseSucceed(() => undefined));

  /** A heavy-queue request for a run of `argv` in `cwd`, recorded under `label`. */
  const heavyRequest = (label: string, argv: ReadonlyArray<string>, cwd: string): HeavyRequest => ({
    argv,
    cwd,
    label,
    runtime: runtimeDir(),
    slots: readPolicy(paths.policy).pipe(
      Effect.map(({ policy }) => policy.heavy.slots),
      Effect.provideContext(platform),
      Effect.orElseSucceed(() => 1),
    ),
    say: (text) => void Effect.runFork(Effect.logInfo(`${label}: ${text}`)),
    record: (row) => recordHeavyRun(row).pipe(Effect.provide(store)),
  });

  /**
   * The verdict of proving `commit` for a task, or undefined while it is not
   * in yet.
   *
   * Proving takes as long as the project's suite, so it runs on the project's
   * own fiber and the tick keeps dispatching. A project has one proving fiber
   * at a time: while it runs, no other landing of the project starts. The
   * fiber hands its verdict back by task id and wakes the loop. A verdict for
   * another commit than the approved one is dropped, and the landing proves
   * again. The merge applies its proved commit by compare-and-swap, so a
   * tick that never reads a verdict loses nothing: the next landing finds the
   * work already in the target.
   *
   * `start` chooses the branches to prove and builds their proof. It runs
   * only when a proof is about to start, so a tick that finds the fiber at
   * work reads nothing for it.
   */
  const proofOf = (
    task: Item,
    project: Project,
    commit: string,
    start: Effect.Effect<
      {
        readonly branches: ReadonlyArray<LandingBranch>;
        readonly prove: Effect.Effect<ReadonlyMap<string, Landing>, RepositoryError>;
      },
      RepositoryError
    >,
  ) =>
    Effect.gen(function* () {
      const { fibers, results } = dispatcherState.proofs;
      // Takes this task's verdict out of the results; a verdict for another
      // commit than the approved one is dropped.
      const take = Effect.gen(function* () {
        const proved = (yield* Ref.get(results)).get(task.id);
        if (proved === undefined) return undefined;
        yield* Ref.update(results, (all) => {
          const next = new Map(all);
          next.delete(task.id);
          return next;
        });
        return proved.commit === commit ? proved : undefined;
      });
      const arrived = yield* take;
      if (arrived !== undefined) return yield* arrived.exit;
      if (yield* FiberMap.has(fibers, project.name)) return undefined;
      const { branches, prove } = yield* start;
      yield* FiberMap.run(
        fibers,
        project.name,
        prove.pipe(
          Effect.exit,
          Effect.flatMap((exit) => {
            const entries: Array<readonly [string, Proved]> = branches.map((branch) => {
              const taskExit: Exit.Exit<Landing, RepositoryError> = Exit.isFailure(exit)
                ? Exit.failCause(exit.cause)
                : Exit.succeed(
                    exit.value.get(branch.task) ?? {
                      _tag: "Held",
                      detail: "the landing batch did not return a verdict for this task",
                    },
                  );
              return [branch.task, { commit: branch.commit, exit: taskExit }];
            });
            return Ref.update(results, (all) => new Map<string, Proved>([...all, ...entries]));
          }),
          Effect.andThen(Queue.offer(dispatcherState.wake, undefined)),
        ),
        { onlyIfMissing: true },
      );
      // A fiber runs until it first suspends before `run` returns, so a proof
      // that needs no waiting is already in.
      const instant = yield* take;
      return instant === undefined ? undefined : yield* instant.exit;
    });

  /** Drops the verdicts of tasks the tick no longer lands. */
  const forgetProofs = (keep: ReadonlySet<string>) =>
    Ref.update(dispatcherState.proofs.results, (all) => {
      const next = new Map([...all].filter(([id]) => keep.has(id)));
      return next.size === all.size ? all : next;
    });

  type PlannedLanding = {
    readonly task: Item;
    readonly worker: Worker | undefined;
    readonly block: LandNode | DoneNode;
    readonly pullRequest: PullRequestLanding | undefined;
  };

  const land = Effect.fn("foreman.land")(function* (
    task: Item,
    worker: Worker | undefined,
    block: LandNode | DoneNode,
    pullRequest: PullRequestLanding | undefined,
    policy: Policy,
    allLands: ReadonlyArray<PlannedLanding>,
  ) {
    yield* Effect.gen(function* () {
      const project = yield* projectFor(task.project);
      if (!project) return;

      // A successful publish can leave the PR in the plan for many ticks.
      // Only this attempt can supply the next reading's hold.
      yield* Ref.update(dispatcherState.landingHolds, (holds) => {
        if (!holds.has(task.id)) return holds;
        const next = new Map(holds);
        next.delete(task.id);
        return next;
      });

      // A done block ends a route with no branch to merge: either the author
      // committed onto the operator's branch, and the reviewer approved what
      // it read there, or the work landed earlier on the route. Nothing is
      // left to merge or prove, but the approval holds only while the task's
      // tip (`tipOf`) is still the commit the exit named: a later commit in
      // the checkout voids a direct task's, and the next review reads it. A
      // landed task's tip is the commit it landed as, which never moves.
      if (block.kind === "done") {
        const approved = routedCommit(task);
        const tip = yield* tipOf(task, project);
        if (approved === undefined || tip !== approved) {
          yield* holdLanding(task, "the checkout moved after its approval");
          return yield* Effect.logWarning(
            `completing ${task.id} (${project.name}) refused: the checkout moved after its approval`,
          );
        }
        yield* tracker.log(
          task.id,
          landedCommit(task) === undefined
            ? `foreman: completed at ${block.id}. The work was committed onto ${project.name}'s branch, so nothing was merged.`
            : `foreman: completed at ${block.id}. The work landed earlier on its route, as ${approved}.`,
        );
        yield* Effect.logInfo(`completed ${task.id} (${project.name}) at ${block.id}`);
        yield* record(task, { _tag: "Landed" }, undefined);
        yield* settlePapercuts(task, project, approved);
        yield* fleet.notify("Task done", `${task.id} ${task.title}`);
        return yield* teardown(task);
      }

      // The plan reads the PR of every pull-request landing it makes.
      const how = block.how ?? "merge";
      if (how === "pull-request") {
        if (pullRequest === undefined) return;
        return yield* landPullRequest(task, worker, project, block, pullRequest, policy).pipe(
          Effect.provideService(Github, github),
        );
      }

      // The commit the reviewer read is the commit that lands. A tip that moved
      // since the approval voids it, and the next review reads the new one.
      const approved = routedCommit(task);
      const tip = yield* repository.tip(project.directory, labelFor(task.id));
      if (approved === undefined || tip !== approved) {
        yield* holdLanding(task, `${labelFor(task.id)} moved after its approval`);
        return yield* Effect.logWarning(
          `landing ${task.id} (${project.name}) refused: ${labelFor(task.id)} moved after its approval`,
        );
      }

      const inspected = yield* inspectProtection(task, worker, project, approved);
      if (inspected === undefined) return;

      // A landing onto a target known red at its tip waits for the target to
      // move instead of being proved again: each proof is four suite runs on
      // the one fiber, every tick, and almost every merge onto a red commit
      // stays red. The trade is that a branch which happens to turn the target
      // green waits too; the fix task is the path for that, so its landing is
      // always proved. The wait lasts only while the fix task is out: once it
      // completes or is canceled with the tip unmoved, the record may be
      // stale, so the landing is proved again, and a target still red files
      // the next fix task.
      const fixesRed = fixesRedTarget(task);
      const recorded = fixesRed
        ? undefined
        : (yield* Ref.get(dispatcherState.targetRed)).get(project.name)?.tip;
      const knownRed =
        recorded !== undefined && (yield* redFixOpen(project.name)) ? recorded : undefined;
      const priorityFix = allLands.find(
        ({ task: candidate }) => candidate.project === task.project && fixesRedTarget(candidate),
      );
      if (!fixesRed && priorityFix !== undefined) {
        yield* holdLanding(
          task,
          knownRed === undefined
            ? `waiting for ${priorityFix.task.id} to prove the red landing target`
            : redHold(project.name, knownRed),
        );
        return yield* stopAgents(worker);
      }

      // Only the verification runs take a slot of the machine's heavy queue,
      // so a landing that ends before it verifies (the target has the commit,
      // a conflict, a target known red) takes none and records no heavy run.
      //
      // The gate is the target's and the merged commit's own `scripts/verify`,
      // not the one in the operator's checkout, so the repository decides
      // whether there is one. A run is recorded against the proving ground it
      // judged, never against the operator's checkout.
      const proving = verifyIn(paths.checkouts, project.name);
      const verifying: Verifying = (body) =>
        repository
          .heavy(heavyRequest(`${task.id} land`, [VERIFY_COMMAND], proving), body, (judged) =>
            judged._tag === "Passed" ? 0 : 1,
          )
          .pipe(
            Effect.provideService(Repository, repository),
            Effect.mapError((error) =>
              error instanceof HeavyError
                ? new RepositoryError({ directory: project.directory, detail: error.detail })
                : error,
            ),
          );
      const single: LandingBranch = {
        task: task.id,
        branch: labelFor(task.id),
        commit: approved,
        message: `Merge ${labelFor(task.id)}: ${task.title}`,
        how,
      };
      const reuse = (ground: string) =>
        reuseGreen({ argv: [VERIFY_COMMAND], cwd: ground, label: `${task.id} land` }).pipe(
          Effect.provide(store),
          Effect.provideService(Repository, repository),
          Effect.tap((reused) =>
            reused === undefined
              ? Effect.void
              : Effect.logInfo(`${task.id}: ${reuseMessage(reused)}`),
          ),
          Effect.map((reused) => reused !== undefined),
          Effect.orElseSucceed(() => false),
        );
      // The project's other approved merges wait for the same proving fiber,
      // so they share one proof with this one: up to four that could land now
      // on their own. A peer is read, never held, here: its own landing
      // records why it waits, once. A `target:red` fix is proved alone, and
      // nothing joins a target known red.
      //
      // Only the landings the tick has not reached yet can join. The plan was
      // read before the tick settled anything, and every landing before this
      // one has had its turn: it read its verdict, perhaps a return to its
      // author, or it could not land. A peer whose verdict waits to be read
      // stays out as well, because that verdict settles it.
      const start = Effect.gen(function* () {
        const verdicts = yield* Ref.get(dispatcherState.proofs.results);
        const later = allLands
          .slice(allLands.findIndex((candidate) => candidate.task.id === task.id) + 1)
          .filter(
            (candidate) =>
              candidate.task.project === task.project &&
              candidate.block.kind === "land" &&
              candidate.pullRequest === undefined &&
              (candidate.block.how ?? "merge") === "merge" &&
              !verdicts.has(candidate.task.id),
          );
        // A fast-forward proves alone too: it leaves no merge commit of its
        // own, so in a batch the target's one move would not name its landing.
        const peers =
          knownRed !== undefined || fixesRed || how !== "merge"
            ? []
            : (yield* Effect.forEach(later, ({ task: candidate }) =>
                branchBeside(candidate, project, inspected),
              )).filter(Predicate.isNotUndefined);
        const branches = [single, ...peers].slice(0, 4);
        return {
          branches,
          prove: repository.mergeBatch(
            project.directory,
            branches,
            proving,
            reuse,
            knownRed,
            inspected,
            verifying,
          ),
        };
      });
      const result = yield* proofOf(task, project, approved, start);
      // The project's proving fiber is still at work, on this task or another.
      // The tick moves on and reads the verdict when it arrives. A proof under
      // way is a step, so it writes no hold: a hold reads as "held until
      // someone acts" to the idle check and the step view. The exception is a
      // target still at the tip recorded red: that answer comes without a suite
      // run, the attempt's start cleared the row, and the landing is held, so
      // the hold is stated again. A target that moved off that tip gets a real
      // proof, which is a step.
      if (result === undefined) {
        if (knownRed !== undefined && knownRed === inspected.base) {
          yield* holdLanding(task, redHold(project.name, knownRed));
        }
        return;
      }
      // The hold was stated when the target was found red; restating it each
      // tick keeps the reason on the row without a line in the log.
      if (result._tag === "StillRed") {
        yield* holdLanding(task, redHold(project.name, result.base));
        return yield* stopAgents(worker);
      }
      // The approval is a run that names the commit it read, so a later tick
      // lands from it with no pane at all — and a project can stay dirty for hours.
      if (result._tag === "Held") {
        yield* holdLanding(
          task,
          result.detail ?? `${project.name}'s checkout is not ready (${result.reason})`,
        );
        // An operator editing, or another task's branch out in the checkout,
        // clears itself and is not worth a line every poll. Any other hold — a missing landing target, a machine foreman
        // could not run — never clears and must not retry in silence.
        if (result.reason !== "dirty" && result.reason !== "busy" && result.detail) {
          yield* Effect.logWarning(`landing ${task.id} (${project.name}) held: ${result.detail}`);
        }
        return yield* stopAgents(worker);
      }

      // The target fails on its own. That is the project's problem, so it goes
      // to attention, and the one task that fixes it is filed — once per red
      // spell, never once per held landing. The fix task is the exception:
      // the redness is its job, so a merged tree still red is its own failure,
      // and it goes back to its author with what the merged tree printed.
      if (result._tag === "Red") {
        const red = { tip: result.base, output: outputTail(result.target) };
        yield* surfaceTarget(project.name, red);
        if (fixesRed) return yield* returnBroken(task, project, outputTail(result.merged));
        yield* holdLanding(task, redHold(project.name, red.tip));
        yield* Effect.logWarning(
          `landing ${task.id} (${project.name}) held: ${redHold(project.name, red.tip)}`,
        );
        yield* fileRedFix(project, red.output);
        return yield* stopAgents(worker);
      }

      // A conflict is not evidence about the model, so it does not climb.
      // Every author branches from the trunk's tip, so a branch whose tip
      // has not moved fast-forwards and cannot conflict at all: a conflict
      // therefore means the trunk moved after this branch was cut, which no
      // model is stronger or weaker at avoiding. Spending a better one on
      // the retry buys nothing, and it is the resolution — not the work —
      // that is outstanding. An author cannot name done while the branch
      // still conflicts, and one that stops on it parks the task with the
      // paths (`docs/design/review-gate.md`), so the return needs no bound.
      if (result._tag === "Rejected") {
        yield* Effect.logWarning(`landing ${task.id} (${project.name}) rejected: ${result.detail}`);
        yield* tracker.log(
          task.id,
          `foreman: this branch no longer merges into ${project.name}'s checkout, because the trunk moved after the branch was cut:\n\n${result.detail}\n\nThe task is ${returnDestination(task)}. Merge the current trunk into this branch and resolve those paths before anything else — the work already on the branch may have been overtaken, so read what the trunk did to those files before assuming the branch's version is the one to keep.`,
        );
        yield* record(task, { _tag: "Conflicted" }, undefined);
        return yield* fleet.notify(
          "Landing failed",
          `${task.id} is behind ${project.name} and is ${returnDestination(task)}`,
        );
      }

      // The branch broke the project. `Broke` means the target passed on its
      // own, so it is green, whatever an earlier landing saw.
      if (result._tag === "Broke") {
        yield* surfaceTarget(project.name, undefined);
        return yield* returnBroken(task, project, result.output);
      }

      // Both remaining verdicts leave the work in the target, and differ in
      // what foreman may honestly say it did. `Present` wrote nothing and ran
      // nothing, so it claims neither a merge nor a verification. Two things
      // reach it: an interrupted landing whose merge had already gone in, and
      // a branch whose author named its claim exit and whose reviewer
      // confirmed it. The verdict cannot tell them apart — an empty branch is
      // contained by any checkout — so the label the author left is what
      // names the one in the log and the move below.
      const claimed = claimsAlreadyDone((yield* SubscriptionRef.get(state)).pipelines, task);
      if (result._tag === "Present") {
        yield* Effect.logInfo(
          `${task.id} (${project.name}) was already in the checkout; completing`,
        );
        yield* tracker.log(
          task.id,
          claimed
            ? `foreman: ${project.name}'s trunk already does what this task asked, and the reviewer confirmed it. Nothing was merged and nothing was verified — the backlog had outlived the work.`
            : isResearch(task)
              ? `foreman: this task's deliverable was a report, and the reviewer confirmed it against its evidence in the log. Nothing was merged and nothing was verified — there was no code to land.`
              : `foreman: ${project.name}'s checkout already contained this branch, so there was nothing to merge. An earlier landing put the commits in without reaching this step.`,
        );
      } else {
        // What the landing may honestly say it did. A green run speaks for
        // itself; a landing without one names no verification command.
        if (!result.verified) {
          yield* tracker.log(
            task.id,
            `foreman: landed without verification — ${project.name} names no verification command.`,
          );
        } else {
          yield* surfaceTarget(project.name, undefined);
        }
        yield* pushForge(project, task);

        // The one line in this file that records a write to a directory a
        // person also works in. Everything else foreman does happens in a
        // worktree it owns and can throw away.
        yield* Effect.logInfo(
          `landed ${task.id} (${project.name})${result.verified ? "" : ", unverified"}`,
        );
      }

      // `Present` ran no merge, so this landing cannot say how the target
      // moved. A claim or a report brought nothing in: the target never moved
      // for this task. An interrupted landing did move it, and the target's
      // reflog still records that move.
      const move: Effect.Effect<Move, RepositoryError> =
        result._tag === "Merged"
          ? Effect.succeed({ _tag: "Moved", commit: result.commit, base: result.base })
          : claimed || isResearch(task)
            ? Effect.succeed({ _tag: "Unmoved" })
            : repository.arrival(project.directory, labelFor(task.id), approved).pipe(
                Effect.map((arrival): Move =>
                  arrival === undefined
                    ? {
                        _tag: "Untold",
                        why: `the reflog of ${task.id}'s target does not record the move that brought ${approved} in`,
                      }
                    : { _tag: "Moved", ...arrival },
                ),
              );
      if (!(yield* landed(task, block, move, project, approved))) return;
      yield* fleet.notify("Task landed", `${task.id} ${task.title}`);
      yield* teardown(task);
    }).pipe(
      Effect.catch((error) =>
        holdLanding(task, `landing failed: ${error}`).pipe(
          Effect.andThen(Effect.logWarning(`landing ${task.id} failed: ${error}`)),
        ),
      ),
    );
  });

  /**
   * Runs a command block's command on the task's branch tip, in the project's
   * proving ground, and records the run against that commit.
   *
   * A pass advances the task past the block for as long as the tip stays
   * there. A failure returns it to the queue a rung up with the output in its
   * log, as broken verification does at a landing: the next author's job is
   * the failure. A ground that is not ready says nothing about the branch, and
   * neither does a tip that moved while the command ran, so neither records
   * a run, and a later reading checks again.
   */
  const runCheck = Effect.fn("foreman.check")(function* (task: Item, block: CommandNode) {
    yield* Effect.gen(function* () {
      const kinds = (yield* readCommandKinds(paths.commands).pipe(Effect.provideContext(platform)))
        .value.commands;
      const commandKind = kinds[block.of];
      if (commandKind === undefined) {
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id}: the command ${block.of} is not in the commands file`,
        );
      }
      const command = typeof block.set["command"] === "string" ? block.set["command"] : undefined;
      if (block.of !== "check" || command === undefined) {
        // The command runner is its own build slice; until it lands, only the
        // built-in check command runs here.
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id}: the ${block.of} command has no command this build runs`,
        );
      }
      const project = yield* projectFor(task.project);
      if (!project) return;
      const tip = yield* tipOf(task, project);
      if (tip === undefined) {
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id}: ${labelFor(task.id)} is gone`,
        );
      }
      const base = yield* baseOf(task, project);
      if (base === undefined) {
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id}: no commit its work started from`,
        );
      }

      // The proving ground is the proof's while its fiber runs: a check would
      // reset the tree the proof is verifying. The check runs on a later tick.
      if (yield* FiberMap.has(dispatcherState.proofs.fibers, project.name)) return;

      const proving = verifyIn(paths.checkouts, project.name);
      const result = yield* block.heavy === true
        ? repository.heavy(
            heavyRequest(`${task.id} ${block.id}`, ["sh", "-c", command], project.directory),
            (launch) => repository.check(project.directory, tip, base, command, proving, launch),
            (checked) => (checked._tag === "Passed" ? 0 : 1),
          )
        : repository.check(project.directory, tip, base, command, proving);
      if (result._tag === "Held") {
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id} held: ${result.detail}`,
        );
      }
      if ((yield* tipOf(task, project)) !== tip) {
        return yield* Effect.logWarning(
          `checking ${task.id} at ${block.id}: its work moved while ${command} ran`,
        );
      }

      const passed = result._tag === "Passed";
      const check = {
        project: task.project,
        task: task.id,
        node: block.id,
        command,
        commit: tip,
        ending: passed ? "passed" : "failed",
      } as const;
      const { row } = yield* record(task, { _tag: "Checked", block, check }, undefined);
      if (passed) {
        if (!result.verified) {
          yield* tracker.log(
            task.id,
            `foreman: \`${command}\` fails at the commit its work started from as well, so it says nothing about this work, and the check ${block.id} passes it.`,
          );
        }
        return;
      }

      // The step wrote what the block's `failed` exit says; this reports it.
      const returns = row.move === "reopen";
      yield* Effect.logWarning(`${task.id} failed the check ${block.id}`);
      yield* tracker.log(
        task.id,
        `foreman: the check ${block.id} ran \`${command}\` at ${tip}, and it failed${returns ? `, so the task is ${returnDestination(task)}` : ""}.\n\n${result.output}`,
      );
      if (returns) {
        yield* fleet.notify(
          "Check failed",
          `${task.id} failed ${block.id} and is ${returnDestination(task)}`,
        );
      }
    }).pipe(Effect.catch((error) => Effect.logWarning(`checking ${task.id} failed: ${error}`)));
  });

  return { landPullRequest, reviewSummary, land, forgetProofs, runCheck };
});

const returnDestination = (task: Item): string =>
  submissionOf(task) === undefined ? "back in the queue" : "parked for the operator";

/**
 * How a landing moved its target: from `base` to `commit`; not at all, when
 * the target already did what the task asked; or in a way it can no longer
 * tell, and `why`.
 */
type Move =
  | { readonly _tag: "Moved"; readonly commit: string; readonly base: string }
  | { readonly _tag: "Unmoved" }
  | { readonly _tag: "Untold"; readonly why: string };
