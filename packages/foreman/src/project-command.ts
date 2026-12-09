import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Option, SubscriptionRef } from "effect";
import { resolve } from "node:path";
import { Dispatcher, underWay } from "./dispatcher/index.ts";
import { NoTracker, Refused, WorkUnderWay } from "./errors.ts";
import { projectServices, services } from "./host.ts";
import {
  markRemoving,
  registerProject,
  TRACKERS,
  type TrackerName,
  unregisterProjects,
} from "./policy.ts";
import { policyPath, readPolicy, updatePolicy } from "./policy-file.ts";
import { folderName } from "./projects.ts";
import {
  type ProjectRegistration,
  type ProjectRemoval,
  type RemoveMode,
  registrationsOf,
} from "./project-view.ts";
import { Repository } from "./repository.ts";

/**
 * `foreman project`: the registry of the projects foreman works in.
 *
 * A project is registered by its entry in the policy file: `checkout` says
 * where, and the entry's other settings stay when the registration drops. Every
 * write goes through `updatePolicy`, so the dispatcher reads it on its next
 * tick. The verbs are exported Effects the CLI and the UI contract both call.
 */

/** Project names are tasks project names, which tracker ids embed. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The registered projects, with each one's tracker. */
export const projectList = Effect.suspend(() => readPolicy(policyPath())).pipe(
  Effect.map(({ policy }): ReadonlyArray<ProjectRegistration> => registrationsOf(policy)),
);

/**
 * Registers the checkout at `path`.
 *
 * The tracker is never guessed: `tracker` sets it, else the one the project
 * already has when it was registered before, else `github` when the checkout's
 * origin is on GitHub, else the command refuses and names the choices. A
 * `linear` project needs a Linear team and project, which `foreman policy
 * tracker linear` sets, so it can only be registered once it has them.
 */
export const projectAdd = (input: {
  readonly path: string;
  readonly name: Option.Option<string>;
  readonly tracker: Option.Option<TrackerName>;
}) =>
  Effect.gen(function* () {
    const repository = yield* Repository;
    const path = resolve(input.path);
    const checkout = yield* repository.checkoutOf(path);
    if (checkout === undefined) {
      return yield* new Refused({ detail: `${path} is not a git checkout` });
    }
    if (checkout !== path) {
      return yield* new Refused({
        detail: `${path} is inside the checkout ${checkout}: register that folder instead`,
      });
    }
    const name = Option.getOrElse(input.name, () => folderName(path));
    if (!NAME.test(name)) {
      return yield* new Refused({
        detail: `${name} cannot name a project (letters, digits, . _ - only): pass --name`,
      });
    }
    const { policy: before } = yield* readPolicy(policyPath());
    const known = before.projects[name];
    if (known?.checkout !== undefined && known.checkout !== path) {
      return yield* new Refused({ detail: `${name} is already registered at ${known.checkout}` });
    }
    const sameCheckout = registrationsOf(before).find((one) => one.checkout === path);
    if (sameCheckout !== undefined && sameCheckout.name !== name) {
      return yield* new Refused({
        detail: `${path} is already registered as ${sameCheckout.name}`,
      });
    }
    const remote = yield* repository.remoteUrl(path);
    const tracker =
      Option.getOrUndefined(input.tracker) ??
      known?.tracker ??
      (isGithub(remote) ? "github" : undefined);
    if (tracker === undefined) {
      return yield* new NoTracker({
        project: name,
        detail: `${name} has no GitHub remote to take a tracker from: pass --tracker ${TRACKERS.join("|")}`,
      });
    }
    if (tracker === "linear" && known?.linear === undefined) {
      return yield* new Refused({
        detail: `a linear project needs its team and project: run foreman policy tracker linear --project ${name} --team <key> --linear-project <name>, then add it`,
      });
    }
    const after = yield* updatePolicy(policyPath(), (policy) =>
      registerProject(policy, name, path, tracker),
    );
    return registrationsOf(after).find((one) => one.name === name)!;
  });

/**
 * Removes a project from the registry, or starts to.
 *
 * With nothing under way the registration drops at once. With work under way
 * it refuses, unless `stop` ends the foreman agents there first, or `drain`
 * marks the project so it takes no new work and the dispatcher drops the
 * registration when nothing is left. Only `checkout` and the mark clear: the
 * tracker, pipeline, schedules and tasks stay, so adding the project restores it.
 */
