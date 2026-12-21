import { dirname } from "node:path";
import { DateTime, Effect, FileSystem, Option } from "effect";
import { store } from "tasks";
import { Settings } from "../config.ts";
import { runtimeDir, runCaptured, withHeavySlot } from "../heavy-queue.ts";
import { recordHeavyRun } from "../heavy-records.ts";
import { readPolicy } from "../policy-file.ts";
import { type FilingSchedule, isRunSchedule, type RunSchedule, schedulesOf } from "../policy.ts";
import { Prompts } from "../prompt.ts";
import { failureLabel, Records, scheduleLabel, VERIFY_REQUEST_LABEL } from "../records.ts";
import { failureSignature, type FailureSignature } from "../schedule-failure.ts";
import { firingDue, type FiringRow } from "../schedule-firing.ts";
import {
  endFiring,
  recentFirings,
  reportFiling,
  startFiring,
  unreportedFirings,
} from "../schedule-records.ts";
import { slotAtOrBefore } from "../cron-time.ts";
import { outputTail } from "../output-tail.ts";
import { legacyWorktreeFolder, Paths, scratchIn, worktreeFolderIn } from "../paths.ts";
import { taskOfWorktreeName } from "../fleet.ts";
import { Repository } from "../repository.ts";
import { Tracker } from "../tracker.ts";
import { authoredBy, reviewedBy } from "../lap.ts";
import { DispatcherState } from "./state.ts";
import { recoverable } from "./fleet-state.ts";
import { roleOf } from "tasks";
import { type Interpretation } from "./model.ts";
import { makeWorkspaces } from "./workspaces.ts";

const VERIFY_REQUEST = `Foreman checks a project with the project's own \`scripts/verify\`, and has none here, so it lands branches on git's exit code alone.

Write \`scripts/verify\`, an executable script that exits non-zero when the project is broken. It runs the project's own typecheck, lint and tests, whatever its language and tools are, and runs each check once. Use the commands the project already documents or runs in CI; add no new tooling. Run it once on a clean checkout to prove that it passes.`;

/**
 * The housekeeping passes a tick runs after settle.
 *
 * None of them starts work: they delete a merged branch nothing points at,
 * return a stale claim, put a done branch back in front of a reviewer, and
 * file the tasks an operator's schedule has reached. They run only while the
 * fleet is running, because stopping the fleet must hold the world still.
 */
