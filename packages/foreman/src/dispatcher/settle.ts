import { Clock, DateTime, Effect, Match, Metric, Option } from "effect";
import { Settings } from "../config.ts";
import { type PerRole, taskWalls } from "../agent-rung.ts";
import { Fleet, labelFor, type AgentRole, type Worker } from "../fleet.ts";
import {
  authorFor,
  type Seat,
  type UsageWallScope,
  seatsOnWall,
  usageWallLabel,
  usageWallScopeOf,
} from "../ladder.ts";
import { type Seats, seatOf } from "../reviewers.ts";
import { hitWall, wallTargetOf } from "../harness.ts";
import {
  countOf,
  diagnosticIntent,
  failuresOf,
  isOnboarding,
  type Item,
  Records,
  SIZE,
} from "../records.ts";
import { type Pipeline, QUEUE, isUnderReview, place } from "../pipeline.ts";
import { phaseOf } from "../task-phase.ts";
import { factsOf } from "../pipeline-facts.ts";
import { Repository } from "../repository.ts";
import { pacedSeats, walledSeats } from "../quota.ts";
import { readWallHolds } from "../wall-hold.ts";
import {
  reviewedBy,
  authoredBy,
  isRound,
  judgedAt,
  lapAuthor,
  reportedTurnEnd,
  reportedWall,
  roleAtWork,
  submissionOf,
} from "../lap.ts";
import { blockedOf, openAgentOf, stoppedAt } from "../run-step.ts";
import { Tracker } from "../tracker.ts";
import { makeAgents, runAttributes } from "./agents.ts";
import { awaitingLanding, endedAt, isBusy, isLive, runningPipeline } from "./placement.ts";
import { makeDispatch } from "./dispatch.ts";
import { makeLanding } from "./landing.ts";
import { breakEndFor, type Interpretation } from "./model.ts";
import { clockLabel } from "../format.ts";
import { heavyUnder } from "../heavy.ts";
import { readQueue, runtimeDir } from "../heavy-queue.ts";
import { makeRunActions } from "./run-actions.ts";
import { overdueQuestionsOf } from "./question-wait.ts";
import { makeWorkspaces } from "./workspaces.ts";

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
  const { land, forgetProofs, runCheck } = yield* makeLanding;
  const { record, retryAttempt, sayAttempt, parkStopped, reviewerStopped } = yield* makeRunActions;
  const { teardown, projectFor, tipOf, rangeOf } = yield* makeWorkspaces;
  const { stopAgents } = yield* makeAgents;

  /**
   * The open question task a task's park waits on, filed the first time and
   * found on every later tick. The tracker is the record: a question filed
   * before a failed step is still in it, so a retry never files a second one.
   * The marker line in its description is what ties it to the task.
   */
  const questionFor = (task: Item, question: string) =>
    Effect.gen(function* () {
      const marker = `foreman parks ${task.id}`;
      const filed = (yield* tracker.labeled(task.project, "question")).find(
        (candidate) =>
          candidate.status === "open" && candidate.description.split("\n").includes(marker),
      );
      if (filed !== undefined) return filed.id;
      return yield* tracker.add({
        project: task.project,
        title: question,
        description: `${marker}\n\n${task.id} ${task.title} is parked until this question is answered. Closing this task resumes it.`,
        labels: ["question"],
      });
    });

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
      return Effect.succeedSome({ scope: usageWallScopeOf(rung), text: reported });
    const scope = wallTargetOf(rung);
    if (scope === undefined) return Effect.succeedNone;
    return fleet.screen(worker, role, WALL_READ_LINES).pipe(
      Effect.map((screen) =>
        Option.flatMap(screen, (text) => hitWall(rung.harness, text)).pipe(
          Option.map((wallText) => ({ scope, text: wallText })),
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
      // Kept on the run, so the hold it may start on an account with no
      // readable quota (`wallHoldsOf`) can say why. A screen-read wall has no
      // text on the run otherwise.
      yield* records.recordWall(task.id, "author", wall.text);
      yield* record(task, { _tag: "Walled", role: "author" }, pipeline);
      yield* stopAgents(worker);

      // The run just closed `walled` is not in `task`, so its account is added here.
      const next = authorFor(
        seats.ladder,
        failuresOf(task),
        countOf(task, SIZE),
        new Set([
          ...taskWalls(seats, task, walled).author,
          ...seatsOnWall(seats.ladder, wall.scope).map((seat) => seat.name),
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
              : `no rung off ${usageWallLabel(wall.scope)} has room, so the task waits in the queue`
            : `every rung off ${usageWallLabel(wall.scope)} has already failed it, so it is the operator's`;
      // The run just closed may have put a hold on an account with no readable
      // quota; the log says when it ends, from the same reading the tick takes.
      const hold = (yield* readWallHolds(
        records.closedSince,
        settings.wallHold,
        seats,
        DateTime.toDate(yield* DateTime.now),
      )).find((one) => usageWallLabel(one.scope) === usageWallLabel(wall.scope));
      const holdEnd =
        hold === undefined
          ? ""
          : ` ${usageWallLabel(hold.scope)} is on break until ${clockLabel(hold.until)}, a usage wall with no readable quota.`;
      yield* tracker.log(
        task.id,
        `foreman: the author stopped on ${usageWallLabel(wall.scope)}'s usage wall ("${wall.text}"), which is not a failure of its rung. ${committed ? `Its uncommitted work is committed on ${labelFor(task.id)}.` : "It held no uncommitted work."} ${task.id} will not dispatch onto ${usageWallLabel(wall.scope)} again: ${takeover}.${holdEnd}`,
      );
    });

  /**
   * Stores the harness session id of the lap's author on its run when launch
   * did not (a harness that picks its own id), found from the live terminal.
   * A session that cannot be told is left unrecorded: the round then starts
   * fresh with the findings and the task log.
   */
  const keepSession = (task: Item, worker: Worker) =>
    Option.isSome(Option.flatMap(lapAuthor(task), (run) => run.session))
      ? Effect.void
      : fleet.sessionOf(worker, "author").pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (id) => records.recordSession(task.id, "author", id),
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              `reading the session of ${task.id}'s author failed: ${String(error)}`,
            ),
          ),
        );

  /**
   * Resolves every worker that stopped, by re-reading its task rather than
   * by interpreting anything the agent printed.
   *
   * An author handing off to review is a success, not a completion: the task
   * stays alive and the review queue picks it up next tick.
   */
  const settle = Effect.fn("foreman.settle")(function* (current: Interpretation, seats: Seats) {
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

    // Tasks the stale step below returns this tick. Later steps read the
    // reading taken before it, so they leave these alone. A review verdict
    // already named on the branch's tip settles by its own route instead: a
    // return goes back to its author with its charge, and an approval to the
    // landing, which records the conflict itself. A blocked ending settles by
    // its own route too: the task parks whatever the branch, and the blocker
    // is what the next agent would meet first.
    const overtaken = current.stale.filter(
      ({ task }) =>
        pipelineOf(task) !== undefined &&
        !judgedAt(task, task.tip) &&
        blockedOf(task, "review") === undefined &&
        blockedOf(task, "author") === undefined,
    );
    const returned = new Set(overtaken.map(({ task }) => task.id));

    // A reviewer's blocked ending decides the lap whatever its correction
    // round does: the round cannot name one, and the blocker is what its
    // author waits on. So the handoff waits only for the review pane, and a
    // round that stops or waits beside it is no stop of its own. The round
    // places the task at its author, so the task is in `working`, not `review`.
    const reviewBlocked = (task: Item) => blockedOf(task, "review") !== undefined;

    // Landing writes to the operator's checkout, so it waits for the policy
    // like every step that spends: an approved branch stays approved. The
    // plan holds only the landings the policy permits.
    yield* forgetProofs(new Set(current.lands.map(({ task }) => task.id)));
    yield* Effect.forEach(
      current.lands,
      ({ task, worker, block, pullRequest }) =>
        land(task, worker, block, pullRequest, current.policy, current.lands),
      { discard: true },
    );

    // After the landings, one at a time. A command and a proof share the
    // project's proving ground, so a command waits while the project's proving
    // fiber runs (`runCheck`).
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

    // A branch the trunk overtook while it waited for review cannot land as it
    // stands. It goes back to its author the way a landing conflict does, and
    // the next author's catch-up merges the trunk in. A reviewer still reading
    // is ended first, as the landing ends one before it records a rejection:
    // its verdict could no longer be applied, and the author takes the same
    // worktree. Nothing is stored for this: the row exists only while the
    // branch still conflicts, and the reopened task leaves review. The return
    // needs no bound of its own: an author cannot hand a conflicting branch
    // on (`exit`), so each return follows a clean handoff and a landing.
    yield* Effect.forEach(
      overtaken,
      ({ task, paths }) =>
        Effect.gen(function* () {
          yield* stopAgents(current.owned.find((entry) => entry.task.id === task.id)?.worker);
          // As the landing records it: `Conflicted` reads no drawing.
          yield* record(task, { _tag: "Conflicted" }, undefined);
          yield* tracker.log(
            task.id,
            `foreman: this branch no longer merges into ${task.project}'s trunk, because the trunk moved after the branch was cut and merging conflicts in ${paths.join(", ")}. ${submissionOf(task) === undefined ? "Returned to the queue at the same rung." : "Parked for the operator."} Merge the current trunk into ${labelFor(task.id)} and resolve those paths before anything else.`,
          );
        }),
      { discard: true },
    );

    // An agent waiting on a question past the wait, or while the fleet
    // drains, cannot answer it from its pane. Foreman files the question as
    // the blocker the park waits on, names the run `blocked-decision`, and
    // stops the pane, so the run closes and the next tick parks the task
    // (`held` in `run-step.ts`). The blocker goes in before the ending: the
    // park would clear at once without one (`docs/agent-exits.md`, "Blocked").
    // Every step can run again on a later tick: the question is found in the
    // tracker rather than filed again, and a run already named
    // `blocked-decision` only has its pane stopped.
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.forEach(
      current.owned.flatMap(({ task, worker }) => {
        const pipeline = pipelineOf(task);
        if (pipeline === undefined || returned.has(task.id) || task.status === "canceled") {
          return [];
        }
        return overdueQuestionsOf(worker, current.policy, now).flatMap(({ role, question }) => {
          const open = openAgentOf(pipeline, task, role);
          if (open === undefined) return [];
          // A correction round names no blocked ending while its reviewer is
          // still open: the reviewer decides. With no reviewer open, nobody
          // would decide, so the round names it.
          if (isRound(open.run) && task.runs.some((run) => run.role === "review" && run.open)) {
            return [];
          }
          const ending = Option.getOrUndefined(open.run.ending);
          if (ending === undefined) return [{ task, worker, pipeline, role, question, file: true }];
          // Already named: only the pane is left to end. Any other ending is the
          // agent's own, and it closes on its own once the pane is idle.
          return ending === "blocked-decision"
            ? [{ task, worker, pipeline, role, question, file: false }]
            : [];
        });
      }),
      ({ task, worker, pipeline, role, question, file }) =>
        Effect.gen(function* () {
          if (!file) return yield* stopAgents(worker);
          const project = yield* projectFor(task.project);
          const questionId = yield* questionFor(task, question);
          const edged = (yield* tracker.dependencies(task.project)).some(
            (edge) => edge.item === task.id && edge.dependsOn === questionId,
          );
          if (!edged) yield* tracker.blocks(questionId, task.id);
          const commit = project ? yield* tipOf(task, project) : undefined;
          const range =
            project && role === "author" ? yield* rangeOf(task, project, commit) : undefined;
          yield* record(
            task,
            {
              _tag: "ExitNamed",
              exit: "blocked-decision",
              commit,
              notes: Option.some(question),
              range,
              role,
            },
            pipeline,
          );
          yield* tracker.log(
            task.id,
            `foreman: ${role} waited on a question with no answer, so ${questionId} now holds ${task.id} until it is answered.`,
          );
          yield* stopAgents(worker);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`parking ${task.id} on its question failed: ${String(error)}`),
          ),
        ),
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
      [...current.review, ...current.working.filter(({ task }) => reviewBlocked(task))].filter(
        ({ task, worker }) => {
          const pipeline = pipelineOf(task);
          if (pipeline === undefined || returned.has(task.id)) return false;
          if (reviewBlocked(task)) {
            const pane = worker?.roles.get("review");
            return pane === undefined || !isBusy(pane);
          }
          return (worker === undefined || !isBusy(worker)) && endedAt(pipeline, task);
        },
      ),
      ({ task, worker }) =>
        Effect.gen(function* () {
          const role = reviewBlocked(task) ? "review" : roleAtWork(task);
          // The commits an author that named no exit wrote close with its run.
          const project = role === "author" ? yield* projectFor(task.project) : undefined;
          const range = project ? yield* rangeOf(task, project) : undefined;
          // The author's terminal ends with its run, so a round resumes its
          // harness session: the id is read while the terminal is alive.
          if (role === "author" && worker !== undefined) yield* keepSession(task, worker);
          const blocked = blockedOf(task, role);
          const { row } = yield* record(
            task,
            { _tag: "HandedOff", role, tip: task.tip, range },
            pipelineOf(task),
          );
          // A blocked run released and parked the task (`held` in
          // `run-step.ts`): its pane has nothing left to do, and nothing else
          // will end it.
          if (blocked === undefined || row.park === undefined) return;
          if (blocked.reason === "stale-brief" || blocked.reason === "environment") {
            return yield* parkStopped(task, worker, row.park);
          }
          yield* tracker.log(
            task.id,
            `foreman: ${row.park}. No attempt was counted. The park clears when the task that blocks ${task.id} closes, and the task is queued again.`,
          );
          if (blocked.reason === "decision") {
            yield* fleet.notify("Needs a decision", `${task.id} ${task.title}: ${row.park}`);
          }
          yield* stopAgents(worker);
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
    // holding its model's memory, and they are ended here. An author's
    // terminal ends with its handoff: a correction round resumes its session
    // in a terminal of its own.
    yield* Effect.forEach(
      current.owned.flatMap(({ task, worker }) => {
        const pipeline = pipelineOf(task);
        if (
          worker.owner !== "foreman" ||
          pipeline === undefined ||
          returned.has(task.id) ||
          !waitsOnward(pipeline, task)
        ) {
          return [];
        }
        const spent = [...worker.roles].flatMap(([role, pane]) => (isLive(pane) ? [role] : []));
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

    // A correction round's author ends with its run while the reviewer's run is
    // still open, so the task waits at no block and the sweep above never sees
    // it. Its terminal is spent: a further round starts a new one.
    yield* Effect.forEach(
      current.owned.filter(({ task, worker }) => {
        const pane = worker.roles.get("author");
        return (
          worker.owner === "foreman" &&
          pane !== undefined &&
          pane.state === "settled" &&
          openAgentOf(pipelineOf(task), task, "review") !== undefined &&
          openAgentOf(pipelineOf(task), task, "author") === undefined
        );
      }),
      ({ worker }) =>
        fleet
          .stop(worker, "author")
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `ending the spent author of ${worker.task} failed: ${String(error)}`,
              ),
            ),
          ),
      { discard: true },
    );

    yield* Effect.forEach(
      current.owned.filter(
        ({ task, worker }) =>
          worker.owner === "foreman" &&
          pipelineOf(task) !== undefined &&
          !returned.has(task.id) &&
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

    const runSeatOf = (task: Item, role: AgentRole) => {
      const ran = role === "review" ? reviewedBy(task) : authoredBy(task);
      return ran === undefined ? undefined : seatOf(seats, { role, rung: Option.some(ran) });
    };

    yield* Effect.forEach(
      current.owned.filter(({ task, worker }) => {
        // A hand worker is never settled: its turn ending is not the end of the task.
        if (worker.owner !== "foreman" || returned.has(task.id) || reviewBlocked(task)) {
          return false;
        }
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
          // A working pane is busy for every harness: hc takes working/idle
          // from the agent's own terminal codes, so background work after a
          // turn-end report keeps the agent out of the stall state.
          (worker.state !== "working" || task.status === "canceled")
        );
      }),
      ({ task, worker, kind }) =>
        Effect.gen(function* () {
          const atWork = roleAtWork(task);
          // The reviewer matters to the phase only while it is the agent at
          // work: during a correction round the author is judged as an author.
          const reviewer = atWork === "review" ? reviewedBy(task) : undefined;
          // The rung that actually ran, which is what an outcome is about —
          // the reviewer where one owns the pane, else the author.
          const role = atWork;
          const rung = runSeatOf(task, role);
          // Stalled: the pane is idle, and so it has been for the grace. A
          // harness with turn hooks adds its own clock: the reported turn end
          // must be past the grace too, because its `Stop` fires while
          // background work runs. A turn that ended with no report (an
          // interrupt fires no hook) falls back to the pane's idle time.
          const turnEnded = reportedTurnEnd(task, atWork);
          const stalled =
            worker.state === "settled" &&
            (reportedWall(task, atWork) !== undefined ||
              ((worker.since === undefined || worker.since <= stallCutoff) &&
                (turnEnded === undefined || turnEnded.getTime() <= stallCutoff) &&
                !heavyUnder(heavyFolders, worker.directory)));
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
            underReview: at !== undefined && isUnderReview(at),
            stalled,
          });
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
                    `foreman: reviewer ${reviewer} sent ${task.id} back with findings. ${submissionOf(task) === undefined ? "Returned to the queue." : "Parked for the operator."} Read the review notes above and continue from ${labelFor(task.id)}.`,
                  ),
                ),
                Effect.andThen(stopAgents(worker)),
                Effect.andThen(
                  fleet.notify(
                    "Review returned",
                    `${task.id} was sent back by ${reviewer}${submissionOf(task) === undefined ? ", one rung up for its next author" : ", and parked for the operator"}`,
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
                  ).pipe(
                    // A round's author vanishes while the reviewer's pane lives.
                    Effect.andThen(stopAgents(worker)),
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
              ).pipe(Effect.andThen(stopAgents(worker)), Effect.andThen(teardown(task))),
            ),
            Match.when("Blocked", () => Effect.void),
            Match.when("Idle", () => Effect.void),
            Match.when("ReviewWaiting", () => Effect.void),
            Match.when("ReviewStopped", () =>
              Option.match(wall, {
                onNone: () =>
                  record(
                    task,
                    { _tag: "Stalled", role: "review", who: `reviewer ${reviewer}` },
                    pipelineOf(task),
                  ).pipe(
                    Effect.flatMap((stopped) =>
                      stoppedAt(pipelineOf(task), task, "review") === "park"
                        ? parkStopped(task, worker, stopped.row.park!)
                        : reviewerStopped(task, worker, stopped.reviewer),
                    ),
                  ),
                onSome: (hit) =>
                  // The text stays on the run, so a hold the wall starts can say why.
                  records
                    .recordWall(task.id, "review", hit.text)
                    .pipe(
                      Effect.andThen(
                        record(task, { _tag: "Walled", role: "review" }, pipelineOf(task)),
                      ),
                      Effect.andThen(stopAgents(worker)),
                      Effect.andThen(
                        tracker.log(
                          task.id,
                          `foreman: reviewer ${reviewer} stopped on ${usageWallLabel(hit.scope)}'s usage wall ("${hit.text}"), which is not a failure of its rung. ${task.id} stays in review and will not be read on ${usageWallLabel(hit.scope)} again.`,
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
                  record(
                    task,
                    {
                      _tag: "Stalled",
                      role: "author",
                      who: kind ?? "agent",
                      conflicts: current.conflicting.get(task.id)?.paths,
                    },
                    pipelineOf(task),
                  ).pipe(
                    Effect.flatMap((stopped) =>
                      stopped.row.park !== undefined
                        ? parkStopped(task, worker, stopped.row.park)
                        : // The pane sat idle past the stall grace. Its work stays for
                          // the next author, as a vanished author's does; only an
                          // empty worktree is removed.
                          stopAgents(worker).pipe(
                            Effect.andThen(
                              current.committed.has(task.id) || holdsWork
                                ? sayAttempt(
                                    task,
                                    `foreman: ${kind ?? "agent"} sat idle for ${settings.stallGrace} minutes without naming an exit and left unfinished work in ${worker.directory}. Read git status and git log ${labelFor(task.id)} before you plan anything, and continue from what is there.`,
                                    stopped,
                                  )
                                : sayAttempt(
                                    task,
                                    `foreman: ${kind ?? "agent"} stopped without finishing (status ${task.status}).`,
                                    stopped,
                                  ).pipe(Effect.andThen(teardown(task))),
                            ),
                            Effect.andThen(
                              fleet.notify(
                                "Task returned",
                                `${task.id} stopped with no exit — back in the queue`,
                              ),
                            ),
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

/** The scope a stopped agent ran into, and the wall text its screen ended on. */
interface UsageWall {
  readonly scope: UsageWallScope;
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
