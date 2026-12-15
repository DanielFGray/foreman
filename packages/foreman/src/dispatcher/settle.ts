import { DateTime, Effect, Match, Metric, Option, Ref } from "effect";
import { Settings } from "../config.ts";
import { type PerRole, taskWalls } from "../agent-rung.ts";
import { Fleet, labelFor, type AgentRole, type Worker } from "../fleet.ts";
import { accountOf, authorFor, type Seat, rungsOn } from "../ladder.ts";
import { type Seats, seatOf } from "../reviewers.ts";
import { hitWall, wallAccountOf } from "../harness.ts";
import { isOnboarding, diagnosticIntent, failuresOf, type Item, Records } from "../records.ts";
import { type Pipeline, QUEUE, isUnderReview, place } from "../pipeline.ts";
import { phaseOf } from "../task-phase.ts";
import { factsOf } from "../pipeline-facts.ts";
import { Repository } from "../repository.ts";
import { pacedSeats, walledSeats } from "../quota.ts";
import { reviewedBy, authoredBy, reportedWall } from "../lap.ts";
import { stoppedAt } from "../run-step.ts";
import { Tracker } from "../tracker.ts";
import { makeAgents, runAttributes } from "./agents.ts";
import { awaitingLanding, endedAt, handoffExpired, isBusy, runningPipeline } from "./placement.ts";
import { makeDispatch } from "./dispatch.ts";
import { makeLanding } from "./landing.ts";
import { breakEndFor, type Interpretation } from "./model.ts";
import { clockLabel } from "../format.ts";
import { heavyUnder } from "../heavy.ts";
import { readQueue, runtimeDir } from "../heavy-queue.ts";
import { makeRunActions } from "./run-actions.ts";
import { makeWorkspaces } from "./workspaces.ts";
import { DispatcherState } from "./state.ts";
import { observePane, unchangedSince, type PaneProgress } from "./pane-progress.ts";

/**
 * Resolving every worker that stopped, by re-reading its task rather than by
 * interpreting anything the agent printed.
 *
 * An author handing off to review is a success, not a completion: the task
 * stays alive and the review queue picks it up next tick. A stop on a usage
 * wall is not a failure of the rung, so it hands the work off without charging
 * the model.
 */
