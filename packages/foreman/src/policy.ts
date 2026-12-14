/**
 * The operator's policy: which steps the fleet may take by itself, for which
 * tasks, and how many agents may work at once.
 *
 * The five steps spend tokens or write to the operator's checkout, so each
 * runs only where the policy allows it:
 *
 * - `author` starts a task nobody has tried.
 * - `climb` starts a task again after an attempt that did not finish it, on
 *   the next rung or the same one. Its failures are recorded either way; this
 *   only decides whether the retry waits for the operator.
 * - `review` sends a reviewer to a finished branch.
 * - `publish` pushes an approved branch and opens its pull request, for a
 *   land block that lands by pull request. It spends no model, but a push and
 *   a pull request are visible outside this machine.
 * - `land` proves the merge in the proving ground and applies it to the
 *   checkout.
 *
 * Settle, tidy, reclaim and recover have one right answer each, so they run
 * on every tick while the fleet is `running` (see `modeOf`). A `paused` or
 * `idle` fleet only reads the world and publishes the reading: no step can
 * run, and a tick that cannot act writes nothing, so the operator can stop
 * every write the fleet makes with one switch.
 *
 * The policy is an intention, and an intention is the one thing foreman cannot
 * read back from the world. It lives in a file the operator edits through
 * `foreman policy` or the Foreman pane, so it survives a restart and both front ends
 * write it through `updatePolicy` in `policy-file.ts`. The dispatcher writes it
 * too, to drop a scope whose task or epic is closed or gone.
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

export const STEPS = ["author", "climb", "review", "publish", "land"] as const;
export type Step = (typeof STEPS)[number];

/**
 * What the fleet does with a step by itself.
 *
 * - `on`: the dispatcher takes the step as soon as a task reaches it.
 * - `ask`: the dispatcher takes no action and reports the task as waiting for
 *   one approval; `foreman approve` sets the task's own mode for the step to
 *   `on`.
 * - `off`: nothing happens, and the step is not reported.
 */
export const STEP_MODES = ["on", "ask", "off"] as const;
export type StepMode = (typeof STEP_MODES)[number];

/** The modes one scope (a task or epic) holds, by step; absent means unset there. */
export const StepModes = S.Struct({
  author: S.optional(S.Literals(STEP_MODES)),
  climb: S.optional(S.Literals(STEP_MODES)),
  review: S.optional(S.Literals(STEP_MODES)),
  publish: S.optional(S.Literals(STEP_MODES)),
  land: S.optional(S.Literals(STEP_MODES)),
});
export type StepModes = typeof StepModes.Type;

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
 * One project's own settings. A step set here replaces the fleet default for
 * that project's tasks; a paused project takes no step; `tracker` names where
 * the project's tasks live.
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
  paused: S.optional(S.Boolean),
  /** Absent means `tasks`. */
  tracker: S.optional(S.Literals(TRACKERS)),
  /** The Linear team key and Linear project name; set with the `linear` tracker. */
  linear: S.optional(LinearPlace),
  /** How a land block that lands by pull request treats the PR. Absent means `PULL_REQUEST_DEFAULTS`. */
  pullRequest: S.optional(PullRequestPolicy),
  steps: S.optional(StepModes),
  /** The recurring patterns this project keeps, filed from a template on a cadence. */
  schedules: S.optional(S.Array(Schedule)),
});
export type ProjectPolicy = typeof ProjectPolicy.Type;

