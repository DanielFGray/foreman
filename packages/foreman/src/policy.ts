/**
 * The operator's policy: the work queue, fallback, and how many agents may
 * work at once.
 *
 * The work queue (`queue`) is the only grant of new work: tasks and epics in
 * the operator's order. An epic entry expands to its ready tasks in score
 * order. When no queued task is ready, `fallback` may let up to N slots take
 * the top of the task list while the allowance gate says quota is spare.
 * Foreman asks no permission to move a started task from author to review to
 * land. An agent may still ask an operator decision live and wait for it.
 *
 * Settle, tidy, reclaim and recover have one right answer each, so they run
 * on every tick while the fleet is `running` or `draining` (see `modeOf`). A
 * `draining` fleet finishes work already under way and starts nothing new. A
 * `paused` fleet only reads the world and publishes the reading: no step can
 * run, and a tick that cannot act writes nothing, so the operator can stop
 * every write the fleet makes with one switch.
 *
 * The policy is an intention, and an intention is the one thing foreman cannot
 * read back from the world. It lives in a file the operator edits through
 * `foreman policy`, `foreman queue` or the Foreman pane, so it survives a
 * restart and both front ends write it through `updatePolicy` in
 * `policy-file.ts`. The dispatcher writes it too, to drop a queue entry whose
 * task or epic is done or gone.
 *
 * Commands the operator gives by hand (`foreman dispatch`, the Foreman pane's launch)
 * are not gated: the operator pressing the key is the permission.
 *
 * This module holds Schemas and pure rules only. Readers and writers are
 * `policy-file.ts`, so a browser bundle of the pipeline modules does not pull
 * Bun's file system.
 */
import { Effect, Option, Schema as S, SchemaGetter } from "effect";
import { isCron } from "./cron-time.ts";
import type { Item } from "./records.ts";

/**
 * The tracker a project takes its tasks from. `tasks` is the local store;
 * `github` and `linear` are the adapters of docs/issue-trackers.md.
 */
export const TRACKERS = ["tasks", "github", "linear"] as const;
export type TrackerName = (typeof TRACKERS)[number];

/** Which Linear team (by key) and Linear project (by name) hold a project's tasks. */
export const LinearPlace = S.Struct({ team: S.String, project: S.String });
export type LinearPlace = typeof LinearPlace.Type;

/**
 * How foreman posts its review on a pull request (docs/issue-trackers.md, section 3).
 *
 * - `comment` posts the verdict as a comment review with the one `gh` account,
 *   because GitHub refuses an approval from the PR's own author.
 * - `approve` posts a real approval or a request for changes with a second
 *   credential: `GH_TOKEN` is set from the environment variable
 *   `reviewTokenEnv` names, for that one call.
 */
export const PULL_REQUEST_REVIEWS = ["comment", "approve"] as const;
export type PullRequestReview = (typeof PULL_REQUEST_REVIEWS)[number];

/**
 * What a pull request closed without a merge does to its task: `park` it for
 * the operator, `requeue` it at the same rung, or `cancel` it.
 */
export const CLOSED_PULL_REQUESTS = ["park", "requeue", "cancel"] as const;
export type ClosedPullRequest = (typeof CLOSED_PULL_REQUESTS)[number];

export const PullRequestPolicy = S.Struct({
  review: S.optional(S.Literals(PULL_REQUEST_REVIEWS)),
  reviewTokenEnv: S.optional(S.String),
  closed: S.optional(S.Literals(CLOSED_PULL_REQUESTS)),
});
export type PullRequestPolicy = typeof PullRequestPolicy.Type;

/** A field that must be absent. Present with any value, the decode fails. */
const Absent = S.optional(S.Never);

