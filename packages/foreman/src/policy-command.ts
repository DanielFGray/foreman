import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option, Schema } from "effect";
import {
  CLOSED_PULL_REQUESTS,
  modeOf,
  pauseProject,
  PULL_REQUEST_REVIEWS,
  setFallback,
  setIntake,
  setMode,
  setPullRequest,
  setProjectTracker,
  Policy,
  TRACKERS,
  type Policy as PolicyType,
} from "./policy.ts";
import { policyPath, readPolicy, updatePolicy } from "./policy-file.ts";
import { startCheckup } from "./checkup.ts";
import { Linear } from "./linear.ts";
import { checkPlace } from "./linear-tracker.ts";
import { PolicyError, TrackerError } from "./errors.ts";

/**
 * `foreman policy`: read and change the fleet's slots, fallback and project
 * settings.
 *
 * Every subcommand writes through `updatePolicy` and prints the policy that
 * results, so the Foreman pane and a person at the shell change the file the
 * same way and see the same answer. The dispatcher reads the file on its next
 * tick.
 */

/** Stop every step until resumed; with `project`, stop that project only. */
export const policyPause = (input: { readonly project: Option.Option<string> }) =>
  updatePolicy(policyPath(), (policy) =>
    Option.match(input.project, {
      onNone: () => setMode(policy, "paused"),
      onSome: (project) => pauseProject(policy, project, true),
    }),
  );

/**
 * Undo pause or drain; with `project`, resume that project only.
 *
 * A fleet-wide resume of a held fleet also starts the day's checkup, after the
 * write: a checkup that cannot start fails the call and leaves the fleet
 * running.
 */
export const policyResume = (input: { readonly project: Option.Option<string> }) =>
  Effect.gen(function* () {
    const before = yield* readPolicy(policyPath());
    const policy = yield* updatePolicy(policyPath(), (policy) =>
      Option.match(input.project, {
        onNone: () => setMode(policy, "running"),
        onSome: (project) => pauseProject(policy, project, false),
      }),
    );
    if (Option.isNone(input.project) && modeOf(before.policy) !== "running") {
      yield* startCheckup.pipe(
        Effect.mapError(
          (error) =>
            new PolicyError({
              detail: `the fleet is running, but the checkup did not start: ${error.detail}`,
            }),
        ),
      );
    }
    return policy;
  });

/** Finish the work under way and start nothing new from the queue or fallback. */
export const policyDrain = () =>
  updatePolicy(policyPath(), (policy) => setMode(policy, "draining"));

/** Set how many agents may work at once. */
export const policySlots = (input: { readonly count: number }) =>
  updatePolicy(policyPath(), (policy) => ({ ...policy, slots: input.count }));

/** Set how many heavy commands may run at once, machine-wide. */
export const policyHeavySlots = (input: { readonly count: number }) =>
  updatePolicy(policyPath(), (policy) => ({
    ...policy,
    heavy: { ...policy.heavy, slots: input.count },
  }));

/** Set how many slots fallback may fill from the task list. */
export const policyFallback = (input: { readonly count: number }) =>
  updatePolicy(policyPath(), (policy) => setFallback(policy, input.count));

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

const pause = Command.make("pause", { project: projectFlag }, ({ project }) =>
  policyPause({ project }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription("Stop the fleet until resumed; with --project, stop that project only"),
);

const resume = Command.make("resume", { project: projectFlag }, ({ project }) =>
  policyResume({ project }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription(
    "Return the fleet to running from paused or draining, and start the day's checkup; with --project, resume that project only",
  ),
);

const drain = Command.make("drain", {}, () => policyDrain().pipe(Effect.flatMap(print))).pipe(
  Command.withDescription(
    "Finish the work under way and start nothing new; resume returns the fleet to running",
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

const nonNegative = Argument.Int("count").pipe(
  Argument.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
);

const slots = Command.make("slots", { count }, ({ count }) =>
  policySlots({ count }).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("Set how many agents may work at once"));

const fallback = Command.make("fallback", { count: nonNegative }, ({ count }) =>
  policyFallback({ count }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription(
    "Set how many slots fallback may fill from the top of the task list while no queued task is ready and quota is spare; 0 disables fallback",
  ),
);

const heavySlots = Command.make("heavy-slots", { count }, ({ count }) =>
  policyHeavySlots({ count }).pipe(Effect.flatMap(print)),
).pipe(
  Command.withDescription(
    "Set how many heavy commands (`foreman heavy`) may run at once on this machine",
  ),
);

/**
 * `foreman policy intake <rung> [--project p]`: the ladder rung the intake agent
 * runs on, for one project or, without `--project`, the fleet default.
 */
const intake = Command.make(
  "intake",
  { rung: Argument.String("rung"), project: projectFlag },
  ({ rung, project }) => write((policy) => setIntake(policy, Option.getOrUndefined(project), rung)),
).pipe(
  Command.withDescription(
    "Choose the ladder rung a project's intake agent runs on; without --project, the fleet default",
  ),
);

export const policyCommand = Command.make("policy", {}).pipe(
  Command.withDescription(`Read and change what the fleet may do by itself (${policyPath()})`),
  Command.withSubcommands([
    show,
    pause,
    drain,
    resume,
    pullRequest,
    tracker,
    slots,
    fallback,
    heavySlots,
    intake,
  ]),
);

const write = (edit: (policy: PolicyType) => PolicyType) =>
  updatePolicy(policyPath(), edit).pipe(Effect.flatMap(print));

const print = (policy: PolicyType) =>
  Schema.encodeEffect(Policy)(policy).pipe(
    Effect.flatMap((encoded) => Console.log(JSON.stringify(encoded, null, 2))),
  );
