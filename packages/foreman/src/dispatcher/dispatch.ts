import { Effect, SubscriptionRef } from "effect";
import { type PerRole, drawSeat } from "../agent-rung.ts";
import { type AgentRole, Fleet } from "../fleet.ts";
import { type LastStarts, type Rung, type Seat, isEnabled, mayAuthor } from "../ladder.ts";
import { type AgentNode, nextAgent } from "../pipeline.ts";
import { Prompts } from "../prompt.ts";
import { type Item, ONBOARD, Records, agentLog } from "../records.ts";
import type { Project } from "../projects.ts";
import { factsOf } from "../pipeline-facts.ts";
import { pacedSeats, walledSeats } from "../quota.ts";
import { Repository } from "../repository.ts";
import { type Seats } from "../reviewers.ts";
import { Tracker } from "../tracker.ts";
import { freshSession, instrumentRun, openRunStarted, runFor, spawnAs } from "./agents.ts";
import type { Dispatchable } from "./dispatch-plan.ts";
import { DispatcherState, makeFailures } from "./state.ts";
import { type Authored, breakEndFor, noAuthorBlock, noSeat, type Park } from "./model.ts";
import { runningPipeline } from "./placement.ts";
import { makeRunActions } from "./run-actions.ts";
import { makePolicyModule } from "./policy.ts";
import { makeReading } from "./reading.ts";
import { makeWorkspaces } from "./workspaces.ts";

/**
 * Starting an agent: choosing its seat, opening its workspace and spawning it.
 *
 * A dispatch is refused rather than guessed at. When no seat can take the
 * task, when its route has no block for the role, or when the reading has no
 * checkout for its project, the task keeps its place and a later tick asks
 * again.
 */
