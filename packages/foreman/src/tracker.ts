import { Context, Effect, FileSystem, Layer, Option, Schema as S } from "effect";
import {
  Tasks,
  TaskError,
  type Dependency,
  type Item,
  type ListFilterInput,
  type LogEntry,
  type Status,
  TaskEvent,
} from "tasks";
import { checkoutRepos, githubTracker } from "./github-tracker.ts";
import { Github } from "./github.ts";
import { Linear } from "./linear.ts";
import { linearTracker } from "./linear-tracker.ts";
import { trackerOf, type Policy, type TrackerName } from "./policy.ts";
import { Paths } from "./paths.ts";
import { readPolicy } from "./policy-file.ts";
import { TrackerError } from "./errors.ts";

export const TaskAddStatus = S.Literals(["open", "proposed"]);
export type TaskAddStatus = typeof TaskAddStatus.Type;

/** A log entry whose `message` is the text as written; `author` names who wrote it, when the tracker knows. */
export type TrackedLog = LogEntry & { readonly author?: string };

/** One log entry as a person reads it: the author, when known, then the message. */
export const logText = (entry: TrackedLog): string =>
  entry.author === undefined ? entry.message : `${entry.author}: ${entry.message}`;

/**
 * The task tracker foreman takes its work from, in tracker terms: which tasks
 * exist and in what status, their labels, their logs, and the status moves
 * foreman makes on them. Nothing here names a run, a rung or one of foreman's
 * own labels; those are foreman's records (`records.ts`), kept beside the
 * tracker's tasks and keyed by task id.
 *
 * `TasksTracker` below is the `tasks` package's store; `githubTracker` in
 * `github-tracker.ts` is GitHub issues over `gh`; `linearTracker` in
 * `linear-tracker.ts` is Linear issues over its GraphQL API.
 * `ProjectTracker` is the `Tracker` the rest of foreman sees: it sends each
 * call to the adapter of the task's project, as the policy file chooses it.
 */
export class Tracker extends Context.Service<
  Tracker,
  TrackerBase &
    Writes & {
      /**
       * What `project`'s tracker can do beyond the base surface, read off the
       * adapter that serves it (`supportOf`), so a front end greys out the rest.
       */
      readonly supports: (project: string) => Effect.Effect<Support, TrackerError>;
    }
>()("Tracker") {}

/**
 * An edge `item` waits for `dependsOn`. A blocker in another tracker has no id
 * this tracker can look up, so the adapter that read the edge also reports the
 * blocker's `outside` state; `lookup` is never asked for such an id.
 */
export interface TrackedDependency extends Dependency {
  /** Present exactly when `dependsOn` is outside this tracker. */
  readonly outside?: OutsideBlocker;
}

/** An outside blocker as its tracker reported it: its status, and the project it is in. */
export interface OutsideBlocker {
  readonly status: Status;
  readonly project: string;
}

