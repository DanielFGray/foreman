import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option, Schema } from "effect";
import {
  CLOSED_PULL_REQUESTS,
  clearProject,
  clearScope,
  pauseProject,
  PULL_REQUEST_REVIEWS,
  setPullRequest,
  setProjectStep,
  setProjectTracker,
  setScopeStep,
  Policy,
  STEP_MODES,
  STEPS,
  TRACKERS,
  type Policy as PolicyType,
  type Step,
  type StepMode,
} from "./policy.ts";
import { policyPath, readPolicy, updatePolicy } from "./policy-file.ts";
import { Records } from "./records.ts";
import { Linear } from "./linear.ts";
import { checkPlace } from "./linear-tracker.ts";
import { Refused, TrackerError } from "./errors.ts";

/**
 * `foreman policy`: read and change what the fleet may do by itself.
 *
 * Every subcommand writes through `updatePolicy` and prints the policy that
 * results, so the Foreman pane and a person at the shell change the file the
 * same way and see the same answer. The dispatcher reads the file on its next
 * tick. The pane's verbs (set, clear, slots, pause, resume) are exported
 * Effects the CLI and the coming UI contract both call.
 */

/**
 * Set one step's mode: for the whole fleet, for one project's tasks with
 * `project`, or for one epic or task with `scope`. A scope the tracker has no
 * item for is refused at write time, so a typo cannot leave a mode that
 * silently reaches nothing.
 */
export const policySet = (input: {
  readonly step: Step;
  readonly setting: StepMode;
  readonly project: Option.Option<string>;
  readonly scope: Option.Option<string>;
}) =>
  Effect.gen(function* () {
    if (Option.isSome(input.scope)) {
      const id = input.scope.value;
      const records = yield* Records;
      const found = yield* records.lookup(id);
      if (Option.isNone(found))
        return yield* new TrackerError({
          command: "policy set",
          detail: `no task or epic ${id} in any tracker`,
        });
      return yield* updatePolicy(policyPath(), (policy) =>
        setScopeStep(policy, id, input.step, input.setting),
      );
    }
    return yield* updatePolicy(policyPath(), (policy) =>
      Option.match(input.project, {
        onNone: () => ({ ...policy, default: { ...policy.default, [input.step]: input.setting } }),
        onSome: (project) => setProjectStep(policy, project, input.step, input.setting),
      }),
    );
  });

/** Stop every step until resumed; with `project`, stop that project only. */
export const policyPause = (input: { readonly project: Option.Option<string> }) =>
  updatePolicy(policyPath(), (policy) =>
    Option.match(input.project, {
      onNone: () => ({ ...policy, paused: true }),
      onSome: (project) => pauseProject(policy, project, true),
    }),
  );

/** Undo pause; with `project`, resume that project only. */
export const policyResume = (input: { readonly project: Option.Option<string> }) =>
  updatePolicy(policyPath(), (policy) =>
    Option.match(input.project, {
      onNone: () => ({ ...policy, paused: false }),
      onSome: (project) => pauseProject(policy, project, false),
    }),
  );

/** Set how many agents may work at once. */
export const policySlots = (input: { readonly count: number }) =>
  updatePolicy(policyPath(), (policy) => ({ ...policy, slots: input.count }));

/** Set how many heavy commands may run at once, machine-wide. */
export const policyHeavySlots = (input: { readonly count: number }) =>
  updatePolicy(policyPath(), (policy) => ({
    ...policy,
    heavy: { ...policy.heavy, slots: input.count },
  }));

/**
 * Drops what `clear` points at: a project's step and pause settings with
 * `project`, or one scope's mode for `step` (or all of them) with `scope`.
 */
export const policyClear = (input: {
  readonly project: Option.Option<string>;
  readonly scope: Option.Option<string>;
  readonly step: Option.Option<Step>;
}) =>
  Effect.gen(function* () {
    const { project, scope, step } = input;
    if (Option.isSome(scope)) {
      return yield* updatePolicy(policyPath(), (policy) =>
        clearScope(policy, scope.value, Option.getOrUndefined(step)),
      );
    }
    if (Option.isSome(project)) {
      return yield* updatePolicy(policyPath(), (policy) => clearProject(policy, project.value));
    }
    return yield* new Refused({
      detail: "name what to clear: --project <project> or --scope <task or epic>",
    });
  });

const show = Command.make("show", {}, () =>
  Effect.gen(function* () {
    const read = yield* readPolicy(policyPath());
    if (read.error !== undefined) yield* Console.error(read.error);
    yield* print(read.policy);
  }),
).pipe(Command.withDescription("Print the policy the dispatcher reads"));

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Apply to this project only; the whole fleet when absent"),
  Flag.optional,
);

const pauseOrResume = (name: "pause" | "resume") => {
  const verb = name === "pause" ? policyPause : policyResume;
  return Command.make(name, { project: projectFlag }, ({ project }) =>
    verb({ project }).pipe(Effect.flatMap(print)),
  ).pipe(
    Command.withDescription(
      name === "pause"
        ? "Stop every step until resumed; with --project, stop that project only"
        : "Undo pause; the default and the scope modes apply again; with --project, resume that project only",
    ),
  );
};

const step = Argument.Literals("step", STEPS);
const setting = Argument.Literals("setting", STEP_MODES);