export const makeDispatch = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const prompts = yield* Prompts;

  const state = (yield* DispatcherState).fleet;
  const { seatsNow } = yield* makeReading;
  const {
    projectFor,
    authorWorkspace,
    workspaceFor,
    routeOf,
    baseOf,
    tipOf,
    rangeOf,
    drawingOf,
    trunkNameOf,
  } = yield* makeWorkspaces;
  const { recordFailure, clearFailure } = yield* makeFailures;
  const { record } = yield* makeRunActions;

  /**
   * Claims work for every free slot, review first.
   *
   * Tasks in a held project are passed over. Every branch eventually merges
   * into that checkout, so dispatching there would put its landing against
   * the operator's own edits — and the operator would find their branch
   * moving under them mid-change. The tasks stay in the queue, and the
   * dashboard names the project so the reason is visible rather than
   * mysterious.
   */
  const fill = (
    current: Dispatchable & { readonly lastStarts: PerRole<LastStarts> },
    seats: Seats,
  ) =>
    Effect.gen(function* () {
      yield* Effect.forEach(current.parks, park, { discard: true });
      yield* Effect.forEach(current.unblocks, unblock, { discard: true });
      // A task whose dispatch has failed twice is held out of the plan.
      // Its failure is a fact about the world, so a third attempt would
      // repeat the second; the operator clears the cause and retries.
      // This tick's burst, not a memory: one set per fill pass, read by the
      // authors only, and discarded with it. Its whole job is to stop every
      // slot in this pass drawing on the one account the reading calls healthy.
      const drawn = new Set<string>();
      // This tick's copy of the last starts: each dispatch records its seat as
      // started, so the free slots of one tick spread over a level and over
      // the reviewers.
      const started = {
        author: new Map(current.lastStarts.author),
        review: new Map(current.lastStarts.review),
      };
      yield* Effect.forEach(
        current.dispatches,
        (dispatch) =>
          (dispatch.role === "review"
            ? dispatchReview(dispatch.task, dispatch.block, seats, started)
            : dispatchAuthor(dispatch.task, dispatch.block, seats, drawn, started)
          ).pipe(
            Effect.tap(() => clearFailure(dispatch.task.id)),
            Effect.catch((error) => recordFailure(dispatch.task.id, error)),
          ),
        { discard: true },
      );
    });

  /**
   * Hands a task to the operator: its route ends at a park block, or the
   * block it waits at has no rung left for it.
   *
   * The task is released first, so it leaves the pipeline for the operator's
   * column, and the next reading does not park it again.
   */
  const park = ({ task, why }: Park) =>
    Effect.gen(function* () {
      yield* records.park(task, why);
      yield* tracker.log(task.id, `foreman: ${task.id} is yours now: ${why}`);
      yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: ${why}`);
    }).pipe(Effect.catch((error) => Effect.logWarning(`parking ${task.id} failed: ${error}`)));

  /**
   * Clears the park of a blocked run whose blocker closed (`unblockedOf` in
   * `run-step.ts`), so the next reading queues the task.
   */
  const unblock = ({ task, park: parked }: { readonly task: Item; readonly park: string }) =>
    Effect.gen(function* () {
      yield* record(task, { _tag: "Unblocked", park: parked }, undefined);
      yield* tracker.log(
        task.id,
        `foreman: the task that blocked ${task.id} closed, so its park is cleared and it is queued again.`,
      );
    }).pipe(Effect.catch((error) => Effect.logWarning(`unblocking ${task.id} failed: ${error}`)));

  /**
   * The seat `block` runs this task on now, or why none can.
   *
   * It reads the same tick's allowances as the plan, for the same reason:
   * every dispatch and the plan that offered the task must agree, or the plan
   * passes over work a dispatch would have found an agent for. No seat is
   * not an error. The task keeps its place and a later tick, or an allowance
   * reset, asks again. The reading is the tick's own: `state` is published
   * before any pass runs, and for an operator's command it is the reading the
   * dashboard was showing when they pressed the key.
   */
  const seatFor = Effect.fnUntraced(function* (
    task: Item,
    block: AgentNode,
    seats: Seats,
    drawn?: Set<string>,
    started?: PerRole<Map<string, Date>>,
  ) {
    const { providers } = yield* SubscriptionRef.get(state);
    const choice = drawSeat(
      seats,
      block,
      task,
      walledSeats(providers),
      pacedSeats(providers),
      drawn,
      started,
    );
    if (choice._tag !== "Dispatch") {
      yield* Effect.logInfo(
        `${block.role} of ${task.id} at ${block.id} deferred: ${noSeat(block.role, block.model, choice._tag, block.role === "author" ? breakEndFor(providers, block.model) : undefined)}`,
      );
    }
    return choice;
  });

  /**
   * The agent block an agent started by hand runs at: the first block of
   * `role` on the task's route that it has not passed. Nothing when the
   * project's pipeline is stopped or the route has no such block, and the
   * dispatch is then refused: its run would record a block the task never
   * stood at.
   */
  const blockFor = Effect.fnUntraced(function* (task: Item, role: AgentRole) {
    const pipeline = runningPipeline((yield* SubscriptionRef.get(state)).pipelines, task.project);
    const block =
      pipeline === undefined ? undefined : nextAgent(pipeline, factsOf(task, pipeline), role);
    if (block === undefined) {
      yield* Effect.logWarning(
        `${role} of ${task.id} refused: ${task.project}'s pipeline has no ${role} block on its route`,
      );
    }
    return block;
  });

  /**
   * Starts an author by hand, at the author block on the task's route: on
   * `rung` when one is named, else on the rung a tick would choose.
   */
  const handAuthor = (task: Item, rung?: Rung) =>
    Effect.gen(function* () {
      const block = yield* blockFor(task, "author");
      if (block === undefined) {
        const { pipelines } = yield* SubscriptionRef.get(state);
        return noAuthorBlock(pipelines.get(task.project), task.project);
      }
      const seats = yield* seatsNow;
      return rung === undefined
        ? yield* dispatchAuthor(task, block, seats)
        : yield* authorAt(task, rung, block, seats);
    });

  /** Starts a reviewer by hand, at the review block on the task's route. */
  const handReview = (task: Item) =>
    Effect.gen(function* () {
      const block = yield* blockFor(task, "review");
      if (block === undefined) return;
      yield* dispatchReview(task, block, yield* seatsNow);
    });

  const dispatchAuthor = Effect.fn("foreman.dispatch.author")(function* (
    task: Item,
    block: AgentNode,
    seats: Seats,
    drawn?: Set<string>,
    started?: PerRole<Map<string, Date>>,
  ) {
    // The task carries its failures in its labels, so the choice survives a
    // restart, and the allowances are this tick's reading. `drawn` and
    // `started` are this tick's burst, not the task's history: only `fill`
    // has them, so only it spreads.
    const choice = yield* seatFor(task, block, seats, drawn, started);
    if (choice._tag !== "Dispatch") {
      const { providers } = yield* SubscriptionRef.get(state);
      return {
        _tag: "NoSeat",
        seat: choice._tag,
        model: block.model,
        breakEnd: breakEndFor(providers, block.model),
      } satisfies Authored;
    }
    return yield* authorAt(task, choice.seat, block, seats);
  });

  /** Opens the task's workspace, claims it and starts its author on this rung. */
  const authorAt = Effect.fn("foreman.dispatch.authorAt")(function* (
    task: Item,
    rung: Seat,
    block: AgentNode,
    seats: Seats,
  ) {
    const project = yield* projectFor(task.project);
    if (!project) return { _tag: "Unmanaged", project: task.project } satisfies Authored;

    // The workspace opens before the claim. If it opened after, a task
    // would briefly be claimed with nothing to show for it, and that state
    // is indistinguishable from an abandoned claim.
    const { worker, workspace, prompt } = yield* authorWorkspace(task, project, block);
    // A task on the operator's branch has no branch to diff against, so its
    // author run records where the checkout stood when it started.
    const base = workspace === "none" ? yield* repository.head(project.directory) : undefined;
    const session = freshSession(rung);
    yield* record(
      task,
      { _tag: "AuthorStarted", run: runFor(task, rung, block, undefined, base, session) },
      undefined,
    );
    const run = yield* openRunStarted(records, task.id, "author");
    const agent = yield* instrumentRun(
      task,
      rung,
      "author",
      seats.ladder,
      fleet.spawn(worker, spawnAs(rung, prompt, "author", { run, session })).pipe(
        // The agent never started, so the claim would strand the task until
        // the stale sweep noticed, and its run never happened. Hand both back
        // immediately instead.
        Effect.tapError(() => records.abandon(task, "author")),
      ),
    );
    yield* tracker.log(task.id, agentLog("author", rung, agent));
    yield* Effect.logInfo(
      `dispatched ${task.id} (${task.project}) to ${rung.name} in ${worker.directory}`,
    );
    return { _tag: "Started", rung: rung.name } satisfies Authored;
  });

  const dispatchReview = Effect.fn("foreman.dispatch.review")(function* (
    task: Item,
    block: AgentNode,
    seats: Seats,
    started?: PerRole<Map<string, Date>>,
  ) {
    const project = yield* projectFor(task.project);
    if (!project) return;

    // The fork point is how the reviewer names the author's work from
    // inside its own worktree; without it the only diff it could read is in
    // the operator's checkout. A task on the operator's own branch reads
    // everything since its first author started (it has no undo). The status
    // is untouched, so a later tick tries again.
    const workspace = yield* routeOf(task);
    const base = yield* baseOf(task, project);
    const tip = yield* tipOf(task, project);
    if (!base || tip === undefined) {
      return yield* Effect.logWarning(
        `review of ${task.id} deferred: no base for its work in ${project.directory} (a branch with no recorded upstream has no target; set one with git branch --set-upstream-to=<target> foreman/${task.id})`,
      );
    }

    // Resolved here rather than by each caller, so fill, a retry and an
    // intervention all pick a reviewer the same way. The status is untouched
    // when no reviewer can read the diff, so the task keeps its place.
    const choice = yield* seatFor(task, block, seats, undefined, started);
    if (choice._tag !== "Dispatch") return;
    const rung = choice.seat;
    const worker = yield* workspaceFor(task, project);

    const prompt = yield* prompts.agent(block, {
      task,
      pipeline: yield* drawingOf(task),
      worktree: worker.directory,
      repository: project.directory,
      workspace,
      base,
      trunk: yield* trunkNameOf(task, project),
      verify: project.verify,
    });
    // The run records the tip the reviewer is about to read: its approval
    // is about this commit until the reviewer names its exit, which records
    // the tip it names it on.
    yield* record(
      task,
      {
        _tag: "ReviewStarted",
        run: runFor(task, rung, block, tip),
        range: yield* rangeOf(task, project, tip),
      },
      undefined,
    );
    const run = yield* openRunStarted(records, task.id, "review");
    const agent = yield* instrumentRun(
      task,
      rung,
      "review",
      seats.ladder,
      fleet
        .spawn(worker, spawnAs(rung, prompt, "review", { run }))
        .pipe(Effect.tapError(() => records.abandon(task, "review"))),
    );
    yield* tracker.log(task.id, agentLog("review", rung, agent));
    yield* Effect.logInfo(`review of ${task.id} (${task.project}) to ${rung.name}`);
  });

  /**
   * Sends an agent into a project's own checkout to salvage what is there.
   *
   * Onboarding is how a held project rejoins the queue without the operator
   * doing the reconciling by hand. The agent reads the uncommitted work,
   * names what it was doing, runs the project's own checks, commits what it
   * finds to a rescue branch, and puts the operator's branch back where it
   * was with a clean tree. Whatever it found broken becomes ordinary tasks in
   * that project, which the fleet then picks up with review like any others.
   *
   * The frontier model, always. Reading a hundred files of abandoned work and
   * inferring what somebody meant is the judgement cheap models are worst at,
   * and this runs once per project rather than once per task.
   */
  const onboard = (project: Project) =>
    Effect.gen(function* () {
      const id = yield* tracker.add({
        project: project.name,
        title: `Adopt uncommitted work in ${project.name}`,
        description: `Foreman found uncommitted changes in ${project.directory}. This task is the salvage run: preserve the work on a rescue branch, report what it was doing and what passes, and leave the checkout clean.`,
        labels: [ONBOARD],
      });

      yield* dispatchOnboard(yield* records.show(id), project);
    });

  const dispatchOnboard = Effect.fn("foreman.dispatch.onboard")(function* (
    task: Item,
    project: Project,
  ) {
    const seats = yield* seatsNow;
    // Salvage needs judgement; the dearest author-enabled rung takes it.
    const authors = seats.ladder.filter((rung) => isEnabled(rung) && mayAuthor(rung));
    const rung = authors[authors.length - 1];
    if (rung === undefined) return;
    const block = yield* blockFor(task, "author");
    if (block === undefined) return;

    // Attached, not a worktree: the work being rescued exists only in this
    // checkout, so a copy of the last commit would show the agent nothing.
    const worker = yield* fleet.attach({
      task: task.id,
      repository: project.directory,
    });
    const prompt = yield* prompts.onboard(task, project.directory);
    // On a direct route the reviewer reads from where the checkout stood, as
    // for any direct author.
    const base =
      (yield* routeOf(task)) === "none" ? yield* repository.head(project.directory) : undefined;

    const session = freshSession(rung);
    yield* record(
      task,
      { _tag: "AuthorStarted", run: runFor(task, rung, block, undefined, base, session) },
      undefined,
    );
    const run = yield* openRunStarted(records, task.id, "author");
    const agent = yield* instrumentRun(
      task,
      rung,
      "author",
      seats.ladder,
      fleet
        .spawn(worker, spawnAs(rung, prompt, "author", { run, session }))
        .pipe(Effect.tapError(() => records.abandon(task, "author"))),
    );
    yield* tracker.log(task.id, agentLog("author", rung, agent));
    yield* Effect.logInfo(`onboarding ${project.name} as ${task.id} with ${rung.name}`);
  });

  return {
    fill,
    park,
    seatFor,
    blockFor,
    handAuthor,
    handReview,
    dispatchAuthor,
    authorAt,
    dispatchReview,
    onboard,
    dispatchOnboard,
  };
});