/** The part of the tracker surface every adapter implements. */
export interface TrackerBase {
  /**
   * Reads `project` anew. The reads after it answer from what it read until
   * the next refresh or a write in the project, so the dispatcher calls it
   * once at the start of each reading of the world. Its failure says the
   * tracker did not answer: the dispatcher then takes no step in the project.
   * A tracker that reads its store on every call has nothing to refresh.
   */
  readonly refresh: (project: string) => Effect.Effect<void, TrackerError>;
  /** One task, or nothing when the tracker has no such task. */
  readonly lookup: (task: string) => Effect.Effect<Option.Option<Item>, TrackerError>;
  readonly list: (filter: ListFilterInput) => Effect.Effect<ReadonlyArray<Item>, TrackerError>;
  /**
   * The tasks not closed now, and those closed at or after `since` or at a
   * time the tracker does not give, in every project or in one: what a report
   * over a period needs, because `list` of a remote tracker leaves out closed
   * tasks. A task filed since then is always here, because it is either not
   * closed or closed after it was filed.
   *
   * Costs a remote tracker a query per page of closed issues on top of its
   * snapshot, and leaves the snapshot as it was. Fails when any project's read
   * fails, because a total that silently lacks a project reads as a whole one.
   */
  readonly openOrClosedSince: (
    project: string | undefined,
    since: Date,
  ) => Effect.Effect<ReadonlyArray<Item>, TrackerError>;
  /** Tasks with a label, including closed tasks the normal project snapshot omits. */
  readonly labeled: (
    project: string,
    label: string,
  ) => Effect.Effect<ReadonlyArray<Item>, TrackerError>;
  /** Every dependency edge from an item of `project`, whatever the status of either end. */
  readonly dependencies: (
    project: string,
  ) => Effect.Effect<ReadonlyArray<TrackedDependency>, TrackerError>;
  /**
   * Whether an unfinished task blocks `task`, by the rule `ready` applies, so
   * a task that answers false would be ready if it were open.
   */
  readonly blocked: (task: string) => Effect.Effect<boolean, TrackerError>;
  /** Unblocked, unclaimed tasks, in every project or in one. */
  readonly ready: (project: string | undefined) => Effect.Effect<ReadonlyArray<Item>, TrackerError>;
  /** The task's log; a tracker whose comments carry an author returns it apart from the raw message. */
  readonly logs: (task: string) => Effect.Effect<ReadonlyArray<TrackedLog>, TrackerError>;
  /**
   * The latest entries of the task's log, oldest first, read with the project
   * and costing no call per task: what a reading may read for every task it
   * holds. A tracker that reads its store on every call answers the whole log;
   * a remote tracker answers the comments its snapshot holds, and nothing for
   * a task outside it.
   */
  readonly recentLogs: (task: string) => Effect.Effect<ReadonlyArray<TrackedLog>, TrackerError>;
  /** Creates a task and answers its id. */
  readonly add: (task: {
    readonly project: string;
    readonly title: string;
    readonly description: string;
    readonly labels: ReadonlyArray<string>;
    /**
     * The status the task is filed in: `open`, or `proposed`, which holds it
     * out of the queue until the operator opens it. Absent means `open`.
     */
    readonly status?: TaskAddStatus;
  }) => Effect.Effect<string, TrackerError>;
  /**
   * The status moves. Each skips a task that already has the status it
   * leads to, so a caller need not check the status first.
   *
   * Takes the task out of ready work. Open, done and
   * canceled work may all be claimed — done or canceled when an unread
   * branch on them needs a reader.
   *
   * Answers only once a read of the task shows the claim, because a tracker
   * whose reads lag its writes would otherwise show the task as ready to
   * the next dispatch, which starts a second worker on it. An adapter whose
   * reads can lag re-reads until the claim shows, and fails with a
   * `TrackerError` after 30 seconds; the claim then stays, and the release
   * of stale claims reopens it. `TasksTracker` writes in one SQL
   * transaction on the connection it reads from, so its write is its read.
   */
  readonly claim: (task: string) => Effect.Effect<void, TrackerError>;
  /**
   * Records that `second` waits for `first`: `dependencies` then lists the
   * edge, and `second` is not ready while `first` is open. Recording an
   * edge that exists changes nothing. Both ends are in one tracker; the
   * router refuses an edge across two.
   */
  readonly blocks: (first: string, second: string) => Effect.Effect<void, TrackerError>;
  /** Puts the task back among the ready work. */
  readonly reopen: (task: string) => Effect.Effect<void, TrackerError>;
  readonly complete: (task: string) => Effect.Effect<void, TrackerError>;
  /** Closes the task as not to be done: `canceled` in tasks, closed as not planned on GitHub. */
  readonly cancel: (task: string) => Effect.Effect<void, TrackerError>;
  readonly label: (task: string, label: string) => Effect.Effect<void, TrackerError>;
  readonly unlabel: (task: string, label: string) => Effect.Effect<void, TrackerError>;
  /** Rewrites the task's labels in one write, answering the ones it carried before. */
  readonly relabel: (
    task: string,
    change: (labels: ReadonlyArray<string>) => ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, TrackerError>;
  /** Appends to the task's log. Also counts as activity. */
  readonly log: (task: string, message: string) => Effect.Effect<void, TrackerError>;
  /** The web page of the task in its tracker, or nothing when the tracker has none. */
  readonly url: (task: string) => Effect.Effect<Option.Option<string>, TrackerError>;
}

/**
 * What some trackers cannot do. An adapter that can implements it; an adapter
 * that cannot leaves it out, and `supportOf` reads the difference in writes.
 */
export interface Writes {
  /** Changes the text fields named; one left out is kept, an empty definition of done clears it. */
  readonly edit: (task: string, change: TaskEdit) => Effect.Effect<void, TrackerError>;
  /** 1 is high, 3 is low. */
  readonly setPriority: (task: string, priority: number) => Effect.Effect<void, TrackerError>;
  /** Holds the task out of the queue until the operator opens it. */
  readonly propose: (task: string) => Effect.Effect<void, TrackerError>;
  /** Takes the task back to being scoped; it is not ready work. */
  readonly draft: (task: string) => Effect.Effect<void, TrackerError>;
  /**
   * The tasks that wait for `task`, in every project. An adapter that cannot
   * see them all leaves it out, because a caller that moves the edges would
   * release the ones it missed.
   */
  readonly dependents: (task: string) => Effect.Effect<ReadonlyArray<string>, TrackerError>;
  /** Ends the wait of `second` for `first`. */
  readonly unblock: (first: string, second: string) => Effect.Effect<void, TrackerError>;
}

export interface TaskEdit {
  readonly title?: string;
  readonly description?: string;
  readonly definitionOfDone?: string;
}

/**
 * What `openOrClosedSince` keeps of the items an adapter read: all but those
 * closed before `since`. An item read twice counts once, as the later of the
 * two reads.
 */
export const keepOpenOrClosedSince = (
  items: ReadonlyArray<Item>,
  since: Date,
): ReadonlyArray<Item> =>
  [...new Map(items.map((item) => [item.id, item])).values()].filter(
    (item) => !Option.exists(item.closedAt, (at) => at < since),
  );

/** What one tracker serves: the base surface and the writes it makes. */
export type Adapter = TrackerBase & Partial<Writes>;

/** Types an adapter's object, so what it lacks of `Writes` stays visible to `supportOf`. */
export const defineAdapter = (adapter: Adapter): Adapter => adapter;

export const EDITABLE_FIELDS = [
  "title",
  "description",
  "definitionOfDone",
  "priority",
  "labels",
] as const;

/** The fields a project's tasks can be changed in, and the status moves they take. */
export const Support = S.Struct({
  fields: S.Array(S.Literals(EDITABLE_FIELDS)),
  moves: S.Array(TaskEvent),
});
export type Support = typeof Support.Type;

/**
 * What an adapter supports, from the writes it implements: an adapter that
 * gains a write gains the support, with no list to update. The base surface
 * (labels, open, start, done, cancel) is every adapter's.
 */
export const supportOf = (adapter: Adapter): Support => ({
  fields: [
    ...(adapter.edit ? (["title", "description", "definitionOfDone"] as const) : []),
    ...(adapter.setPriority ? (["priority"] as const) : []),
    "labels",
  ],
  moves: [
    "open",
    "start",
    "done",
    "cancel",
    ...(adapter.propose ? (["propose"] as const) : []),
    ...(adapter.draft ? (["draft"] as const) : []),
  ],
});

/**
 * The `tasks` package's store as the tracker.
 *
 * Its writes run on the store's SQL connection, the one foreman's records use,
 * so a records write and a status move inside one `withTransaction` on that
 * connection commit or roll back together.
 */
export const TasksTracker: Effect.Effect<Adapter, never, Tasks> = Effect.gen(function* () {
  const tasks = yield* Tasks;

  /** Runs a store call, naming the operation in its failure. */
  const as =
    (command: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, TrackerError> =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new TrackerError({
              command,
              detail: cause instanceof TaskError ? cause.detail : String(cause),
            }),
        ),
      );

  /**
   * Sends a status event, skipping it when the task already has the status
   * the event leads to: claiming claimed work or reopening open work changes
   * nothing, and the store would refuse it as a move from a status to itself.
   */
  const move = (event: TaskEvent, to: Status) => (task: string) =>
    tasks.get(task).pipe(
      Effect.flatMap((item) =>
        Option.isSome(item) && item.value.status === to
          ? Effect.void
          : tasks.send(task, event).pipe(Effect.asVoid),
      ),
      as(`${event} ${task}`),
    );

  const adapter: Adapter = {
    refresh: () => Effect.void,
    lookup: (task) => tasks.get(task).pipe(as(`show ${task}`)),
    list: (filter) => tasks.list(filter).pipe(as(`list ${JSON.stringify(filter)}`)),
    openOrClosedSince: (project, since) =>
      tasks.list(project === undefined ? {} : { project }).pipe(
        Effect.map((items) => keepOpenOrClosedSince(items, since)),
        as(`list since ${since.toISOString()}`),
      ),
    labeled: (project, label) =>
      tasks.list({ project }).pipe(
        Effect.map((items) => items.filter((item) => item.labels.includes(label))),
        as(`list ${label}`),
      ),
    dependencies: (project) =>
      tasks.allDependencies(project).pipe(as(`dependencies of ${project}`)),
    ready: (project) => tasks.ready(project).pipe(as("ready")),
    blocked: (task) => tasks.blocked(task).pipe(as(`blocked ${task}`)),
    logs: (task) => tasks.logs(task).pipe(as(`show ${task}`)),
    recentLogs: (task) => tasks.logs(task).pipe(as(`show ${task}`)),
    add: (task) => tasks.add(task).pipe(as(`add ${task.title}`)),
    blocks: (first, second) =>
      tasks.block(first, second).pipe(Effect.asVoid, as(`blocks ${first} ${second}`)),
    claim: move("start", "in_progress"),
    reopen: move("open", "open"),
    complete: move("done", "done"),
    cancel: move("cancel", "canceled"),
    label: (task, label) => tasks.label(task, label).pipe(as(`label ${task} ${label}`)),
    unlabel: (task, label) => tasks.unlabel(task, label).pipe(as(`unlabel ${task} ${label}`)),
    relabel: (task, change) => tasks.relabel(task, change).pipe(as(`relabel ${task}`)),
    log: (task, message) => tasks.log(task, message).pipe(as(`log ${task}`), Effect.asVoid),
    url: () => Effect.succeedNone,
    edit: (task, change) => tasks.edit(task, change).pipe(as(`edit ${task}`)),
    setPriority: (task, priority) => tasks.setPriority(task, priority).pipe(as(`priority ${task}`)),
    propose: move("propose", "proposed"),
    draft: move("draft", "draft"),
    dependents: (task) => tasks.dependents(task).pipe(as(`dependents of ${task}`)),
    unblock: (first, second) =>
      tasks.unblock(first, second).pipe(Effect.asVoid, as(`unblocks ${first} ${second}`)),
  };
  return adapter;
});

