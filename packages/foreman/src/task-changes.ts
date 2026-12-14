/**
 * A task's changes (`task-changes-view.ts`), read wherever its work stands.
 *
 * Where the work is comes from git, which records it whatever process wrote
 * it: a worktree registered for the task's branch, else the checkout with the
 * branch out, else the branch alone (committed work only). A direct task has no
 * branch: the route says so (`routeWorkspace`), and its work is the checkout's
 * working tree since its first author run's base. Every read goes through
 * `Repository`, which takes no lock and writes nothing under `.git`.
 */
import { Effect, Option } from "effect";
import { Refused } from "./errors.ts";
import { labelFor } from "./fleet.ts";
import { directBase } from "./lap.ts";
import { type Pipeline, routeWorkspace } from "./pipeline.ts";
import { factsOf } from "./pipeline-facts.ts";
import { pipelineFor, type PipelinesFile } from "./pipeline-file.ts";
import { pipelinesNow } from "./pipeline-check.ts";
import type { Published } from "./published-schema.ts";
import { Records, type Item } from "./records.ts";
import { Repository } from "./repository.ts";
import { parseNumstat } from "./task-evidence.ts";
import type {
  ChangedFile,
  ChangesSummary,
  TaskChangesView,
  TaskDiffView,
} from "./task-changes-view.ts";

/** The longest diff served whole; a longer one is cut here. */
export const DIFF_LIMIT = 256 * 1024;

/** Where a task's changes were found, and what is needed to read one file of them. */
interface Located {
  readonly workspace: TaskChangesView["workspace"];
  readonly directory: string | null;
  readonly base: string | null;
  /** The ref to read the committed work from when no working tree holds it. */
  readonly ref: string | undefined;
}

const NOTHING: Located = { workspace: null, directory: null, base: null, ref: undefined };

/** The totals of `files`. */
export const summaryOfFiles = (files: ReadonlyArray<ChangedFile>): ChangesSummary => ({
  files: files.length,
  added: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
  removed: files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
  uncommitted: files.filter((file) => file.state === "uncommitted").length,
});

/**
 * The files of a numstat against the working tree, with each marked by whether
 * the working tree differs from the last commit in its path, and the new files
 * git does not track yet.
 */
export const filesOf = (input: {
  readonly numstat: string;
  readonly uncommitted: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<{ readonly path: string; readonly added: number | null }>;
}): ReadonlyArray<ChangedFile> => {
  const dirty = new Set(input.uncommitted);
  const tracked = parseNumstat(input.numstat).map((file): ChangedFile => ({
    ...file,
    state: dirty.has(file.path) ? "uncommitted" : "committed",
  }));
  const fresh = input.untracked.map(({ path, added }): ChangedFile => ({
    path,
    added,
    removed: added === null ? null : 0,
    state: "uncommitted",
  }));
  return [...tracked, ...fresh].sort((a, b) => a.path.localeCompare(b.path));
};

/** The pipelines file, or nothing when it cannot be read: the route is then unknown. */
const pipelinesFile = pipelinesNow.pipe(Effect.option);

/** The pipeline a project runs in `file`, or nothing when the file is unread or the project stopped. */
export const pipelineIn = (
  file: Option.Option<PipelinesFile>,
  project: string,
): Pipeline | undefined => {
  if (Option.isNone(file)) return undefined;
  const reading = pipelineFor(file.value, project);
  return reading._tag === "Expanded" ? reading.pipeline : undefined;
};

const locate = (task: Item, checkout: string, pipeline: Pipeline | undefined) =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const route =
      pipeline === undefined ? undefined : routeWorkspace(pipeline, factsOf(task, pipeline));
    if (route === "none") {
      const base = directBase(task);
      // A direct task holds the checkout only while it is in the pipeline.
      return base === undefined || task.status !== "in_progress"
        ? NOTHING
        : ({ workspace: "direct", directory: checkout, base, ref: undefined } as const);
    }
    const branch = labelFor(task.id);
    const base = yield* repository.base(checkout, branch);
    if (base === undefined) return NOTHING;
    const worktree = (yield* repository.worktrees(checkout)).find(
      (found) => found.branch === branch && !found.prunable,
    );
    if (worktree !== undefined && worktree.path !== checkout) {
      return { workspace: "worktree", directory: worktree.path, base, ref: undefined } as const;
    }
    if ((yield* repository.checkedOut(checkout)) === branch) {
      return { workspace: "branch", directory: checkout, base, ref: undefined } as const;
    }
    return {
      workspace: route === "worktree" ? "worktree" : "branch",
      directory: null,
      base,
      ref: `refs/heads/${branch}`,
    } satisfies Located;
  });