/**
 * The cadence a schedule fires on. A tagged union keyed by the kind's field
 * (`{ landed: N }` for work, `{ cron: "0 9 * * *" }` for a clock time), because
 * the kinds are the same question asked differently and a later kind is one
 * more case, not a new field. The clock kind reads `cron-time.ts`, in the
 * machine's local wall clock. Each kind refuses the other's field, so a
 * hand-edited file that sets both fails the read instead of silently
 * dropping one.
 *
 * A clock cadence starts at `from`, the instant `foreman schedule add` wrote
 * it: a slot before it is not the schedule's to fire, so a new schedule waits
 * for its next slot instead of running the latest past one at once. The
 * firing ledger cannot tell "never fired" from "off while slots passed", and
 * `from` is what tells them apart. It is required, so a hand-written clock
 * schedule states when it starts.
 */
const Landed = S.Struct({
  landed: S.Int.check(S.isGreaterThan(0)),
  cron: Absent,
});
const Clock = S.Struct({
  cron: S.String.pipe(
    S.refine((expr): expr is string => isCron(expr), {
      message: "a 5-field cron expression",
    }),
  ),
  from: S.DateFromString,
  landed: Absent,
});
export const Every = S.Union([Landed, Clock]);
export type Every = typeof Every.Type;

/**
 * The fields both actions of a schedule share. The action is part of the
 * shape, not a setting on it: a schedule either files a task from a template
 * or runs a command, and the fields the other action reads refuse to decode,
 * so a file that mixes them (a landed cadence with a command) fails the read
 * instead of silently losing the command.
 */
const ScheduleCore = {
  name: S.String,
  /** The operator's own labels on what the schedule fires, beside its own. */
  labels: S.optional(S.Array(S.String)).pipe(S.withDecodingDefault(Effect.succeed([]))),
};

/**
 * One operator pattern that files a task: the landed-work cadence, the task
 * it files, and the instructions that shape the work the task means.
 */
const Filing = S.Struct({
  ...ScheduleCore,
  every: Landed,
  /** The task's title, as a template: `{{ project }}` and `{{ since }}`. */
  title: S.String,
  /** The operator's own labels on the filed task, beside the schedule's. */
  command: Absent,
  /**
   * The instructions file the filed task's author reads, by its name without
   * `.md`. `retro` and `retro.md` both decode to `retro`, which is the name
   * `Prompts` reads, so the suffix is stripped on decode. Every reader decodes,
   * so a file that holds `retro.md` still fires; a rewrite stores `retro`.
   */
  template: S.String.pipe(
    S.decodeTo(S.String, {
      decode: SchemaGetter.transform((name: string) => name.replace(/\.md$/i, "")),
      encode: SchemaGetter.passthrough(),
    }),
  ),
});
export type FilingSchedule = typeof Filing.Type;

/**
 * One operator pattern that runs a command: the clock-time cadence and the
 * shell line a firing runs in the project's checkout, through the machine's
 * heavy queue. A passing firing files nothing; a failing one files the
 * schedule's failure task (`fire` in `dispatcher/maintenance.ts`).
 */
const Run = S.Struct({
  ...ScheduleCore,
  every: Clock,
  title: Absent,
  command: S.String,
  template: Absent,
});
export type RunSchedule = typeof Run.Type;

/** One operator pattern: a cadence, and the action a firing takes. */
export const Schedule = S.Union([Filing, Run]);
export type Schedule = FilingSchedule | RunSchedule;

/** Whether the schedule runs a command rather than filing a task. */
export const isRunSchedule = (schedule: Schedule): schedule is RunSchedule => "command" in schedule;

/**
 * One project's own settings: its registration, drain mark, pause, tracker,
 * pull-request landing settings and schedules.
 *
 * `checkout` registers the project: only an entry with one takes work, and
 * removing the registration clears it (and `removing`) while every other
 * setting stays, so adding the project back restores it.
 */