/**
 * The `Tracker` foreman runs on: each call goes to the adapter of its
 * project's tracker, read from the policy file on each call that needs it, so
 * an operator's `foreman policy tracker` applies from the next call on.
 *
 * Built over the tasks store's connection, which `Records.layer` shares, so
 * `together` stays atomic for tasks projects. A GitHub project's repo is read
 * from its checkout, which the policy's registry names.
 */
export const ProjectTracker = Layer.effect(
  Tracker,
  Effect.gen(function* () {
    const tasks = yield* TasksTracker;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Paths;
    const choices = readPolicy(paths.policy).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.map(({ policy }) => policy),
    );
    const github = yield* githubTracker((yield* checkoutRepos(choices)).repoOf);
    const linear = yield* linearTracker((project) =>
      choices.pipe(
        Effect.flatMap((policy) => {
          const place = policy.projects[project]?.linear;
          return place === undefined
            ? Effect.fail(
                new TrackerError({
                  command: `place of ${project}`,
                  detail:
                    "no Linear team and project: run `foreman policy tracker linear --team <key> --linear-project <name>`",
                }),
              )
            : Effect.succeed(place);
        }),
      ),
    );
    return routeByProject({ tasks, github, linear }, choices);
  }),
).pipe(
  Layer.provide([Tasks.layerSql, Linear.layer]),
  // The dispatcher's pull-request calls share this `Github`, so one ETag cache
  // serves both.
  Layer.provideMerge(Github.layer),
);

