import { Effect, Option } from "effect";
import { Refused } from "../errors.ts";
import { Fleet, labelFor } from "../fleet.ts";
import { submissionOf } from "../lap.ts";
import { factsOf } from "../pipeline-facts.ts";
import { routeWorkspace, submissionRoute } from "../pipeline.ts";
import { protectedHoldOf } from "../protected-hold.ts";
import { Records } from "../records.ts";
import { Repository } from "../repository.ts";
import { Tracker } from "../tracker.ts";
import { liveAgents, runningPipeline } from "./placement.ts";
import { makeRunActions } from "./run-actions.ts";
import { makeReading } from "./reading.ts";

export const makeSubmit = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const repository = yield* Repository;
  const tracker = yield* Tracker;
  const { readWorld } = yield* makeReading;
  const { record } = yield* makeRunActions;

  return Effect.fn("foreman.submit")(function* (
    directory: string,
    branch: string,
    id: string | undefined,
    mode: "land" | "review",
  ) {
    if (yield* fleet.inWorker) {
      return yield* new Refused({ detail: "only the operator can submit a branch" });
    }
    const checkout = yield* repository.checkoutOf(directory);
    const { current } = yield* readWorld;
    const project = current.projects.find(
      (entry) => entry.directory === checkout && !entry.removing,
    );
    if (project === undefined) {
      return yield* new Refused({
        detail: "run submit in a checkout of a registered project that takes new work",
      });
    }
    const pipeline = runningPipeline(current.pipelines, project.name);
    if (pipeline === undefined) {
      return yield* new Refused({ detail: `${project.name} has no running pipeline` });
    }
    if (branch.startsWith("foreman/") && (id === undefined || labelFor(id) !== branch)) {
      return yield* new Refused({
        detail: "submit a branch outside the fleet, or name its own task with --task",
      });
    }
    const tip = yield* repository.tip(project.directory, branch);
    if (tip === undefined) {
      return yield* new Refused({ detail: `${branch} is not a local branch of ${project.name}` });
    }
    const existing = id === undefined ? undefined : yield* records.show(id);
    if (existing !== undefined) {
      if (existing.project !== project.name) {
        return yield* new Refused({ detail: `${existing.id} belongs to ${existing.project}` });
      }
      if (
        (existing.status !== "open" && existing.status !== "proposed") ||
        protectedHoldOf(existing.parked) !== undefined ||
        existing.runs.some((run) => run.open) ||
        current.workers.some((worker) => worker.task === existing.id && liveAgents(worker) > 0)
      ) {
        return yield* new Refused({
          detail: `${existing.id} must be open or proposed, with no active run or protected landing hold`,
        });
      }
    }
    const facts = factsOf(
      {
        status: "open",
        priority: existing?.priority ?? 2,
        parent: existing?.parent ?? Option.none(),
        labels: existing?.labels ?? [],
        charges: existing?.charges ?? [],
        runs: [],
        tip,
      },
      pipeline,
    );
    const route = submissionRoute(pipeline, facts, mode);
    const workspace = routeWorkspace(pipeline, facts);
    if (route === undefined || (workspace !== "worktree" && workspace !== "branch")) {
      return yield* new Refused({
        detail: `no branch route through the requested steps to landing in ${project.name}`,
      });
    }
    const target = route.land.onto ?? (yield* repository.checkedOut(project.directory));
    if (target === undefined || target === branch || target.startsWith("foreman/")) {
      return yield* new Refused({
        detail:
          "the route must land on a different local branch. Set the land block's target or use a linked worktree to hold the submitted branch",
      });
    }
    const targetRef = `refs/heads/${target}`;
    const base = yield* repository.forkPoint(project.directory, tip, targetRef);
    if (base === undefined || base === tip) {
      return yield* new Refused({
        detail: `${branch} must have commits beyond a common base with ${target}`,
      });
    }
    const commits = yield* repository.commitsBetween(project.directory, base, tip);
    const task =
      existing ??
      (yield* tracker
        .add({
          project: project.name,
          title: `Land ${branch}`,
          description: `Outside patch submitted from ${branch}.`,
          labels: [],
          status: "proposed",
        })
        .pipe(Effect.flatMap(records.show)));
    const taskBranch = labelFor(task.id);
    const previous = yield* repository.tip(project.directory, taskBranch);
    const submittedTip = Option.getOrUndefined(submissionOf(task)?.commit ?? Option.none());
    const replace = previous !== undefined && previous !== tip;
    if (replace && previous !== submittedTip) {
      return yield* new Refused({
        detail: `${taskBranch} holds other work. Submit that branch with --task ${task.id}`,
      });
    }
    yield* repository.submitBranch(project.directory, taskBranch, tip, target, replace);
    yield* record(
      task,
      {
        _tag: "Submitted",
        park: task.parked,
        run: {
          task: task.id,
          project: task.project,
          slice: task.title,
          mode,
          node: route.author.id,
          ending: route.exit.id,
          commit: tip,
          range: {
            forkPoint: base,
            commits: commits.map(({ commit, patchId }) =>
              patchId === undefined ? { commit } : { commit, patchId },
            ),
          },
        },
      },
      pipeline,
    );
    return task.id;
  });
});