export const ProjectPolicy = S.Struct({
  /** The project's git checkout, an absolute path. Present means registered. */
  checkout: S.optional(S.String.check(S.isStartingWith("/"))),
  /** The project drains: it takes no new work, and its registration drops once nothing is left. */
  removing: S.optional(S.Boolean),
  /**
   * The git remote a merged target is pushed to, by name, so the project's private
   * forge can mirror it. Absent means foreman pushes nothing. A remote on a public
   * host is refused at landing (`src/forge.ts`).
   */
  forge: S.optional(S.String),
  paused: S.optional(S.Boolean),
  /** Absent means `tasks`. */
  tracker: S.optional(S.Literals(TRACKERS)),
  /** The Linear team key and Linear project name; set with the `linear` tracker. */
  linear: S.optional(LinearPlace),
  /** How a land block that lands by pull request treats the PR. Absent means `PULL_REQUEST_DEFAULTS`. */
  pullRequest: S.optional(PullRequestPolicy),
  /** The recurring patterns this project keeps, filed from a template on a cadence. */
  schedules: S.optional(S.Array(Schedule)),
  /** The ladder rung its intake agent runs on; absent means the fleet's `intake`. */
  intake: S.optional(S.String),
});
export type ProjectPolicy = typeof ProjectPolicy.Type;

/**
 * What a tick may do under a policy.
 *
 * - `running`: the fleet settles, tidies, reclaims, recovers and fills.
 * - `draining`: as `running`, except fill takes only work already under way
 *   (a review to land, a claimed task waiting at its author); the queue and
 *   fallback start nothing.
 * - `paused`: the operator stopped the fleet; the tick only reads and publishes.
 */
export const MODES = ["running", "draining", "paused"] as const;
export type Mode = (typeof MODES)[number];

export const Policy = S.Struct({
  /** One value for the fleet's mode, so no two flags can disagree. */
  mode: S.Literals(MODES).pipe(S.withDecodingDefault(Effect.succeed("running" as const))),
  /** How many agents may be working at once. */
  slots: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(3))),
  /** The machine-wide heavy queue (`docs/heavy.md`): how many heavy commands run at once. */
  heavy: S.Struct({
    slots: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(1))),
  }).pipe(S.withDecodingDefault(Effect.succeed({}))),
  /**
   * How many slots fallback may fill from the top of the task list, while no
   * queued task is ready and quota is spare. 0 disables fallback.
   */
  fallback: S.Int.check(S.isGreaterThanOrEqualTo(0)).pipe(S.withDecodingDefault(Effect.succeed(0))),
  /**
   * How long a live agent may wait on a question before foreman files it as a
   * decision and parks its task. A draining fleet parks it at once.
   */
  questionWaitMinutes: S.Int.check(S.isGreaterThanOrEqualTo(1)).pipe(
    S.withDecodingDefault(Effect.succeed(60)),
  ),
  /**
   * The work queue: task or epic ids the operator granted, in the operator's
   * order. An epic entry expands to its ready tasks in score order. A closed
   * entry is dropped by the dispatcher.
   */
  queue: S.Array(S.String).pipe(S.withDecodingDefault(Effect.succeed([]))),
  /**
   * The ladder rung the intake agent runs on, for a project with no `intake`
   * of its own. Absent means no default: `foreman intake` then refuses until
   * one is set.
   */
  intake: S.optional(S.String),
  /** Per-project settings, keyed by project name. */
  projects: S.Record(S.String, ProjectPolicy).pipe(S.withDecodingDefault(Effect.succeed({}))),
});
export type Policy = typeof Policy.Type;

/** The policy with no file: no queue, no fallback, nothing granted. */
export const DEFAULT_POLICY: Policy = S.decodeSync(Policy)({});

/** The fleet's mode, as the policy file states it. */
export const modeOf = (policy: Policy): Mode => policy.mode;

/** Sets the fleet's mode. */
export const setMode = (policy: Policy, mode: Mode): Policy => ({ ...policy, mode });

/** The work queue with `id` appended, unless it is already there. */
export const addToQueue = (policy: Policy, id: string): Policy =>
  policy.queue.includes(id) ? policy : { ...policy, queue: [...policy.queue, id] };