export const makeSettle = Effect.gen(function* () {
  const settings = yield* Settings;
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const { handAuthor } = yield* makeDispatch;
  const { land, runCheck } = yield* makeLanding;
  const { record, retryAttempt, parkStopped, reviewerStopped } = yield* makeRunActions;
  const { teardown, projectFor, rangeOf } = yield* makeWorkspaces;
  const { stopAgents } = yield* makeAgents;
  const { paneProgress } = yield* DispatcherState;

  /**
   * The account a stopped agent ran on, when it stopped on that account's
   * usage wall. A wall the harness reported on the run comes first; else the
   * screen, when it ends on the harness's wall text. A screen that cannot be
   * read is no wall, so the ordinary retry path runs.
   */
  const onUsageWall = (
    task: Item,
    worker: Worker,
    rung: Seat,
    role: AgentRole,
  ): Effect.Effect<Option.Option<UsageWall>> => {
    const reported = reportedWall(task, role);
    if (reported !== undefined)
      return Effect.succeed(Option.some({ provider: accountOf(rung), text: reported }));
    const provider = wallAccountOf(rung);
    if (provider === undefined) return Effect.succeed(Option.none());
    return fleet.screen(worker, role, WALL_READ_LINES).pipe(
      Effect.map((screen) =>
        Option.flatMap(screen, (text) => hitWall(rung.harness, text)).pipe(
          Option.map((wallText) => ({ provider, text: wallText })),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning(`reading ${worker.task}'s screen for a usage wall failed: ${error}`).pipe(
          Effect.as(Option.none<UsageWall>()),
        ),
      ),
    );
  };

  /**
   * Hands a task off after its author stopped on an account's usage wall.
   *
   * The stop is not an attempt and not a failure: nothing was learned about
   * the model, so no count moves and no rung is marked failed. The work is
   * committed so the next author starts from it, and the account is written
   * on the task so its next dispatch skips every rung on it. The agents end,
   * but the worktree stays: teardown would remove it.
   *
   * The commit comes first, so a failed commit leaves the task as it was. The
   * label comes before the release, so a release that fails leaves the task
   * claimed rather than back in the queue on the walled account.
   */
  const handOffWall = (
    task: Item,
    worker: Worker,
    wall: UsageWall,
    walled: PerRole<ReadonlySet<string>>,
    paced: PerRole<ReadonlySet<string>>,
    breakEnd: Date | undefined,
    seats: Seats,
    pipeline: Pipeline | undefined,
  ) =>
    Effect.gen(function* () {
      const committed =
        !isOnboarding(task) && (yield* repository.holdsWork(worker.directory, labelFor(task.id)));
      if (committed) {
        yield* repository.commitWork(
          worker.directory,
          labelFor(task.id),
          `chore(foreman): WIP from ${task.id}: its agent stopped on a usage limit before verifying it`,
        );
      }
      yield* record(task, { _tag: "Walled", role: "author" }, pipeline);
      yield* stopAgents(worker);

      // The run just closed `walled` is not in `task`, so its account is added here.
      const next = authorFor(
        seats.ladder,
        failuresOf(task),
        new Set([
          ...taskWalls(seats, task, walled).author,
          ...rungsOn(seats.ladder, wall.provider),
        ]),
        new Set(),
        new Map(),
        paced.author,
      );
      const takeover =
        next._tag === "Dispatch"
          ? `the next author is ${next.rung.name}`
          : next._tag === "Waiting"
            ? next.onBreak.length > 0 && breakEnd !== undefined
              ? `${next.onBreak.join(", ")} is on break until ${clockLabel(breakEnd)}, so the task waits in the queue`
              : `no rung off ${wall.provider} has room, so the task waits in the queue`
            : `every rung off ${wall.provider} has already failed it, so it is the operator's`;
      yield* tracker.log(
        task.id,
        `foreman: the author stopped on ${wall.provider}'s usage wall ("${wall.text}"), which is not a failure of its rung. ${committed ? `Its uncommitted work is committed on ${labelFor(task.id)}.` : "It held no uncommitted work."} ${task.id} will not dispatch onto ${wall.provider} again: ${takeover}.`,
      );
    });

  /**
   * Resolves every worker that stopped, by re-reading its task rather than
   * by interpreting anything the agent printed.
   *
   * An author handing off to review is a success, not a completion: the task
   * stays alive and the review queue picks it up next tick.
   */
  const settle = Effect.fn("foreman.settle")(function* (current: Interpretation, seats: Seats) {
    const coachCutoff = DateTime.subtract(yield* DateTime.now, {
      minutes: settings.coachWindow,
    });
    const stallCutoff = DateTime.toEpochMillis(
      DateTime.subtract(yield* DateTime.now, { minutes: settings.stallGrace }),
    );
    // A heavy command (the project's gate, say) that runs, waits for a slot or
    // ended inside the grace in an agent's worktree is work the agent waits
    // on: a harness can end its turn while the command runs, and that pane
    // reads idle with nothing stopped.
    const heavy = readQueue(runtimeDir(), current.policy.heavy.slots, []);
    const heavyFolders = [
      ...heavy.running.map((holder) => holder.cwd),
      ...heavy.waiting.map((waiter) => waiter.cwd),
      ...(yield* records
        .heavyEndedSince(new Date(stallCutoff))
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(`reading heavy runs failed: ${String(error)}`).pipe(
              Effect.as<ReadonlyArray<string>>([]),
            ),
          ),
        )),
    ];
    const walledNow = walledSeats(current.providers);
    const pacedNow = pacedSeats(current.providers);
    const breakEndNow = breakEndFor(current.providers, "ladder");

    // A stopped project's tasks stay as they are: its pipeline cannot say
    // which block they stand at, so no ending of theirs can be classified.
    const pipelineOf = (task: Item) => runningPipeline(current.pipelines, task.project);

    // Landing writes to the operator's checkout, so it waits for the policy
    // like every step that spends: an approved branch stays approved. The
    // plan holds only the landings the policy permits.
    yield* Effect.forEach(
      current.lands,
      ({ task, worker, block, pullRequest }) =>
        land(task, worker, block, pullRequest, current.policy),
      { discard: true },
    );

    // One at a time, after the landings: a command and a landing share the
    // project's proving ground.
    yield* Effect.forEach(current.checks, ({ task, block }) => runCheck(task, block), {
      discard: true,
    });

    // An author that handed back an empty branch did not finish, whatever
    // it said by moving the task. Sending a reviewer costs a second agent
    // to read an empty diff. So the task goes back to the queue, which is
    // where unfinished work belongs.
    yield* Effect.forEach(
      current.unbacked.filter(
        ({ task }) =>
          pipelineOf(task) !== undefined &&
          !current.held.some(
            (hold) => hold.project === task.project && hold.reason === "unreadable",
          ),
      ),
      ({ task, kind }) =>
        Effect.gen(function* () {
          yield* retryAttempt(
            task,
            `foreman: ${kind ?? "the author"} handed ${task.id} back for review with nothing committed on ${labelFor(task.id)} — there is no work to review.`,
            { _tag: "Stopped", ending: "stopped" },
            pipelineOf(task),
          );
          yield* teardown(task);
        }),
      { discard: true },
    );

    // An agent that named its exit has finished its block, but its run stays
    // open while its pane finishes the turn, and the task stands at the block,
    // ended. Once the pane is idle its run closes with the exit it named (an
    // author handoff with no exit closes `done` at the tip), and the next tick
    // places the task where the exit leads. The exit's `fails` is charged
    // here, before the run closes, because a charging exit wired onward (a
    // drawn cycle) never passes the return path that charges the others.
    yield* Effect.forEach(
      current.review.filter(({ task, worker }) => {
        const pipeline = pipelineOf(task);
        return (
          pipeline !== undefined &&
          (worker === undefined || !isBusy(worker)) &&
          endedAt(pipeline, task)
        );
      }),
      ({ task }) =>
        Effect.gen(function* () {
          // The commits an author that named no exit wrote close with its run.
          const project = task.runs.some((run) => run.open && run.role === "author")
            ? yield* projectFor(task.project)
            : undefined;
          const range = project ? yield* rangeOf(task, project) : undefined;
          yield* record(task, { _tag: "HandedOff", tip: task.tip, range }, pipelineOf(task));
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`closing the handoff of ${task.id} failed: ${String(error)}`),
          ),
        ),
      { discard: true },
    );

    // A closed run wired onward leaves its task waiting for the next block,
    // with no agent at work: the next block starts a new terminal for its
    // role. So its live panes are settled agents nothing will end, each
    // holding its model's memory, and they are ended here. An author that
    // handed off keeps its pane for the coach window, so a reviewer can still
    // send it a correction.
    yield* Effect.forEach(
      current.owned.flatMap(({ task, worker }) => {
        const pipeline = pipelineOf(task);
        if (worker.owner !== "foreman" || pipeline === undefined || !waitsOnward(pipeline, task)) {
          return [];
        }
        const coached = task.runs.at(-1)?.role === "author" && !handoffExpired(task, coachCutoff);
        const spent = [...worker.roles].flatMap(([role, pane]) =>
          pane.state === "gone" || (coached && role === "author") ? [] : [role],
        );
        return spent.length === 0 ? [] : [{ worker, spent }];
      }),
      ({ worker, spent }) =>
        Effect.forEach(spent, (role) => fleet.stop(worker, role), { discard: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`ending the idle agents of ${worker.task} failed: ${String(error)}`),
          ),
        ),
      { discard: true },
    );

    yield* Effect.forEach(
      current.owned.filter(
        ({ task, worker }) =>
          worker.owner === "foreman" &&
          pipelineOf(task) !== undefined &&
          diagnosticIntent(task) !== undefined &&
          worker.state !== "working" &&
          worker.state !== "blocked",
      ),
      ({ task, worker }) =>
        Effect.gen(function* () {
          yield* records.release(task.id);
          yield* fleet.stop(worker, "author");
          yield* records.clearDiagnostic(task.id);
          yield* handAuthor(yield* records.show(task.id));
          yield* Effect.logInfo(`resumed ${task.id} after diagnostic intervention`);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`resuming ${task.id} after diagnosis failed: ${error}`),
          ),
        ),
      { discard: true },
    );

    // The screen of each foreman agent's pane, read on every settle. A pane
    // whose screen stays the same past the stall grace is stalled whatever
    // its status says, so this read must come before the stall decision.
    const previousPanes = yield* Ref.get(paneProgress);
    const observedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const reads = yield* Effect.forEach(
      current.owned.filter(
        ({ task, worker }) =>
          worker.owner === "foreman" && pipelineOf(task) !== undefined && !isOnboarding(task),
      ),
      ({ task, worker }) =>
        fleet.screen(worker, progressRole(task), PROGRESS_READ_LINES).pipe(
          Effect.map((screen) => Option.map(screen, (text) => [paneKey(task), text] as const)),
          Effect.catch((error) =>
            Effect.logWarning(`reading ${task.id}'s pane for progress failed: ${String(error)}`).pipe(
              Effect.as(Option.none<readonly [string, string]>()),
            ),
          ),
        ),
    );
    const observed = new Map(
      reads.flatMap((read) =>
        Option.match(read, {
          onNone: () => [],
          onSome: ([key, text]) => [[key, observePane(previousPanes.get(key), text, observedAt)]],
        }),
      ),
    );
    yield* Ref.set(paneProgress, observed);

    yield* Effect.forEach(
      current.owned.filter(({ task, worker }) => {
        // A hand worker is never settled: its turn ending is not the end of the task.
        if (worker.owner !== "foreman") return false;
        const pipeline = pipelineOf(task);
        const placement = pipeline && place(pipeline, factsOf(task, pipeline));
        return (
          pipeline !== undefined &&
          // A task whose last exit the drawing lost, or that waits before an
          // idle block, is the operator's to answer.
          placement?._tag !== "ExitGone" &&
          placement?._tag !== "Idle" &&
          diagnosticIntent(task) === undefined &&
          !awaitingLanding(pipeline, task) &&
          // An agent that named its exit finished; the step above closes its run.
          !endedAt(pipeline, task) &&
          // Handled by the step above: its agents are ended, and its task
          // waits for the block its exit leads to.
          !waitsOnward(pipeline, task) &&
          // A canceled task's agent has no work left to finish: the operator
          // ended the task, so a live pane is torn down with its workspace.
          // A working pane is judged only once its screen has stopped changing.
          (worker.state !== "working" ||
            task.status === "canceled" ||
            unchangedSince(observed.get(paneKey(task)), stallCutoff))
        );
      }),
      ({ task, worker, kind }) =>
        Effect.gen(function* () {
          const reviewer = reviewedBy(task);
          // A harness that reports no time for its idle turn gets no grace,
          // and neither does a run whose harness reported a usage wall: the
          // grace waits for an operator to steer, and the run cannot go on.
          // A pane whose screen has not changed for the grace is stalled
          // whatever its status says. A heavy command in the worktree is
          // work the agent waits on, so it exempts both rules.
          const heldByHeavy = heavyUnder(heavyFolders, worker.directory);
          const stalled =
            (worker.state === "settled" &&
              (reportedWall(task, reviewer === undefined ? "author" : "review") !== undefined ||
                ((worker.since === undefined || worker.since <= stallCutoff) && !heldByHeavy))) ||
            (!heldByHeavy && unchangedSince(observed.get(paneKey(task)), stallCutoff));
          const holdsWork =
            (worker.state === "gone" || stalled) && !isOnboarding(task)
              ? yield* repository.holdsWork(worker.directory, labelFor(task.id))
              : false;
          const pipeline = pipelineOf(task);
          const at = pipeline === undefined ? undefined : place(pipeline, factsOf(task, pipeline));
          const phase = phaseOf({
            status: task.status,
            reviewer,
            worker: worker.state,
            attached: isOnboarding(task),
            committed: current.committed.has(task.id),
            holdsWork,
            handoffExpired: handoffExpired(task, coachCutoff),
            underReview: at !== undefined && isUnderReview(at),
            stalled,
          });

          // The rung that actually ran, which is what an outcome is about —
          // the reviewer where one owns the pane, else the author.
          const ran = reviewedBy(task) ?? authoredBy(task);
          const role = reviewedBy(task) ? "review" : "author";
          const rung =
            ran === undefined ? undefined : seatOf(seats, { role, rung: Option.some(ran) });
          // Only a stop without a verdict can be a wall: an onboarding worker
          // stands in the operator's own tree, which foreman never commits, so
          // it is left to the ordinary path.
          const stoppedAuthor =
            role === "author" && (phase === "AuthorStopped" || phase === "VanishedWithWork");
          const stoppedReviewer = role === "review" && phase === "ReviewStopped";
          const wall =
            rung === undefined || isOnboarding(task) || !(stoppedAuthor || stoppedReviewer)
              ? Option.none<UsageWall>()
              : yield* onUsageWall(task, worker, rung, role);
          if (rung) {
            const attributes = runAttributes(task, rung, role, seats.ladder);
            yield* Effect.annotateCurrentSpan({
              ...attributes,
              outcome: phase,
            });
            yield* Metric.update(
              Metric.withAttributes(runOutcomes, {
                rung: rung.name,
                project: task.project,
                outcome: phase,
              }),
              1,
            );
          }

          yield* Match.value(phase).pipe(
            Match.when("Landed", () =>
              records
                .endRuns(task.id, { author: "released", review: "released" })
                .pipe(
                  Effect.andThen(fleet.notify("Task landed", `${task.id} ${task.title}`)),
                  Effect.andThen(teardown(task)),
                ),
            ),
            Match.when("Canceled", () =>
              records
                .endRuns(task.id, { author: "canceled", review: "released" })
                .pipe(
                  Effect.andThen(fleet.notify("Task canceled", `${task.id} ${task.title}`)),
                  Effect.andThen(teardown(task)),
                ),
            ),
            Match.when("ReviewReturned", () =>
              record(task, { _tag: "ReviewReturned" }, pipelineOf(task)).pipe(
                Effect.andThen(
                  tracker.log(
                    task.id,
                    `foreman: reviewer ${reviewer} sent ${task.id} back with findings. Returned to the queue — read the review notes above and continue from ${labelFor(task.id)}.`,
                  ),
                ),
                Effect.andThen(stopAgents(worker)),
                Effect.andThen(
                  fleet.notify(
                    "Review returned",
                    `${task.id} was sent back by ${reviewer} — one rung up for its next author`,
                  ),
                ),
              ),
            ),
            Match.when("VanishedAttached", () => Effect.void),
            Match.when("ReviewVanished", () => Effect.void),
            Match.when("VanishedWithWork", () =>
              Option.match(wall, {
                onNone: () =>
                  retryAttempt(
                    task,
                    `foreman: ${kind ?? "the author"} vanished mid-task and left unfinished work in ${worker.directory}. Read git status and git log ${labelFor(task.id)} before you plan anything, and continue from what is there.`,
                    { _tag: "Stopped", ending: "vanished" },
                    pipelineOf(task),
                  ),
                onSome: (hit) =>
                  handOffWall(
                    task,
                    worker,
                    hit,
                    walledNow,
                    pacedNow,
                    breakEndNow,
                    seats,
                    pipelineOf(task),
                  ),
              }),
            ),
            Match.when("VanishedEmpty", () =>
              retryAttempt(
                task,
                `foreman: ${kind ?? "the author"} vanished without writing anything — no commits on ${labelFor(task.id)} and an untouched worktree.`,
                { _tag: "Stopped", ending: "vanished" },
                pipelineOf(task),
              ).pipe(Effect.andThen(teardown(task))),
            ),
            Match.when("Blocked", () => Effect.void),
            Match.when("Idle", () => Effect.void),
            Match.when("ReviewWaiting", () => Effect.void),
            Match.when("ReviewExpired", () => stopAgents(worker)),
            Match.when("ReviewStopped", () =>
              Option.match(wall, {
                onNone: () =>
                  record(
                    task,
                    { _tag: "Stalled", role: "review", who: `reviewer ${reviewer}` },
                    pipelineOf(task),
                  ).pipe(
                    Effect.flatMap((stopped) =>
                      stoppedAt(pipelineOf(task), task) === "park"
                        ? parkStopped(task, worker, stopped.row.park!)
                        : reviewerStopped(task, worker, stopped.reviewer),
                    ),
                  ),
                onSome: (hit) =>
                  record(task, { _tag: "Walled", role: "review" }, pipelineOf(task)).pipe(
                    Effect.andThen(stopAgents(worker)),
                    Effect.andThen(
                      tracker.log(
                        task.id,
                        `foreman: reviewer ${reviewer} stopped on ${hit.provider}'s usage wall ("${hit.text}"), which is not a failure of its rung. ${task.id} stays in review and will not be read on ${hit.provider} again.`,
                      ),
                    ),
                  ),
              }),
            ),
            Match.when("Residue", () =>
              record(task, { _tag: "Requeued" }, pipelineOf(task)).pipe(
                Effect.andThen(
                  Effect.forEach([...worker.roles.keys()], (role) => fleet.stop(worker, role), {
                    discard: true,
                  }),
                ),
              ),
            ),
            Match.when("AuthorStopped", () =>
              Option.match(wall, {
                onNone: () =>
                  stoppedAt(pipelineOf(task), task) === "park"
                    ? record(
                        task,
                        { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                        pipelineOf(task),
                      ).pipe(
                        Effect.flatMap((stopped) => parkStopped(task, worker, stopped.row.park!)),
                      )
                    : // The pane made no progress past the stall grace. Its work stays for
                      // the next author, as a vanished author's does; only an
                      // empty worktree is removed.
                      stopAgents(worker).pipe(
                        Effect.andThen(
                          current.committed.has(task.id) || holdsWork
                            ? retryAttempt(
                                task,
                                `foreman: ${kind ?? "agent"} made no progress for ${settings.stallGrace} minutes without naming an exit and left unfinished work in ${worker.directory}. Read git status and git log ${labelFor(task.id)} before you plan anything, and continue from what is there.`,
                                { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                                pipelineOf(task),
                              )
                            : retryAttempt(
                                task,
                                `foreman: ${kind ?? "agent"} stopped without finishing (status ${task.status}).`,
                                { _tag: "Stalled", role: "author", who: kind ?? "agent" },
                                pipelineOf(task),
                              ).pipe(Effect.andThen(teardown(task))),
                        ),
                        Effect.andThen(
                          fleet.notify(
                            "Task returned",
                            `${task.id} stopped with no exit — back in the queue`,
                          ),
                        ),
                      ),
                onSome: (hit) =>
                  handOffWall(
                    task,
                    worker,
                    hit,
                    walledNow,
                    pacedNow,
                    breakEndNow,
                    seats,
                    pipelineOf(task),
                  ),
              }),
            ),
            Match.exhaustive,
          );
        }).pipe(
          Effect.withSpan("foreman.settle.run"),
          Effect.catch((error) => Effect.logWarning(`settling ${task.id} failed: ${error}`)),
        ),
      { discard: true },
    );
  });

  /**
   * Puts a finished branch into the operator's checkout.
   *
   * The only code path that moves the operator's branch. No agent holds merge rights, reviewer
   * or author, so every branch passes the same clean-checkout and verification
   * gate.
   */

  return { settle };
});