export const Policy = S.Struct({
  /** Suspends every step without forgetting them. */
  paused: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(false))),
  /** How many agents may be working at once. */
  slots: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(3))),
  /** The machine-wide heavy queue (`docs/heavy.md`): how many heavy commands run at once. */
  heavy: S.Struct({
    slots: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(1))),
  }).pipe(S.withDecodingDefault(Effect.succeed({}))),
  default: S.Struct({
    author: S.Literals(STEP_MODES),
    climb: S.Literals(STEP_MODES),
    review: S.Literals(STEP_MODES),
    // A policy file that names no `publish` step reads it as off.
    publish: S.Literals(STEP_MODES).pipe(S.withDecodingDefault(Effect.succeed("off" as const))),
    land: S.Literals(STEP_MODES),
  }).pipe(
    S.withDecodingDefault(
      Effect.succeed({
        author: "off",
        climb: "off",
        review: "off",
        publish: "off",
        land: "off",
      }),
    ),
  ),
  /**
   * A mode for any step, on one epic or task, keyed by the item's id. The most
   * specific one set wins: the task's own, then its nearest epic's, then outer
   * epics', then its project's, then `default`. A scope can narrow as well as
   * widen (`off` on an epic while the project is `on`).
   */
  scopes: S.Record(S.String, StepModes).pipe(S.withDecodingDefault(Effect.succeed({}))),
  /**
   * The operator's own order for the dispatch queue: task ids the queue takes
   * first, in this order, ahead of its own ranking. The dispatcher drops an id
   * once its task has started or closed.
   */
  next: S.Array(S.String).pipe(S.withDecodingDefault(Effect.succeed([]))),
  /** Per-project overrides of `default` and `paused`, keyed by project name. */
  projects: S.Record(S.String, ProjectPolicy).pipe(S.withDecodingDefault(Effect.succeed({}))),
});
export type Policy = typeof Policy.Type;

/** The policy with no file: the fleet takes no step until the operator says so. */
export const DEFAULT_POLICY: Policy = S.decodeSync(Policy)({});

/**
 * What a tick may do under a policy.
 *
 * - `running`: a step or a scope mode is on, so the tick settles, tidies,
 *   reclaims, recovers and fills.
 * - `paused`: the operator stopped the fleet; scope modes are kept for later.
 * - `idle`: every step is off at every level, so no step could run.
 *
 * Only `running` writes to the world. The other two read and publish.
 */
export const MODES = ["running", "paused", "idle"] as const;
export type Mode = (typeof MODES)[number];

/** What `step` is set to for `project`: its own entry, else the fleet default. */
export const modeFor = (policy: Policy, project: string, step: Step): StepMode =>
  policy.projects[project]?.steps?.[step] ?? policy.default[step];

/** Every step's mode for `project`, by `modeFor`. */
export const stepModesFor = (policy: Policy, project: string): Record<Step, StepMode> => ({
  author: modeFor(policy, project, "author"),
  climb: modeFor(policy, project, "climb"),
  review: modeFor(policy, project, "review"),
  publish: modeFor(policy, project, "publish"),
  land: modeFor(policy, project, "land"),
});

/**
 * Running when any project could take a step: a default step is on, an
 * unpaused project overrides a step to something other than off, or a scope
 * holds a mode for a task or epic. The global pause wins over all of it.
 */
export const modeOf = (policy: Policy): Mode =>
  policy.paused
    ? "paused"
    : STEPS.some((step) => policy.default[step] !== "off") ||
        Object.values(policy.projects).some(
          (entry) =>
            !entry.paused && STEPS.some((step) => (entry.steps?.[step] ?? "off") !== "off"),
        ) ||
        Object.values(policy.scopes).some((modes) =>
          STEPS.some((step) => (modes[step] ?? "off") !== "off"),
        )
      ? "running"
      : "idle";

/** Why a step may or may not run for a task. */
export type Permit =
  | { readonly _tag: "Denied" }
  /** The step runs: a scope set it `on`, or the project or default did. */
  | { readonly _tag: "Run"; readonly scope: string | undefined }
  /** The step waits for one approval: its mode is `ask` where the task stands. */
  | { readonly _tag: "Ask"; readonly scope: string | undefined };

/**
 * The scopes a task's modes read, most specific first: its own id, then each
 * epic out to the root. Keyed by task id, built per reading, since an epic's
 * descendants change as work is filed.
 */