/** The work queue without `id`. */
export const removeFromQueue = (policy: Policy, id: string): Policy => ({
  ...policy,
  queue: policy.queue.filter((entry) => entry !== id),
});

/**
 * Moves `id` to the one-based `position` in the work queue. A position past
 * the end puts it last; a position below one puts it first.
 */
export const moveInQueue = (policy: Policy, id: string, position: number): Policy => {
  if (!policy.queue.includes(id)) return policy;
  const rest = policy.queue.filter((entry) => entry !== id);
  const at = Math.min(rest.length, Math.max(0, position - 1));
  return { ...policy, queue: [...rest.slice(0, at), id, ...rest.slice(at)] };
};

/** Sets the fallback slot count. */
export const setFallback = (policy: Policy, count: number): Policy => ({
  ...policy,
  fallback: count,
});

/**
 * The task ids in `policy.queue` whose entry is finished: its task or epic is
 * done or canceled, or it is gone from the tracker. Entries whose task is in
 * progress stay in the queue until the task is done. An entry the tracker
 * could not answer for is kept: an unreadable grant is not a finished one.
 */
export const closedQueueIds = <E>(
  policy: Policy,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.forEach(policy.queue, (id) =>
    lookup(id).pipe(
      Effect.map((item) =>
        Option.isSome(item) && item.value.status !== "done" && item.value.status !== "canceled"
          ? []
          : [id],
      ),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    ),
  ).pipe(Effect.map((rows) => rows.flat()));

/** The policy with `ids` taken out of the work queue. */
export const dropClosedQueue = (policy: Policy, ids: ReadonlySet<string>): Policy => ({
  ...policy,
  queue: policy.queue.filter((id) => !ids.has(id)),
});

/** Changes one project's entry; an entry left holding nothing is dropped. */
const editProject = (
  policy: Policy,
  project: string,
  edit: (entry: ProjectPolicy) => ProjectPolicy,
): Policy => {
  const next = edit(policy.projects[project] ?? {});
  const { [project]: _dropped, ...others } = policy.projects;
  const empty =
    next.checkout === undefined &&
    next.removing === undefined &&
    next.paused === undefined &&
    next.tracker === undefined &&
    next.linear === undefined &&
    next.pullRequest === undefined &&
    next.intake === undefined &&
    (next.schedules ?? []).length === 0;
  return { ...policy, projects: empty ? others : { ...others, [project]: next } };
};

/** Pauses or resumes one project. Resuming removes the flag rather than storing `false`. */
export const pauseProject = (policy: Policy, project: string, paused: boolean): Policy =>
  editProject(policy, project, ({ paused: _was, ...rest }) =>
    paused ? { ...rest, paused } : rest,
  );

/**
 * Drops a project's pause setting. The registration, the tracker, the
 * pull-request choices and the schedules stay: they say where the tasks live
 * and how they land.
 */
export const clearProject = (policy: Policy, project: string): Policy =>
  editProject(
    policy,
    project,
    ({ checkout, removing, tracker, linear, pullRequest, intake, schedules }) => ({
      ...(checkout === undefined ? {} : { checkout }),
      ...(removing === undefined ? {} : { removing }),
      ...(tracker === undefined ? {} : { tracker }),
      ...(linear === undefined ? {} : { linear }),
      ...(pullRequest === undefined ? {} : { pullRequest }),
      ...(intake === undefined ? {} : { intake }),
      // A schedule is the operator's intention for the project, like its tracker.
      ...((schedules ?? []).length === 0 ? {} : { schedules }),
    }),
  );

/** The tracker `project` takes its tasks from. */
export const trackerOf = (policy: Policy, project: string): TrackerName =>
  policy.projects[project]?.tracker ?? "tasks";

/**
 * Chooses one project's tracker. `tasks` removes the key rather than storing
 * the default. `linear` is the Linear place, stored only with the `linear`
 * tracker, because no other tracker reads it.
 */
export const setProjectTracker = (
  policy: Policy,
  project: string,
  tracker: TrackerName,
  linear?: LinearPlace,
): Policy =>
  editProject(policy, project, ({ tracker: _was, linear: _place, ...rest }) => ({
    ...rest,
    ...(tracker === "tasks" ? {} : { tracker }),
    ...(tracker === "linear" && linear !== undefined ? { linear } : {}),
  }));

/**
 * The ladder rung `project`'s intake agent runs on: the project's own, else the
 * fleet's. Undefined when neither names one.
 */
export const intakeRungOf = (policy: Policy, project: string): string | undefined =>
  policy.projects[project]?.intake ?? policy.intake;

/**
 * Sets the intake rung of one project, or of the fleet when `project` is
 * undefined. Only the name is stored: the rung is read from the registry when
 * intake runs, so a rung edited or removed there is the one that counts.
 */
export const setIntake = (policy: Policy, project: string | undefined, rung: string): Policy =>
  project === undefined
    ? { ...policy, intake: rung }
    : editProject(policy, project, (entry) => ({ ...entry, intake: rung }));

/** A project's pull-request settings, with the defaults for what it leaves out. */
export const pullRequestOf = (
  policy: Policy,
  project: string,
): {
  readonly review: PullRequestReview;
  readonly reviewTokenEnv: string | undefined;
  readonly closed: ClosedPullRequest;
} => {
  const entry = policy.projects[project]?.pullRequest;
  return {
    review: entry?.review ?? "comment",
    reviewTokenEnv: entry?.reviewTokenEnv,
    closed: entry?.closed ?? "park",
  };
};

/** Changes some of one project's pull-request settings and keeps the others. */
export const setPullRequest = (
  policy: Policy,
  project: string,
  change: PullRequestPolicy,
): Policy =>
  editProject(policy, project, (entry) => ({
    ...entry,
    pullRequest: { ...entry.pullRequest, ...change },
  }));

/** The schedules one project keeps, in the order the operator gave them. */
export const schedulesOf = (policy: Policy, project: string): ReadonlyArray<Schedule> =>
  policy.projects[project]?.schedules ?? [];

/** Adds one schedule to one project, replacing one of the same name. */
export const addSchedule = (policy: Policy, project: string, schedule: Schedule): Policy =>
  editProject(policy, project, (entry) => ({
    ...entry,
    schedules: [...(entry.schedules ?? []).filter((one) => one.name !== schedule.name), schedule],
  }));

/** Removes one schedule of one project, dropping the entry when none is left. */
export const removeSchedule = (policy: Policy, project: string, name: string): Policy =>
  editProject(policy, project, (entry) => ({
    ...entry,
    schedules: (entry.schedules ?? []).filter((one) => one.name !== name),
  }));

/**
 * Registers a project: its checkout takes work from now on. A project that was
 * draining stops draining. The tracker, when given, replaces the stored one;
 * `tasks` removes the key, being the default.
 */
export const registerProject = (
  policy: Policy,
  project: string,
  checkout: string,
  tracker: TrackerName | undefined,
  linear?: LinearPlace,
): Policy => {
  const registered = editProject(policy, project, ({ removing: _was, ...entry }) => ({
    ...entry,
    checkout,
  }));
  return tracker === undefined
    ? registered
    : setProjectTracker(registered, project, tracker, linear);
};

/** Marks a project as draining: no new work, and the registration drops when nothing is left. */
export const markRemoving = (policy: Policy, project: string): Policy =>
  editProject(policy, project, (entry) => ({ ...entry, removing: true }));

/**
 * Drops registrations. Only `checkout` and `removing` are cleared; the
 * tracker, pipeline, schedules and tasks stay, so registering again restores
 * the project.
 */
export const unregisterProjects = (policy: Policy, projects: ReadonlyArray<string>): Policy =>
  projects.reduce(
    (current, project) =>
      editProject(current, project, ({ checkout: _path, removing: _mark, ...entry }) => entry),
    policy,
  );