/** The files of the located work: from its working tree, else from the branch's commits alone. */
const readFiles = (located: Located, checkout: string) =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const none = { files: [] as ReadonlyArray<ChangedFile>, untracked: new Set<string>() };
    if (located.base === null) return none;
    if (located.directory !== null) {
      const changes = yield* repository.workingChanges(located.directory, located.base);
      return {
        files: filesOf(changes),
        untracked: new Set(changes.untracked.map(({ path }) => path)),
      };
    }
    if (located.ref === undefined) return none;
    const numstat = yield* repository.committedChanges(checkout, located.base, located.ref);
    return {
      files: parseNumstat(numstat)
        .map((file): ChangedFile => ({ ...file, state: "committed" }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      untracked: new Set<string>(),
    };
  });

/**
 * A task's changes, found from its record and its project's checkout. A task
 * whose work git cannot find has no files: `workspace` and `base` are null.
 */
export const changesOfTask = (task: Item, checkout: string, pipeline: Pipeline | undefined) =>
  Effect.gen(function* () {
    const located = yield* locate(task, checkout, pipeline);
    const { files } = yield* readFiles(located, checkout);
    return {
      id: task.id,
      project: task.project,
      workspace: located.workspace,
      directory: located.directory,
      base: located.base,
      files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
      summary: summaryOfFiles(files),
    } satisfies TaskChangesView;
  });

/** The task, its project's checkout and the pipeline that project runs. */
const subject = (id: string, reading: Published) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const task = Option.getOrUndefined(yield* records.detail(id));
    if (task === undefined) {
      return yield* new Refused({ detail: `no task ${id} to read changes of` });
    }
    const checkout = reading.projects.find((project) => project.name === task.project)?.directory;
    if (checkout === undefined) {
      return yield* new Refused({ detail: `project ${task.project} is not registered` });
    }
    return { task, checkout, pipeline: pipelineIn(yield* pipelinesFile, task.project) };
  });

/**
 * The summary of every task the reading places, by task id: what rides on each
 * token of the Factory value. A task whose changes cannot be read is left out
 * (a summary is a hint; the `TaskChanges` call reports the failure).
 */
export const changeSummaries = (reading: Published) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const file = yield* pipelinesFile;
    const found = yield* Effect.forEach(
      reading.placements,
      (placement) =>
        Effect.gen(function* () {
          const checkout = reading.projects.find((p) => p.name === placement.project)?.directory;
          const task = Option.getOrUndefined(yield* records.lookup(placement.key));
          if (checkout === undefined || task === undefined) return [];
          const changes = yield* changesOfTask(task, checkout, pipelineIn(file, task.project));
          return [[placement.key, changes.summary] as const];
        }).pipe(Effect.orElseSucceed(() => [])),
      { concurrency: 4 },
    );
    return new Map<string, ChangesSummary>(found.flat());
  });

/** The `TaskChanges` call: one task's changes, by its id. */
export const taskChanges = (input: { readonly id: string }, reading: Published) =>
  subject(input.id, reading).pipe(
    Effect.flatMap(({ task, checkout, pipeline }) => changesOfTask(task, checkout, pipeline)),
  );

/** The `TaskDiff` call: one file of a task's changes, as a diff from its base. */
export const taskDiff = (
  input: { readonly id: string; readonly path: string },
  reading: Published,
) =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const { task, checkout, pipeline } = yield* subject(input.id, reading);
    const located = yield* locate(task, checkout, pipeline);
    const { files, untracked } = yield* readFiles(located, checkout);
    const file = files.find((found) => found.path === input.path);
    if (file === undefined || located.base === null) {
      return yield* new Refused({ detail: `${input.path} is not among ${input.id}'s changes` });
    }
    const text = yield* repository.fileDiff(
      located.directory ?? checkout,
      located.base,
      file.path,
      located.ref,
      untracked.has(file.path),
    );
    return {
      id: input.id,
      path: file.path,
      state: file.state,
      diff: text.slice(0, DIFF_LIMIT),
      truncated: text.length > DIFF_LIMIT,
    } satisfies TaskDiffView;
  });