const scopeFlag = Flag.String("scope").pipe(
  Flag.withDescription("Set it for one epic or task only: the most specific mode wins"),
  Flag.optional,
);

const set = Command.make("set", { step, setting, project: projectFlag, scope: scopeFlag }, (args) =>
  policySet({
    step: args.step,
    setting: args.setting,
    project: args.project,
    scope: args.scope,
  }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription(
    "Set one step: for every task, one project's tasks with --project, or one epic or task with --scope. on runs it, ask waits for one approval per task, off does nothing",
  ),
);

const clear = Command.make(
  "clear",
  {
    project: Flag.String("project").pipe(Flag.optional),
    scope: Flag.String("scope").pipe(
      Flag.withDescription("Clear one epic or task's mode, for --step or for every step"),
      Flag.optional,
    ),
    step: Flag.Literals("step", STEPS).pipe(
      Flag.withDescription("Clear the scope's mode for this step only; every step when absent"),
      Flag.optional,
    ),
  },
  (args) =>
    policyClear({ project: args.project, scope: args.scope, step: args.step }).pipe(
      Effect.flatMap(print),
    ),
).pipe(
  Command.withDescription(
    "Drop a project's step and pause settings with --project (its tracker and pull-request settings stay), or a scope's mode for --step, or all of them, with --scope",
  ),
);

const tracker = Command.make(
  "tracker",
  {
    tracker: Argument.Literals("tracker", TRACKERS).pipe(
      Argument.withDescription(
        "tasks (the local store; the default), github (the issues of the project's GitHub repo) or linear (a Linear project of a Linear team)",
      ),
    ),
    project: Flag.String("project"),
    team: Flag.String("team").pipe(
      Flag.withDescription("The Linear team key, for example ENG; needed with linear"),
      Flag.optional,
    ),
    linearProject: Flag.String("linear-project").pipe(
      Flag.withDescription("The Linear project name; needed with linear"),
      Flag.optional,
    ),
  },
  (args) =>
    Effect.gen(function* () {
      if (args.tracker !== "linear")
        return yield* write((policy) => setProjectTracker(policy, args.project, args.tracker));
      if (Option.isNone(args.team) || Option.isNone(args.linearProject))
        return yield* new TrackerError({
          command: "policy tracker linear",
          detail: "a Linear project needs --team <key> and --linear-project <name>",
        });
      const place = { team: args.team.value, project: args.linearProject.value };
      yield* checkPlace(place).pipe(Effect.provide(Linear.layer));
      return yield* write((policy) => setProjectTracker(policy, args.project, "linear", place));
    }),
).pipe(
  Command.withDescription(
    "Choose where a project's tasks live: tasks (the default), a GitHub repo's issues, or a Linear project of a Linear team, checked against Linear",
  ),
);

const pullRequest = Command.make(
  "pull-request",
  {
    project: Flag.String("project"),
    review: Flag.Literals("review", PULL_REQUEST_REVIEWS).pipe(
      Flag.withDescription(
        "comment posts the verdict as a comment review; approve posts a real approval with a second credential",
      ),
      Flag.optional,
    ),
    tokenEnv: Flag.String("token-env").pipe(
      Flag.withDescription(
        "The environment variable that holds the token an approving review runs with",
      ),
      Flag.optional,
    ),
    closed: Flag.Literals("closed", CLOSED_PULL_REQUESTS).pipe(
      Flag.withDescription("What a pull request closed without a merge does to its task"),
      Flag.optional,
    ),
  },
  (args) =>
    write((policy) =>
      setPullRequest(policy, args.project, {
        ...Option.match(args.review, { onNone: () => ({}), onSome: (review) => ({ review }) }),
        ...Option.match(args.tokenEnv, {
          onNone: () => ({}),
          onSome: (reviewTokenEnv) => ({ reviewTokenEnv }),
        }),
        ...Option.match(args.closed, { onNone: () => ({}), onSome: (closed) => ({ closed }) }),
      }),
    ),
).pipe(
  Command.withDescription(
    "Set how a project's pull-request landings post their review and treat a PR closed without a merge",
  ),
);

const count = Argument.Int("count").pipe(
  Argument.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
);

const slots = Command.make("slots", { count }, ({ count }) =>
  policySlots({ count }).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("Set how many agents may work at once"));

const heavySlots = Command.make("heavy-slots", { count }, ({ count }) =>
  policyHeavySlots({ count }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription(
    "Set how many heavy commands (`foreman heavy`) may run at once on this machine",
  ),
);

export const policyCommand = Command.make("policy", {}).pipe(
  Command.withDescription(`Read and change what the fleet may do by itself (${policyPath()})`),
  Command.withSubcommands([
    show,
    pauseOrResume("pause"),
    pauseOrResume("resume"),
    pullRequest,
    set,
    clear,
    tracker,
    slots,
    heavySlots,
  ]),
);

const write = (edit: (policy: PolicyType) => PolicyType) =>
  updatePolicy(policyPath(), edit).pipe(Effect.flatMap(print));

const print = (policy: PolicyType) =>
  Schema.encodeEffect(Policy)(policy).pipe(
    Effect.flatMap((encoded) => Console.log(JSON.stringify(encoded, null, 2))),
  );