export type ScopeChains = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * The mode of `step` where `task` stands, and the scope that decided it:
 * the task's own, then its nearest epic's, then outer epics', then its
 * project's, then the default. The scope is absent when the project or the
 * default decided.
 */
export const modeForTask = (
  policy: Policy,
  chain: ReadonlyArray<string>,
  task: { readonly project: string },
  step: Step,
): { readonly mode: StepMode; readonly scope: string | undefined } => {
  for (const scope of chain) {
    const mode = policy.scopes[scope]?.[step];
    if (mode !== undefined) return { mode, scope };
  }
  return { mode: modeFor(policy, task.project, step), scope: undefined };
};

/** The task's scope chain, or its own id when the reading built none for it. */
export const chainFor = (chains: ScopeChains, id: string): ReadonlyArray<string> =>
  chains.get(id) ?? [id];

/**
 * Whether `step` may run for `task` without the operator. The task's scope
 * chain (`chainFor`) orders the levels; a paused fleet or project denies
 * every step.
 */
export const permit = (
  policy: Policy,
  chains: ScopeChains,
  task: { readonly id: string; readonly project: string },
  step: Step,
): Permit => {
  if (policy.paused || policy.projects[task.project]?.paused) return { _tag: "Denied" };
  const { mode, scope } = modeForTask(policy, chainFor(chains, task.id), task, step);
  return mode === "on"
    ? { _tag: "Run", scope }
    : mode === "ask"
      ? { _tag: "Ask", scope }
      : { _tag: "Denied" };
};

/**
 * The chain of scopes a task's modes read: its own id, then each epic out to
 * the root, walked through the tracker's lookups. A parent the tracker has no
 * item for ends the walk; a parent seen already (a cycle) does too.
 */
