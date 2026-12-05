import { DateTime, Effect, Option, SubscriptionRef } from "effect";
import { directBase } from "../lap.ts";
import { Fleet, labelFor, taskOf, type Worker } from "../fleet.ts";
import { directoryFor } from "../paths.ts";
import { type AgentNode, type Pipeline, targetsOf } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { Prompts } from "../prompt.ts";
import { openCheckouts, type Project, projectSet } from "../projects.ts";
import { type Item, Records } from "../records.ts";
import { missingTarget, Repository, wrongBranch } from "../repository.ts";
import { RepositoryError } from "../errors.ts";
import { Refused } from "../errors.ts";
import { Tracker } from "../tracker.ts";
import { isBusy, newWorkspace, runningPipeline, targetOf, workspaceOf } from "./placement.ts";
import type { Held } from "./model.ts";
import { DispatcherState } from "./state.ts";

/**
 * Projects, git refs and the worktrees a task works in.
 *
 * Everything here asks the world where a task stands: the reading's projects,
 * the branch it was cut from, the commit it lands on, and the workspace its
 * route gives it. Nothing here decides what to do next; the passes do.
 */
export const makeWorkspaces = Effect.gen(function* () {
  const fleet = yield* Fleet;
  const records = yield* Records;
  const tracker = yield* Tracker;
  const repository = yield* Repository;
  const prompts = yield* Prompts;
  const state = (yield* DispatcherState).fleet;

    /** The workspace the task's route gives it, from the published reading. */
    /** The pipeline the task's project runs now, if it runs one. */
    const drawingOf = (task: Item) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(({ pipelines }) => runningPipeline(pipelines, task.project)),
      );

    const routeOf = (task: Item) =>
      SubscriptionRef.get(state).pipe(Effect.map(({ pipelines }) => workspaceOf(pipelines, task)));

    /**
     * The commit the task's work stands at now: its branch's tip, or the
     * checkout's HEAD for a task on the operator's own branch.
     */
    const tipOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        return (yield* routeOf(task)) === "none"
          ? yield* repository.head(project.directory)
          : yield* repository.tip(project.directory, labelFor(task.id));
      });

    /**
     * The commit the task's work started from: its branch's fork point, or
     * the first direct author's base, since direct work has no undo.
     */
    const baseOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        return (yield* routeOf(task)) === "none"
          ? directBase(task)
          : yield* repository.base(project.directory, labelFor(task.id));
      });

    /**
     * The commit an author's work starts from, which its prompt names as
     * `{{ base }}`: the task's base, or, before there is one, where a first
     * run starts: the tip of the branch its route lands on, else the
     * checkout's HEAD.
     */
    const authorBaseOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        const base = yield* baseOf(task, project);
        if (base !== undefined) return base;
        const onto = yield* targetOfTask(task);
        if (onto === undefined) return yield* repository.head(project.directory);
        const tip = yield* repository.tip(project.directory, onto);
        if (tip === undefined) {
          return yield* new RepositoryError({
            directory: project.directory,
            detail: missingTarget(onto),
          });
        }
        return tip;
      });

    /**
     * The branch the task's work lands on, which its prompt names as trunk:
     * the one its branch records (`Repository.trunkBranch`), or, before the
     * branch is cut and for a direct task, which has none, the one its route
     * names, else the branch the checkout has out.
     */
    const trunkNameOf = (task: Item, project: Project) =>
      Effect.gen(function* () {
        const branch = labelFor(task.id);
        if ((yield* repository.tip(project.directory, branch)) !== undefined) {
          return yield* repository.trunkBranch(project.directory, branch);
        }
        const onto = yield* targetOfTask(task);
        if (onto !== undefined) return onto;
        const head = yield* repository.checkedOut(project.directory);
        if (head === undefined) {
          return yield* new RepositoryError({
            directory: project.directory,
            detail: "the checkout has no branch out",
          });
        }
        return head;
      });

    /** The branch the task's route lands on, when its lands name one. */
    const targetOfTask = (task: Item) =>
      SubscriptionRef.get(state).pipe(Effect.map(({ pipelines }) => targetOf(pipelines, task)));

    /** The workspace a reviewer or diagnostic agent runs in, set up. */
    const workspaceFor = (task: Item, project: Project) =>
      openWorkspace(task, project).pipe(Effect.tap(setUp));

    /**
     * The workspace an author starts in, with its prompt.
     *
     * A worktree's branch takes in its target first (`Repository.catchUp`),
     * between opening and setup, so setup installs what the merged tree
     * needs. Only an author's: a reviewer reads the commit it was sent, and a
     * merge under it would move the tip it approves. Only a worktree's: the
     * operator's checkout is never merged into. Never under a working agent:
     * a hand dispatch reaches here before `Fleet.spawn` refuses it, and a
     * merge would change files that agent is editing.
     */
    const authorWorkspace = (task: Item, project: Project, block: AgentNode) =>
      Effect.gen(function* () {
        const worker = yield* openWorkspace(task, project);
        const catchUp =
          worker.worktree === undefined || isBusy(worker)
            ? undefined
            : yield* repository.catchUp(worker.worktree, labelFor(task.id));
        yield* setUp(worker);
        const trunk = yield* trunkNameOf(task, project);
        const workspace = yield* routeOf(task);
        const prompt = yield* prompts.agent(block, {
          task,
          pipeline: yield* drawingOf(task),
          worktree: worker.directory,
          repository: project.directory,
          workspace,
          base: yield* authorBaseOf(task, project),
          trunk,
          catchUp,
          briefAge: yield* briefAgeOf(task, project, trunk),
        });
        return { worker, workspace, prompt };
      });

    /** Opens or adopts the task's workspace, where its route says it goes. */
    const openWorkspace = (task: Item, project: Project) =>
      Effect.gen(function* () {
        // The task's route chooses where a new workspace goes. One that
        // exists is adopted wherever git has the branch out.
        const directory = newWorkspace(yield* routeOf(task), project, task.id);
        return directory === undefined
          ? yield* fleet.attach({ task: task.id, repository: project.directory })
          : yield* fleet.open({
              task: task.id,
              repository: project.directory,
              branch: labelFor(task.id),
              directory,
              onto: yield* targetOfTask(task),
            });
      });

    /**
     * Makes a workspace usable. Every dispatch runs it, so the setup step
     * cannot drift between the paths that need it. A worktree whose setup
     * failed is not handed to an agent: the failure is the project's or the
     * machine's, never the task's, and an agent given a directory that cannot
     * build will spend its run discovering that and charge it to the branch.
     */
    const setUp = (worker: Worker) =>
      Effect.gen(function* () {
        const setup = yield* repository.setup(worker.directory);
        if (setup && !setup.passed) {
          return yield* new RepositoryError({
            directory: worker.directory,
            detail: `worktree setup failed:\n${setup.output}`,
          });
        }
      });

    /**
     * How old the task's brief is: the days since it was filed, and the
     * commits its trunk has taken since. `undefined` when git cannot say.
     * Measured from filing, not from the last activity, because foreman's own
     * log lines are activity and say nothing about whether the brief still
     * matches the code.
     */
    const briefAgeOf = (task: Item, project: Project, trunk: string) =>
      Effect.gen(function* () {
        const commits = yield* repository.commitsSince(project.directory, trunk, task.createdAt);
        if (commits === undefined) return undefined;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const days = Math.floor((now - task.createdAt.getTime()) / 86_400_000);
        return { days, commits };
      });

    /**
     * The project set for one reading: the checkouts open spaces sit in, and
     * the checkouts foreman's agents still run in (`src/projects.ts`).
     */
    const resolveProjects = (everyone: ReadonlyArray<Worker>) =>
      Effect.gen(function* () {
        const open = yield* openCheckouts(fleet, repository);
        const running = everyone.flatMap((worker) =>
          worker.repository === undefined ? [] : [worker.repository],
        );
        const { projects, ambiguous } = projectSet(open, running);
        const verified = yield* Effect.forEach(projects, (project) =>
          repository
            .scriptsOf(project.directory)
            .pipe(Effect.map((scripts): Project => ({ ...project, ...scripts }))),
        );
        return { projects: verified, ambiguous };
      });

    /** A project of the latest reading, which every command and pass follows. */
    const projectFor = (name: string) =>
      SubscriptionRef.get(state).pipe(
        Effect.map(({ projects }) => projects.find((candidate) => candidate.name === name)),
      );

    /**
     * The `noBranch` holds a project's landing targets put on it: a branch
     * its lands name that git does not have, and a target a route in the
     * checkout lands on that the checkout does not have out (rule 6 of
     * docs/workspace-blocks.md). Both hold dispatch and landing alike, and
     * both clear the tick the operator makes or checks out the branch. A
     * checkout with no branch out, or a task's, is held by `isFree` already.
     */
    const targetHoldsOf = (project: Project, pipeline: Pipeline) =>
      Effect.gen(function* () {
        const { named, inCheckout } = targetsOf(pipeline);
        const missing = yield* Effect.filter(named, (target) =>
          repository.tip(project.directory, target).pipe(Effect.map((tip) => tip === undefined)),
        );
        const head = yield* repository.checkedOut(project.directory);
        const elsewhere =
          head === undefined || taskOf(head) !== undefined
            ? []
            : inCheckout
                .filter((target) => target !== head && !missing.includes(target))
                .map((target) => wrongBranch(target, head));
        return [...missing.map(missingTarget), ...elsewhere].map((detail): Held => ({
          project: project.name,
          reason: "noBranch",
          detail,
        }));
      }).pipe(
        // An unreadable checkout is held by `isFree` already, with its reason.
        Effect.catch((error: RepositoryError) =>
          Effect.logWarning(`reading ${project.name}'s landing targets: ${error}`).pipe(
            Effect.as<ReadonlyArray<Held>>([]),
          ),
        ),
      );

    const branchCommitted = (task: Item) =>
      Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (!project) return false;
        const branches = yield* repository.branches(project.directory);
        return branches.find((branch) => branch.branch === labelFor(task.id))?.empty === false;
      });

    const holdsIntervenableWork = (task: Item, worker: Worker | undefined) =>
      worker
        ? Effect.succeed(true)
        : branchCommitted(task).pipe(
            Effect.flatMap((committed) =>
              committed
                ? Effect.succeed(true)
                : repository
                    .holdsWork(directoryFor(task.project, task.id), labelFor(task.id))
                    .pipe(Effect.orElseSucceed(() => false)),
            ),
          );

    /** The checkout a project's work lands in, when foreman is configured for it. */
    const repositoryFor = (task: { readonly project: string }) =>
      projectFor(task.project).pipe(Effect.map((project) => project?.directory));

    /**
     * Takes down a task's workspace and, with it, the worktree foreman made.
     * `fleet.close` resolves the same way `open` does, so a workspace the fleet has
     * already dropped still leaves its worktree removed rather than orphaned.
     */
    const teardown = (task: { readonly id: string; readonly project: string }) =>
      repositoryFor(task).pipe(
        Effect.flatMap((repository) => fleet.close({ task: task.id, repository })),
      );

    /**
     * Ends the task's agents, removes its worktree and deletes its branch,
     * commits included.
     *
     * Refused, with nothing changed, when any check fails:
     * - The reading has no checkout for the project, so nothing says where
     *   the branch lives.
     * - The task is no longer open, or an agent is working on it. The row
     *   the operator answered was read before this ran, and a tick may have
     *   dispatched the task since; going on would end that agent and delete
     *   its new commits.
     * - The operator's checkout has the branch out on a dirty tree. Teardown
     *   leaves such a branch in place, so git would refuse the delete only
     *   after the worktree and agents were gone.
     *
     * A delete that git still refuses after teardown is logged to the task,
     * saying what was already taken down.
     */
    const discardBranch = (task: Item) =>
      Effect.gen(function* () {
        const project = yield* projectFor(task.project);
        if (project === undefined) {
          return yield* new Refused({
            detail: `${task.project} has no checkout in this reading; open a space on it first`,
          });
        }
        const branch = labelFor(task.id);
        const now = yield* records.lookup(task.id);
        if (Option.isNone(now) || now.value.status !== "open") {
          return yield* new Refused({
            detail: `${task.id} is ${Option.isNone(now) ? "gone" : now.value.status} now, not a returned task; read it again`,
          });
        }
        if ((yield* fleet.roster).some((worker) => worker.task === task.id && isBusy(worker))) {
          return yield* new Refused({ detail: `an agent is working on ${task.id} now` });
        }
        if ((yield* repository.checkedOut(project.directory)) === branch) {
          const dirty = yield* repository.changes(project.directory);
          if (dirty.length > 0) {
            return yield* new Refused({
              detail: `${project.directory} has ${branch} out with uncommitted changes in ${dirty.join(", ")}; commit or clear them first`,
            });
          }
        }
        yield* fleet.close({ task: task.id, repository: project.directory });
        yield* repository
          .dropBranch(project.directory, branch)
          .pipe(
            Effect.tapError((error) =>
              tracker.log(
                task.id,
                `foreman: took down the agents and worktree of ${task.id}, but git would not delete ${branch}: ${error.message}`,
              ),
            ),
          );
      });
    const eachProject = <A>(
      projects: ReadonlyArray<Project>,
      read: (project: Project) => Effect.Effect<ReadonlyArray<A>, Error>,
    ) =>
      Effect.forEach(projects, (project) =>
        read(project).pipe(
          // One unreadable project must not blind foreman to the other seven.
          Effect.catch((error) =>
            Effect.logWarning(`skipped ${project.name}: ${error}`).pipe(
              Effect.as<ReadonlyArray<A>>([]),
            ),
          ),
        ),
      ).pipe(Effect.map((perProject) => perProject.flat()));

  return {
    drawingOf,
    routeOf,
    tipOf,
    baseOf,
    authorBaseOf,
    trunkNameOf,
    targetOfTask,
    workspaceFor,
    authorWorkspace,
    openWorkspace,
    setUp,
    briefAgeOf,
    resolveProjects,
    projectFor,
    targetHoldsOf,
    branchCommitted,
    holdsIntervenableWork,
    repositoryFor,
    teardown,
    discardBranch,
    eachProject,
  };
});