/**
 * Routes each call to `adapters[tracker of the call's project]`.
 *
 * A local tasks id carries no project, so an id without `<project>#` is the
 * tasks store's and needs no policy read. An issue id `<project>#<n>` names
 * its project. Calls that take a project route by it; `list` by a parent
 * routes by the parent's id, because an epic's children live in the epic's
 * tracker.
 *
 * A read across every project (`ready(undefined)`, `list` with no project or
 * parent) joins the tasks store's rows of tasks projects with each other
 * project's own read. A project whose read fails is left out of the join, so
 * one tracker that does not answer takes no step and does not stop the rest
 * of the fleet. `openOrClosedSince` counts work instead of starting it, so
 * there a failed read fails the join.
 */
export const routeByProject = (
  adapters: Readonly<Record<TrackerName, Adapter>>,
  choices: Effect.Effect<Policy>,
): Tracker["Service"] => {
  const forProject = (project: string) =>
    choices.pipe(Effect.map((policy) => adapters[trackerOf(policy, project)]));
  const forId = (id: string) => {
    const project = projectOfId(id);
    return project === undefined ? Effect.succeed(adapters.tasks) : forProject(project);
  };
  const byId =
    <A extends ReadonlyArray<unknown>, R>(
      call: (tracker: Adapter, task: string, ...rest: A) => Effect.Effect<R, TrackerError>,
    ) =>
    (task: string, ...rest: A) =>
      forId(task).pipe(Effect.flatMap((tracker) => call(tracker, task, ...rest)));

  /** Local store rows of tasks projects, joined with each other project's own read. */
  const joined = (
    fromTasks: Effect.Effect<ReadonlyArray<Item>, TrackerError>,
    fromProject: (
      tracker: Adapter,
      project: string,
    ) => Effect.Effect<ReadonlyArray<Item>, TrackerError>,
  ) =>
    Effect.gen(function* () {
      const policy = yield* choices;
      const elsewhere = Object.keys(policy.projects).filter(
        (project) => trackerOf(policy, project) !== "tasks",
      );
      const own = (yield* fromTasks).filter((item) => !elsewhere.includes(item.project));
      const others = yield* Effect.forEach(elsewhere, (project) =>
        fromProject(adapters[trackerOf(policy, project)], project),
      );
      return [...own, ...others.flat()];
    });

  /** `joined`, leaving out a project whose read fails. */
  const everywhere: typeof joined = (fromTasks, fromProject) =>
    joined(fromTasks, (tracker, project) =>
      fromProject(tracker, project).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`${project} left out: ${error.message}`).pipe(Effect.as([])),
        ),
      ),
    );

  /** The tracker an id belongs to, by name, so two ids can be compared. */
  const nameOfId = (id: string) => {
    const project = projectOfId(id);
    return project === undefined
      ? Effect.succeed<TrackerName>("tasks")
      : choices.pipe(Effect.map((policy) => trackerOf(policy, project)));
  };

  return Tracker.of({
    refresh: (project) =>
      forProject(project).pipe(Effect.flatMap((tracker) => tracker.refresh(project))),
    lookup: byId((tracker, task) => tracker.lookup(task)),
    list: (filter) =>
      filter.project !== undefined
        ? forProject(filter.project).pipe(Effect.flatMap((tracker) => tracker.list(filter)))
        : filter.parent !== undefined
          ? forId(filter.parent).pipe(Effect.flatMap((tracker) => tracker.list(filter)))
          : everywhere(adapters.tasks.list(filter), (tracker, project) =>
              tracker.list({ ...filter, project }),
            ),
    openOrClosedSince: (project, since) =>
      project !== undefined
        ? forProject(project).pipe(
            Effect.flatMap((tracker) => tracker.openOrClosedSince(project, since)),
          )
        : joined(adapters.tasks.openOrClosedSince(undefined, since), (tracker, each) =>
            tracker.openOrClosedSince(each, since),
          ),
    labeled: (project, label) =>
      forProject(project).pipe(Effect.flatMap((tracker) => tracker.labeled(project, label))),
    dependencies: (project) =>
      forProject(project).pipe(Effect.flatMap((tracker) => tracker.dependencies(project))),
    ready: (project) =>
      project !== undefined
        ? forProject(project).pipe(Effect.flatMap((tracker) => tracker.ready(project)))
        : everywhere(adapters.tasks.ready(undefined), (tracker, each) => tracker.ready(each)),
    blocked: byId((tracker, task) => tracker.blocked(task)),
    logs: byId((tracker, task) => tracker.logs(task)),
    recentLogs: byId((tracker, task) => tracker.recentLogs(task)),
    add: (task) => forProject(task.project).pipe(Effect.flatMap((tracker) => tracker.add(task))),
    blocks: (first, second) =>
      Effect.gen(function* () {
        const [from, to] = [yield* nameOfId(first), yield* nameOfId(second)];
        if (from !== to) {
          return yield* new TrackerError({
            command: `blocks ${first} ${second}`,
            detail: `${first} is in ${from} and ${second} is in ${to}; a dependency needs both tasks in one tracker`,
          });
        }
        yield* adapters[from].blocks(first, second);
      }),
    supports: (project) => forProject(project).pipe(Effect.map(supportOf)),
    edit: (task, change) =>
      forId(task).pipe(
        Effect.flatMap((tracker) =>
          tracker.edit ? tracker.edit(task, change) : unsupported("edit", task),
        ),
      ),
    setPriority: (task, priority) =>
      forId(task).pipe(
        Effect.flatMap((tracker) =>
          tracker.setPriority ? tracker.setPriority(task, priority) : unsupported("priority", task),
        ),
      ),
    propose: (task) =>
      forId(task).pipe(
        Effect.flatMap((tracker) =>
          tracker.propose ? tracker.propose(task) : unsupported("propose", task),
        ),
      ),
    draft: (task) =>
      forId(task).pipe(
        Effect.flatMap((tracker) =>
          tracker.draft ? tracker.draft(task) : unsupported("draft", task),
        ),
      ),
    dependents: (task) =>
      forId(task).pipe(
        Effect.flatMap((tracker) =>
          tracker.dependents ? tracker.dependents(task) : unsupported("dependents", task),
        ),
      ),
    unblock: (first, second) =>
      forId(second).pipe(
        Effect.flatMap((tracker) =>
          tracker.unblock ? tracker.unblock(first, second) : unsupported("unblock", second),
        ),
      ),
    claim: byId((tracker, task) => tracker.claim(task)),
    reopen: byId((tracker, task) => tracker.reopen(task)),
    complete: byId((tracker, task) => tracker.complete(task)),
    cancel: byId((tracker, task) => tracker.cancel(task)),
    label: byId((tracker, task, label: string) => tracker.label(task, label)),
    unlabel: byId((tracker, task, label: string) => tracker.unlabel(task, label)),
    relabel: byId(
      (tracker, task, change: (labels: ReadonlyArray<string>) => ReadonlyArray<string>) =>
        tracker.relabel(task, change),
    ),
    log: byId((tracker, task, message: string) => tracker.log(task, message)),
    url: byId((tracker, task) => tracker.url(task)),
  });
};

const unsupported = (write: string, task: string) =>
  Effect.fail(
    new TrackerError({
      command: `${write} ${task}`,
      detail: `the tracker of ${task} does not support ${write}`,
    }),
  );

/** The project an issue id `<project>#<n>` names; local tasks ids name none. */
const projectOfId = (id: string): string | undefined => {
  const hash = id.lastIndexOf("#");
  return hash > 0 ? id.slice(0, hash) : undefined;
};