export const scopeChainOf = <E>(
  item: Pick<Item, "id" | "parent">,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ReadonlyArray<string>, E> =>
  Effect.gen(function* () {
    const chain = [item.id];
    const seen = new Set([item.id]);
    let parent = item.parent;
    while (Option.isSome(parent) && !seen.has(parent.value)) {
      seen.add(parent.value);
      const found = yield* lookup(parent.value);
      if (Option.isNone(found)) break;
      chain.push(found.value.id);
      parent = found.value.parent;
    }
    return chain;
  });

/**
 * Each task's scope chain (`scopeChainOf`).
 *
 * Tasks share their epics, so each epic is asked of the tracker once for the
 * whole set: a queue of thousands of tasks under a few hundred epics would
 * otherwise read the same epic once per task.
 */
export const scopeChainsOf = <E>(
  items: ReadonlyArray<Pick<Item, "id" | "parent">>,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ScopeChains, E> => {
  const answered = new Map<string, Option.Option<Item>>();
  const once = (id: string) => {
    const known = answered.get(id);
    return known !== undefined
      ? Effect.succeed(known)
      : Effect.tap(lookup(id), (found) => Effect.sync(() => answered.set(id, found)));
  };
  return Effect.forEach(items, (item) =>
    Effect.map(scopeChainOf(item, once), (chain) => [item.id, chain] as const),
  ).pipe(Effect.map((entries): ScopeChains => new Map(entries)));
};

const FINISHED: ReadonlySet<string> = new Set(["done", "canceled"]);

/** The scope ids whose task or epic is closed (`done`/`canceled`) or gone from the tracker. */
export const closedScopeIds = <E>(
  policy: Policy,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ReadonlyArray<string>, E> =>
  Effect.forEach(Object.keys(policy.scopes), (scope) =>
    Effect.map(lookup(scope), (item) =>
      Option.isSome(item) && !FINISHED.has(item.value.status) ? [] : [scope],
    ),
  ).pipe(Effect.map((rows) => rows.flat()));

/**
 * The policy with each scope in `closed` dropped.
 *
 * This is the dispatcher's only write to the policy file. It keeps no count,
 * so a lost or repeated write costs nothing, and it stops a finished task's
 * approval from authorising it after a reopen, and finished scopes from
 * keeping an idle fleet `running`.
 */
export const dropClosedScopes = (policy: Policy, closed: ReadonlySet<string>): Policy => ({
  ...policy,
  scopes: Object.fromEntries(Object.entries(policy.scopes).filter(([id]) => !closed.has(id))),
});

/** The task ids in `policy.next` that no longer wait: started, closed or gone. */
export const spentNextIds = <E>(
  policy: Policy,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ReadonlyArray<string>, E> =>
  Effect.forEach(policy.next, (id) =>
    Effect.map(lookup(id), (item) =>
      Option.isSome(item) && item.value.status === "open" ? [] : [id],
    ),
  ).pipe(Effect.map((rows) => rows.flat()));

/** The policy with `ids` taken out of the operator's order. */
export const dropNext = (policy: Policy, ids: ReadonlySet<string>): Policy => ({
  ...policy,
  next: policy.next.filter((id) => !ids.has(id)),
});

/** The policy with the operator's order set to `ids`, repeats dropped; none clears it. */
export const setNext = (policy: Policy, ids: ReadonlyArray<string>): Policy => ({
  ...policy,
  next: [...new Set(ids)],
});

/** Sets one step's mode for one scope, a task or epic. */
export const setScopeStep = (
  policy: Policy,
  scope: string,
  step: Step,
  mode: StepMode,
): Policy => ({
  ...policy,
  scopes: { ...policy.scopes, [scope]: { ...policy.scopes[scope], [step]: mode } },
});

/**
 * Drops one scope's mode for `step`, or all its modes when `step` is absent.
 * An emptied scope goes with its entry. A scope the policy holds nothing for
 * changes nothing.
 */
export const clearScope = (policy: Policy, scope: string, step: Step | undefined): Policy => {
  const modes = policy.scopes[scope];
  if (modes === undefined) return policy;
  const next =
    step === undefined ? {} : (({ [step]: _dropped, ...rest }: StepModes) => rest)(modes);
  const { [scope]: _gone, ...others } = policy.scopes;
  return {
    ...policy,
    scopes: Object.keys(next).length === 0 ? others : { ...others, [scope]: next },
  };
};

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
    next.pullRequest === undefined &&
    Object.keys(next.steps ?? {}).length === 0 &&
    (next.schedules ?? []).length === 0;
  return { ...policy, projects: empty ? others : { ...others, [project]: next } };
};

/** Pauses or resumes one project. Resuming removes the flag rather than storing `false`. */
export const pauseProject = (policy: Policy, project: string, paused: boolean): Policy =>
  editProject(policy, project, ({ paused: _was, ...rest }) =>
    paused ? { ...rest, paused } : rest,
  );

/** Sets one step for one project, replacing the fleet default there. */
export const setProjectStep = (
  policy: Policy,
  project: string,
  step: Step,
  mode: StepMode,
): Policy =>
  editProject(policy, project, (entry) => ({ ...entry, steps: { ...entry.steps, [step]: mode } }));

/**
 * Drops a project's step and pause settings, so it follows the fleet default
 * again. The registration, the tracker and pull-request choices stay: they say where the tasks
 * live and how they land, not settings with a fleet default.
 */
export const clearProject = (policy: Policy, project: string): Policy =>
  editProject(
    policy,
    project,
    ({ checkout, removing, tracker, linear, pullRequest, schedules }) => ({
      ...(checkout === undefined ? {} : { checkout }),
      ...(removing === undefined ? {} : { removing }),
      ...(tracker === undefined ? {} : { tracker }),
      ...(linear === undefined ? {} : { linear }),
      ...(pullRequest === undefined ? {} : { pullRequest }),
      // A schedule is the operator's intention for the project, like its tracker:
      // clearing the step overrides must not drop it.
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