export const projectRemove = (input: { readonly name: string; readonly mode: RemoveMode }) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    yield* dispatcher.read;
    const state = yield* SubscriptionRef.get(dispatcher.state);
    if (state.policy.projects[input.name]?.checkout === undefined) {
      return yield* new Refused({ detail: `${input.name} is not a registered project` });
    }
    const { tasks, workers } = underWay(state, input.name);
    if (tasks.length === 0 && workers.length === 0) {
      return yield* dropped(input.name, []);
    }
    switch (input.mode) {
      case "refuse":
        return yield* new WorkUnderWay({
          project: input.name,
          tasks: tasks.map((task) => task.id),
          directories: workers.map((worker) => worker.directory),
          detail: `${input.name} has work under way (${[
            ...tasks.map((task) => task.id),
            ...workers.map((worker) => `a worker in ${worker.directory}`),
          ].join(", ")}): remove it with --stop to end its agents now, or --drain to let it finish`,
        });
      case "drain":
        yield* updatePolicy(policyPath(), (policy) => markRemoving(policy, input.name));
        return { outcome: "Draining", name: input.name, stopped: [] } satisfies ProjectRemoval;
      case "stop": {
        // Only foreman's own agents: a hand worker is a person's terminal.
        const targets = [...state.working, ...state.review, ...state.decisions].filter(
          ({ task, worker }) => task.project === input.name && worker?.owner === "foreman",
        );
        const stopped = [...new Set(targets.map(({ task }) => task.id))];
        yield* Effect.forEach(
          [...new Map(targets.map((target) => [target.task.id, target] as const)).values()],
          ({ task, worker }) =>
            dispatcher.kill({ task, worker }, Option.some(`${input.name} was removed`)),
        );
        return yield* dropped(input.name, stopped);
      }
    }
  });

const dropped = (name: string, stopped: ReadonlyArray<string>) =>
  updatePolicy(policyPath(), (policy) => unregisterProjects(policy, [name])).pipe(
    Effect.as({ outcome: "Removed", name, stopped } satisfies ProjectRemoval),
  );

const isGithub = (remote: string | undefined) =>
  remote !== undefined && /github\.com[:/]/.test(remote);

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

const row = (project: ProjectRegistration) =>
  `${project.name}  ${project.tracker}  ${project.checkout}${project.removing ? "  (removing)" : ""}`;

const list = Command.make("list", { json }, ({ json }) =>
  projectList.pipe(
    Effect.flatMap((projects) =>
      json
        ? Console.log(JSON.stringify(projects, null, 2))
        : projects.length === 0
          ? Console.log("no project is registered: foreman project add <checkout>")
          : Effect.forEach(projects, (project) => Console.log(row(project)), { discard: true }),
    ),
  ),
).pipe(Command.withDescription("List the registered projects"));

const add = Command.make(
  "add",
  {
    path: Argument.String("path").pipe(Argument.withDescription("The project's git checkout")),
    name: Flag.String("name").pipe(
      Flag.withDescription("The project's name; the checkout's folder name when absent"),
      Flag.optional,
    ),
    tracker: Flag.Literals("tracker", TRACKERS).pipe(
      Flag.withDescription(
        "Where the project's tasks live; github when the checkout has a GitHub remote, else required",
      ),
      Flag.optional,
    ),
  },
  (args) =>
    projectAdd(args).pipe(Effect.flatMap((project) => Console.log(`registered ${row(project)}`))),
).pipe(
  Command.withDescription(
    "Register a checkout: its tasks are handled whether or not a space is open",
  ),
  Command.provide(projectServices),
);

const remove = Command.make(
  "remove",
  {
    name: Argument.String("name").pipe(Argument.withDescription("The registered project")),
    stop: Flag.Boolean("stop").pipe(
      Flag.withDefault(false),
      Flag.withDescription("End the project's agents now, then remove it"),
    ),
    drain: Flag.Boolean("drain").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Take no new work; remove it when nothing is left"),
    ),
  },
  (args) =>
    Effect.gen(function* () {
      if (args.stop && args.drain) {
        return yield* new Refused({
          detail: "--stop and --drain are two ways to remove: pick one",
        });
      }
      const removal = yield* projectRemove({
        name: args.name,
        mode: args.stop ? "stop" : args.drain ? "drain" : "refuse",
      });
      yield* Console.log(
        removal.outcome === "Draining"
          ? `${removal.name}: draining; its registration drops when nothing is left`
          : `${removal.name}: removed${removal.stopped.length > 0 ? `; ended the agents of ${removal.stopped.join(", ")}` : ""}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Remove a project from the registry; its tracker, pipeline, schedules and tasks stay",
  ),
  Command.provide(services),
);

export const projectCommand = Command.make("project", {}).pipe(
  Command.withDescription(`Read and change the registry of projects (${policyPath()})`),
  Command.withSubcommands([list, add, remove]),
);