export const makeMaintenance = Effect.gen(function* () {
  const settings = yield* Settings;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const prompts = yield* Prompts;
  const paths = yield* Paths;
  const fs = yield* FileSystem.FileSystem;
  const { platform } = yield* DispatcherState;
  const { teardown } = yield* makeWorkspaces;

  /**
   * Deletes the branches whose work the projects already have and no task
   * still refers to.
   *
   * A sweep rather than a step inside landing, because a merge is not the
   * only way a branch arrives in the checkout — you land one by hand and the
   * ref should go the same way. It runs every tick against the world as it
   * is, so nothing has to remember what it merged.
   *
   * What it may not sweep is a branch some task is still in the middle of,
   * because that ref is the only proof the task's author committed anything.
   * Delete it while the task is still in review and the next tick reads a
   * task with no branch, concludes nothing was written, and sends finished
   * work back to the queue.
   *
   * The reading that chose each branch spans several store and git reads
   * taken at different moments, so a dispatch from another process can land
   * between them and leave a live task's brand-new branch (empty, hence
   * "merged") in none of the lists. The store is therefore asked again at
   * delete time: only a task that is closed or gone loses its branch.
   */
  const closedNow = (task: string) =>
    records.lookup(task).pipe(
      Effect.map(
        Option.match({
          onNone: () => true,
          onSome: (item) => item.status === "done" || item.status === "canceled",
        }),
      ),
    );

  /**
   * Whether the task a worktree folder in the shared folder belongs to is
   * closed. The folder name is a branch slug, which is not reversible (an
   * issue id's `#` became `-`), so the task is any id that slugs to it. Only a
   * known, closed task counts: a name no task owns is another tool's worktree.
   */
  const closedSlug = (project: string) => (name: string) =>
    Effect.gen(function* () {
      const suffix = taskOfWorktreeName(name);
      if (suffix === undefined) return false;
      const issue = suffix.startsWith(`${project}-`)
        ? `${project}#${suffix.slice(project.length + 1)}`
        : suffix;
      const found = yield* Effect.forEach(issue === suffix ? [suffix] : [suffix, issue], (id) =>
        records.lookup(id),
      );
      const items = found.flatMap((one) => (Option.isSome(one) ? [one.value] : []));
      return (
        items.length > 0 &&
        items.every((item) => item.status === "done" || item.status === "canceled")
      );
    });

  /**
   * Removes the worktrees of closed tasks that no branch names: one left
   * detached has no ref for the branch sweep to find it by, so its path is the
   * only handle. It looks in the shared worktrees folder, where only a
   * `foreman-<task>` name is foreman's, and in the folder earlier worktrees
   * were made in.
   */
  const tidyDetached = (project: Interpretation["projects"][number]) =>
    Effect.gen(function* () {
      const folders = [
        {
          folder: worktreeFolderIn(paths.worktrees, project.directory),
          closed: closedSlug(project.name),
        },
        {
          folder: legacyWorktreeFolder(paths.checkouts, project.name),
          closed: closedNow,
        },
      ];
      const stray = (yield* Effect.forEach(folders, ({ folder, closed }) =>
        repository
          .detachedWorktrees(project.directory, folder)
          .pipe(
            Effect.map((found) =>
              found.map((path) => ({ path, closed: closed(path.slice(folder.length + 1)) })),
            ),
          ),
      )).flat();
      yield* Effect.forEach(
        stray,
        ({ path, closed }) =>
          closed.pipe(
            Effect.flatMap((isClosed) =>
              isClosed ? repository.removeIfSpent(project.directory, path) : Effect.succeed(false),
            ),
            Effect.flatMap((removed) =>
              removed
                ? Effect.logInfo(`removed detached worktree ${path} in ${project.name}`)
                : Effect.void,
            ),
            Effect.catch((error) =>
              Effect.logWarning(`removing worktree ${path} in ${project.name} failed: ${error}`),
            ),
          ),
        { discard: true },
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`reading worktrees of ${project.name} failed: ${error}`),
      ),
    );

  /**
   * Deletes the temp folders of closed tasks. Closing a workspace deletes its
   * folder; this catches the ones a crash or a hand repair left behind.
   */
  const tidyScratch = Effect.gen(function* () {
    const folder = dirname(scratchIn(paths.checkouts, "any"));
    const tasks = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      tasks,
      (task) =>
        closedNow(task).pipe(
          Effect.flatMap((closed) =>
            closed
              ? fs.remove(scratchIn(paths.checkouts, task), { recursive: true, force: true })
              : Effect.void,
          ),
          Effect.catch((error) =>
            Effect.logWarning(`removing the temp folder of ${task} failed: ${error}`),
          ),
        ),
      { discard: true },
    );
  });

  const tidy = (current: Interpretation) =>
    Effect.gen(function* () {
      yield* Effect.forEach(current.projects, tidyDetached, { discard: true });
      yield* tidyScratch;
      yield* Effect.forEach(
        current.prunable,
        (entry) =>
          closedNow(entry.task).pipe(
            Effect.flatMap((closed) =>
              closed ? repository.remove(entry.directory, entry.branch) : Effect.succeed(false),
            ),
            Effect.flatMap((deleted) =>
              deleted
                ? // Named rather than counted. A branch foreman deleted is the
                  // one thing about a prune anyone ever goes looking for
                  // afterwards, and there are only ever a handful in a tick.
                  Effect.logInfo(`pruned ${entry.branch} in ${entry.project}`)
                : Effect.void,
            ),
            Effect.catch((error) =>
              Effect.logWarning(`pruning ${entry.branch} in ${entry.project} failed: ${error}`),
            ),
          ),
        { discard: true },
      );
    });

  /**
   * Returns claims that nobody is working on any more.
   *
   * Only a claim foreman's own agent made, which its author run records,
   * and only once no agent of the task is live and it has gone stale. A
   * claim made by hand or by another session is that person's to give up:
   * foreman cannot tell an abandoned one from one whose owner is away.
   */
  const reclaim = (current: Interpretation) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const cutoff = DateTime.subtract(now, { hours: settings.staleAfter });
      // A task before an idle block waits for the operator to wire it, and
      // keeps its claim and workspace until it can go on.
      const idle = new Set(
        current.placed.flatMap(({ task, placement }) =>
          placement._tag === "Idle" ? [task.id] : [],
        ),
      );

      yield* Effect.forEach(
        [
          ...current.working.filter(({ task }) => authoredBy(task) !== undefined),
          ...current.review.filter(({ task }) => reviewedBy(task) !== undefined),
        ].filter(
          ({ task, worker }) =>
            !idle.has(task.id) &&
            (worker === undefined || (worker.owner === "foreman" && worker.state === "gone")) &&
            DateTime.isLessThan(DateTime.fromDateUnsafe(task.lastActivityAt), cutoff),
        ),
        ({ task, worker }) =>
          Effect.gen(function* () {
            yield* tracker.log(
              task.id,
              `foreman: claim released — no activity since ${task.lastActivityAt.toISOString()}.`,
            );
            yield* records.release(task.id);
            // Only a workspace that still exists is taken down. A worker
            // whose workspace already closed leaves its worktree behind on
            // purpose: it may hold the interrupted agent's edits, and the
            // next author opens onto them.
            if (worker) yield* teardown(task);
            yield* Effect.logInfo(`reclaimed ${task.id} (${task.project})`);
          }).pipe(
            Effect.catch((error) => Effect.logWarning(`reclaiming ${task.id} failed: ${error}`)),
          ),
        { discard: true },
      );
    });

  /**
   * Puts the longest-waiting recoverable branch back in front of a reviewer.
   *
   * Everything else foreman does about a branch is reached through its task,
   * and these are branches with no task in the pipeline. Nothing
   * will pick them up, so nothing will pick them up next tick either: without
   * this they wait on an operator noticing a row, which is the manual step
   * this exists to delete.
   *
   * One per tick, oldest first, so the list works itself off in the order the
   * work was abandoned and never arrives as a burst of reviewers. It needs no
   * counter to do that: submitting the oldest is what makes the next tick see
   * a different oldest, and a tick that finds none does nothing.
   *
   * `submit`, not a dispatch. The review pass already orders reviews ahead of
   * new work and picks the rung off the ladder, and recovered work has no
   * claim to jump that. It runs while draining for the same reason the review
   * pass does: this is the pipeline emptying itself, not taking work on.
   */
  const recover = (current: Interpretation) =>
    Effect.gen(function* () {
      const oldest = current.unreviewed.find(recoverable);
      if (!oldest) return;
      yield* tracker.claim(oldest.task);
      yield* tracker.log(
        oldest.task,
        `foreman: ${oldest.task} is done, but ${oldest.branch} still holds commits ${oldest.project} never took, so the landing never completed. Nothing in the pipeline reaches a done task, so it is claimed again for its step to decide whether the work is worth landing.`,
      );
      yield* Effect.logInfo(`recovered ${oldest.task} (${oldest.project}) for review`);
    }).pipe(Effect.catch((error) => Effect.logWarning(`recovering a branch failed: ${error}`)));

  /**
   * Files the task one schedule has fired for, or does nothing when its
   * cadence has not reached its count.
   *
   * The window opens at the creation of the newest task the schedule filed,
   * or at the start of time, and the count is the landed work since then: the
   * tasks whose author run closed landed, excluding the schedule's own
   * filings, which are the cadence's bookkeeping rather than its work. When
   * the count reaches the cadence's `landed` and no filing is still open, one
   * task is filed with the rendered title and instructions, and waits for the
   * author gate like any task.
   */
  const fileOne = (project: string, schedule: FilingSchedule) =>
    Effect.gen(function* () {
      const filed = yield* tracker.labeled(project, scheduleLabel(schedule.name));
      const since = filed.reduce<Date>(
        (latest, task) => (task.createdAt.getTime() > latest.getTime() ? task.createdAt : latest),
        new Date(0),
      );
      const closed = yield* records.closedSince(since);
      const landed = new Set<string>();
      for (const run of closed) {
        if (run.project !== project) continue;
        if (roleOf(run.work) !== "author") continue;
        const outcome = Option.getOrUndefined(run.outcome);
        if (outcome !== "committed" && outcome !== "answered") continue;
        if (filed.some((task) => task.id === run.task)) continue;
        landed.add(run.task);
      }
      const waiting = filed.some((task) => task.status === "open" || task.status === "in_progress");
      if (landed.size < schedule.every.landed || waiting) return;
      const title = yield* prompts.fill(schedule.title, { project, since: since.toISOString() });
      const description = yield* prompts.template(schedule.template, {
        project,
        since: since.toISOString(),
      });
      const id = yield* tracker.add({
        project,
        title,
        description,
        labels: [...(schedule.labels ?? []), scheduleLabel(schedule.name)],
      });
      yield* Effect.logInfo(`schedule ${schedule.name} filed ${id} for ${project}`);
    });

  /**
   * Files the failure task a failed firing owes, or logs on the open task the
   * same failure already owns. The task's label carries the signature, which
   * is what the next failed firing reads; the log carries the output.
   */
  const fileFailure = (
    project: Interpretation["projects"][number],
    schedule: RunSchedule,
    signature: FailureSignature,
    output: string,
  ) =>
    Effect.gen(function* () {
      const label = failureLabel(`${signature.exit}:${signature.key}`);
      const filed = yield* tracker.labeled(project.name, scheduleLabel(schedule.name));
      const open = filed.filter((task) => task.status !== "done" && task.status !== "canceled");
      const same = open.find((task) => task.labels.includes(label));
      if (same !== undefined) {
        yield* tracker.log(
          same.id,
          `foreman: the ${schedule.name} schedule failed the same way again (exit ${signature.exit}, signature ${signature.exit}:${signature.key}) at ${new Date().toISOString()}.\n\n${outputTail(output)}`,
        );
        yield* Effect.logInfo(
          `schedule ${schedule.name} of ${project.name} failed again as ${scheduleLabel(schedule.name)} task ${same.id}`,
        );
        return same;
      }
      const detail =
        signature.detail === undefined
          ? "the output named no failing case, so the signature is the output's hash"
          : `the first failing case is ${signature.detail}`;
      const title =
        signature.detail === undefined
          ? `schedule ${schedule.name} failed (exit ${signature.exit})`
          : `schedule ${schedule.name} failed: ${signature.detail}`.slice(0, 120);
      const id = yield* tracker.add({
        project: project.name,
        title,
        description: [
          `The \`${schedule.name}\` schedule of ${project.name} runs \`sh -c "${schedule.command}"\` in ${project.directory} through the heavy queue, and its firing at the \`${schedule.every.cron}\` slot failed (exit ${signature.exit}). ${detail}.`,
          "",
          `The next firing that fails the same way (signature \`${signature.exit}:${signature.key}\`) logs on this task instead of filing another one; a different failure files its own task.`,
          "",
          "The run's output:",
          "```",
          outputTail(output),
          "```",
        ].join("\n"),
        labels: [scheduleLabel(schedule.name), label, ...(schedule.labels ?? [])],
      });
      return { id };
    });

  /**
   * Files or logs the failure task each recorded firing still owes, without
   * running the command again: the outcome is in the row, and only the report
   * was lost — a tracker that refused the filing, or a task write the store
   * refused after it. `fileFailure` finds the task a recovered report belongs
   * on the same way a fresh failure does, so a report that lands late either
   * files its own task or logs on the one the same failure already filed.
   */
  const reportOwed = (project: Interpretation["projects"][number], schedule: RunSchedule) =>
    Effect.gen(function* () {
      const owed = yield* unreportedFirings(project.name, schedule.name).pipe(
        Effect.provide(store),
      );
      const failed = owed.filter(
        (row): row is FiringRow & { exitCode: number; signature: string } =>
          row.exitCode !== null && row.signature !== null,
      );
      for (const row of failed) {
        const filed = yield* fileFailure(
          project,
          schedule,
          {
            exit: row.exitCode,
            key: row.signature,
            detail: row.detail ?? undefined,
          },
          row.output ?? "",
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `the ${schedule.name} schedule of ${project.name} failed and its task did not file: ${error}`,
            ).pipe(Effect.as(undefined)),
          ),
        );
        if (filed !== undefined) {
          yield* reportFiling(row.id, filed.id).pipe(
            Effect.provide(store),
            Effect.catch((error) =>
              Effect.logWarning(
                `recording the ${schedule.name} schedule's report on the firing failed: ${error}`,
              ),
            ),
          );
        }
      }
    });

  /**
   * Runs the command one clock schedule's firing owes, through the machine's
   * heavy queue, in the project's checkout.
   *
   * The ledger (`schedule_firings`) decides whether this tick owes a firing:
   * the latest cron slot the expression names at or before now, covered by a
   * recorded row, needs nothing; anything else is a slot to fire, a missed
   * night included, once, for its latest slot. A slot before the cadence's
   * `from` is not the schedule's, so a new schedule waits for its next slot
   * instead of running a past one at once. An unfinished claim
   * never holds (`firingDue` in `src/schedule-firing.ts`): the outcome write
   * is the only cover, so a claim whose write failed or whose process died
   * runs once more, at-least-once.
   *
   * A passing firing files nothing. A failing one signs its output
   * (`failureSignature`) and finds the schedule's failure task: an open task
   * labeled `schedule:<name>` carrying the same `failure:` signature logs the
   * run and moves on; any other failure files one task with the signature on
   * it, so the same failing command keeps one task and a changed failure
   * opens a new one. The outcome is recorded before the report is filed, so
   * a tracker that refuses the filing costs the report, never the slot; the
   * row keeps what the report needs and the next tick files it.
   */
  const runOne = (project: Interpretation["projects"][number], schedule: RunSchedule) =>
    Effect.gen(function* () {
      yield* reportOwed(project, schedule);
      const now = yield* DateTime.now;
      const slot = slotAtOrBefore(schedule.every.cron, new Date(DateTime.toEpochMillis(now)));
      if (slot === undefined) {
        // The expression names no minute on any calendar, so it is never due;
        // this is logged once per tick, not once per minute of scanning.
        return yield* Effect.logWarning(
          `the ${schedule.name} schedule of ${project.name} has no cron slot: ${schedule.every.cron}`,
        );
      }
      const rows = yield* recentFirings(project.name, schedule.name).pipe(Effect.provide(store));
      if (!firingDue(rows, slot, schedule.every.from)) return;
      const id = yield* startFiring({
        project: project.name,
        schedule: schedule.name,
        slot: slot.toISOString(),
        pid: process.pid,
      }).pipe(Effect.provide(store));
      const argv = ["sh", "-c", schedule.command];
      const result = yield* withHeavySlot(
        {
          argv,
          cwd: project.directory,
          label: `schedule ${schedule.name}`,
          runtime: runtimeDir(),
          slots: readPolicy(paths.policy).pipe(
            Effect.map(({ policy }) => policy.heavy.slots),
            Effect.provideContext(platform),
            Effect.orElseSucceed(() => 1),
          ),
          say: (text) => void Effect.runFork(Effect.logInfo(`${project.name}: ${text}`)),
          record: (row) => recordHeavyRun(row).pipe(Effect.provide(store)),
        },
        (launch) => runCaptured(launch.wrap(argv), project.directory, launch.env),
        (ran) => ran.code,
      ).pipe(
        // A run that never started (the queue refused, the shell is missing)
        // is a failed firing, not a lost one: its record and its task are how
        // the operator finds out.
        Effect.catch((error) => Effect.succeed({ code: 1, output: String(error) })),
      );
      if (result.code === 0) {
        yield* Effect.logInfo(`schedule ${schedule.name} of ${project.name} ran and passed`);
        // The outcome write is the slot's cover. A store that refuses it
        // leaves the row unconfirmed, and the next tick runs the command
        // once more — at-least-once, like a process that died mid-run.
        return yield* endFiring(id, { exitCode: 0 }).pipe(
          Effect.provide(store),
          Effect.catch((error) =>
            Effect.logWarning(
              `recording the ${schedule.name} firing of ${project.name} failed, so the next tick will run it again: ${error}`,
            ),
          ),
        );
      }
      yield* Effect.logWarning(
        `schedule ${schedule.name} of ${project.name} failed (exit ${result.code})`,
      );
      const signature = failureSignature(result.code, result.output);
      // The outcome first: the row is what covers the slot and what a later
      // tick files the report from, so a refused write here leaves the row
      // unconfirmed and the command runs again rather than the failure
      // being reported from a record the store never took.
      const recorded = yield* endFiring(id, {
        exitCode: result.code,
        signature: signature.key,
        detail: signature.detail,
        output: outputTail(result.output),
      }).pipe(
        Effect.provide(store),
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning(
            `recording the ${schedule.name} firing of ${project.name} failed, so the next tick will run it again: ${error}`,
          ).pipe(Effect.as(false)),
        ),
      );
      if (!recorded) return;
      const filed = yield* fileFailure(project, schedule, signature, result.output).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            `the ${schedule.name} schedule of ${project.name} failed and its task did not file: ${error}`,
          ).pipe(Effect.as(undefined)),
        ),
      );
      if (filed !== undefined) {
        yield* reportFiling(id, filed.id).pipe(
          Effect.provide(store),
          Effect.catch((error) =>
            Effect.logWarning(
              `recording the ${schedule.name} schedule's report on the firing failed: ${error}`,
            ),
          ),
        );
      }
    });

  /**
   * Fires every schedule of every open project the reading covers, after
   * settle. A paused project takes no step, schedules included.
   *
   * An intention is not work, and a schedule is the operator's intention to
   * repeat a pattern: a filing schedule files, and the filed task then waits
   * for the author gate like any task; a command schedule runs, through the
   * heavy queue. Nothing but the command schedule's ledger is held between
   * ticks, so a restart fires from the same world the last tick did.
   */
  const fire = Effect.fn("foreman.fire")(function* (current: Interpretation) {
    const { policy } = current;
    yield* Effect.forEach(
      current.projects.filter((project) => !policy.projects[project.name]?.paused),
      (project) =>
        Effect.forEach(schedulesOf(policy, project.name), (schedule) =>
          Effect.gen(function* () {
            if (isRunSchedule(schedule)) yield* runOne(project, schedule);
            else yield* fileOne(project.name, schedule);
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `the ${schedule.name} schedule of ${project.name} did not fire: ${error}`,
              ),
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );
  });

  /**
   * Asks a project with no `scripts/verify` for one, by filing a task in it.
   *
   * Foreman knows nothing of a project's test tools: its heavy run, and the
   * check it runs before and after a landing, is the project's own script.
   * A project without one lands on git's exit code alone, so the task asks the
   * project's agents to write it from the project's own typecheck, lint and
   * tests. It is filed once: a task with the label in any status, closed or
   * canceled included, means the project was asked, so a refusal is not nagged.
   */
  const requestVerify = (project: Interpretation["projects"][number]) =>
    Effect.gen(function* () {
      if (project.verify !== undefined) return;
      const asked = yield* tracker.labeled(project.name, VERIFY_REQUEST_LABEL);
      if (asked.length > 0) return;
      const id = yield* tracker.add({
        project: project.name,
        title: "Write scripts/verify",
        description: VERIFY_REQUEST,
        labels: [VERIFY_REQUEST_LABEL],
      });
      yield* Effect.logInfo(`${project.name} keeps no scripts/verify; filed ${id} to ask for one`);
    });

  /** Runs `requestVerify` for every open project of the reading, after settle. */
  const requestVerifies = Effect.fn("foreman.requestVerifies")(function* (current: Interpretation) {
    yield* Effect.forEach(
      current.projects.filter(
        (project) => !project.removing && !current.policy.projects[project.name]?.paused,
      ),
      (project) =>
        requestVerify(project).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`asking ${project.name} for a scripts/verify failed: ${error}`),
          ),
        ),
      { concurrency: "unbounded" },
    );
  });

  return { tidy, reclaim, recover, fire, requestVerifies };
});