const runOutcomes = Metric.counter("foreman.run.outcomes", {
  description: "Settled agent runs by their closed task phase.",
  incremental: true,
});

/** History read above a stopped agent's screen when looking for a usage wall. */
const WALL_READ_LINES = 40;

/**
 * Lines of a pane read to see whether it changed. Enough that a tool call or
 * its output moves the text, and that a screen scrolled past them does not
 * look unchanged.
 */
const PROGRESS_READ_LINES = 40;

/** The role whose pane is the task's live agent: the reviewer while one owns the task, else the author. */
const progressRole = (task: Item): AgentRole =>
  reviewedBy(task) === undefined ? "author" : "review";

/** The key of a task's live pane in the progress map. */
const paneKey = (task: Item): string => `${task.id}/${progressRole(task)}`;

/** The account a stopped author ran on, and the wall text its screen ended on. */
interface UsageWall {
  readonly provider: string;
  readonly text: string;
}

/**
 * Whether the task's last run closed on an exit wired to a block, and the
 * drawing places the task waiting there: between two blocks, with no run open.
 */
const waitsOnward = (pipeline: Pipeline, task: Item): boolean => {
  const run = task.runs.at(-1);
  if (run === undefined || run.open) return false;
  const block = pipeline.nodes.find((node) => Option.contains(run.node, node.id));
  const exit =
    block?.kind === "agent" || block?.kind === "command"
      ? block.exits.find((candidate) => Option.contains(run.ending, candidate.id))
      : undefined;
  const placement = place(pipeline, factsOf(task, pipeline));
  return (
    exit !== undefined &&
    exit.to !== QUEUE &&
    placement._tag === "At" &&
    placement.state === "waiting"
  );
};
