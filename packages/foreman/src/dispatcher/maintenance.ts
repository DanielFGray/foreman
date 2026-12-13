import { dirname } from "node:path";
import { DateTime, Effect, Option } from "effect";
import { Settings } from "../config.ts";
import { type Schedule, schedulesOf } from "../policy.ts";
import { Prompts } from "../prompt.ts";
import { Records, scheduleLabel, VERIFY_REQUEST_LABEL } from "../records.ts";
import { Paths, worktreeIn } from "../paths.ts";
import { Repository } from "../repository.ts";
import { Tracker } from "../tracker.ts";
import { authoredBy, reviewedBy } from "../lap.ts";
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
   * Removes the worktrees of closed tasks that no branch names: one left
   * detached has no ref for the branch sweep to find it by, so its folder
   * under the checkouts directory is the only handle.
   */
  const tidyDetached = (project: Interpretation["projects"][number]) =>
    Effect.gen(function* () {
      const folder = dirname(worktreeIn(paths.checkouts, project.name, "any"));
      const stray = yield* repository.detachedWorktrees(project.directory, folder);
      yield* Effect.forEach(
        stray,
        (path) =>
          closedNow(path.slice(folder.length + 1)).pipe(
            Effect.flatMap((closed) =>
              closed ? repository.removeIfSpent(project.directory, path) : Effect.succeed(false),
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

  const tidy = (current: Interpretation) =>
    Effect.gen(function* () {
      yield* Effect.forEach(current.projects, tidyDetached, { discard: true });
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
  const fileOne = (project: string, schedule: Schedule) =>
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
   * Fires every schedule of every open project the reading covers, after
   * settle. A paused project takes no step, schedules included.
   *
   * An intention is not work, and a schedule is the operator's intention to
   * repeat a pattern: it files, and the filed task then waits for the author
   * gate like any task. Nothing is held in memory between ticks, so a restart
   * fires from the same world the last tick did.
   */
  const fire = Effect.fn("foreman.fire")(function* (current: Interpretation) {
    const { policy } = current;
    yield* Effect.forEach(
      current.projects.filter((project) => !policy.projects[project.name]?.paused),
      (project) =>
        Effect.forEach(schedulesOf(policy, project.name), (schedule) =>
          fileOne(project.name, schedule).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `the ${schedule.name} schedule of ${project.name} did not file: ${error}`,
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
