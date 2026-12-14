import { Argument, Command, Flag } from "effect/cli";
import { Console, DateTime, Effect, Option, Schema } from "effect";
import {
  addSchedule,
  isRunSchedule,
  Policy,
  removeSchedule,
  schedulesOf,
  type Policy as PolicyType,
  Schedule,
} from "./policy.ts";
import { policyPath, readPolicy, updatePolicy } from "./policy-file.ts";
import { PolicyError } from "./errors.ts";

/**
 * `foreman schedule`: read and change the recurring patterns a project keeps.
 *
 * Every write goes through `updatePolicy`, as `foreman policy` does, so the
 * dispatcher reads the change on its next tick. A schedule is the operator's
 * intention, not work: filing spends nothing until the author gate.
 */

const projectArg = Argument.String("project").pipe(
  Argument.withDescription("The project whose schedules to change"),
);

const nameArg = Argument.String("name").pipe(
  Argument.withDescription("The schedule's name; becomes the schedule:<name> label"),
);

const listProject = Argument.String("project").pipe(
  Argument.withDescription("List only this project's schedules"),
  Argument.optional,
);

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

const everyLanded = Flag.Int("every-landed").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
  Flag.optional,
  Flag.withDescription("File after this many distinct tasks land (committed or answered)"),
);

const cron = Flag.String("cron").pipe(
  Flag.withDescription(
    "Fire at this 5-field cron time (local clock: `0 9 * * 1-5` at 09:00 weekdays); the first firing is the next slot after adding, and a missed firing runs once on the next tick",
  ),
  Flag.optional,
);

const command = Flag.String("command").pipe(
  Flag.withDescription(
    "Run this shell line in the project's checkout through foreman heavy, instead of filing a task; a failure files the schedule's failure task",
  ),
  Flag.optional,
);

const title = Flag.String("title").pipe(
  Flag.optional,
  Flag.withDescription(
    "The filed task's title; may use {{ project }} and {{ since }}. Required unless --command",
  ),
);

const template = Flag.String("template").pipe(
  Flag.optional,
  Flag.withDescription(
    "The instructions file in prompts/ the filed task's author reads. Required unless --command",
  ),
);

const labels = Flag.String("label").pipe(
  Flag.withAlias("l"),
  Flag.withDescription("A label on the filed task, beside schedule:<name>; repeat it for more"),
  Flag.atLeast(0),
);

const list = Command.make("list", { project: listProject, json }, (args) =>
  Effect.gen(function* () {
    const read = yield* readPolicy(policyPath());
    if (read.error !== undefined) yield* Console.error(read.error);
    const only = Option.getOrUndefined(args.project);
    const rows =
      only === undefined
        ? Object.entries(read.policy.projects).flatMap(([project, entry]) =>
            (entry.schedules ?? []).map((schedule) => ({ project, schedule })),
          )
        : schedulesOf(read.policy, only).map((schedule) => ({ project: only, schedule }));
    if (args.json) {
      return yield* Console.log(
        JSON.stringify(
          rows.map(({ project, schedule }) => ({ project, ...schedule })),
          null,
          2,
        ),
      );
    }
    if (rows.length === 0) {
      return yield* Console.log(only === undefined ? "no schedules" : `no schedules in ${only}`);
    }
    for (const { project, schedule } of rows) {
      const labelText =
        (schedule.labels ?? []).length === 0 ? "" : ` labels ${(schedule.labels ?? []).join(",")}`;
      yield* Console.log(
        isRunSchedule(schedule)
          ? `${project}  ${schedule.name}  cron ${schedule.every.cron}  from ${schedule.every.from.toISOString()}  command ${schedule.command}${labelText}`
          : `${project}  ${schedule.name}  every-landed ${schedule.every.landed}  template ${schedule.template}  ${schedule.title}${labelText}`,
      );
    }
  }),
).pipe(Command.withDescription("Print the schedules in the policy file"));

const add = Command.make(
  "add",
  { project: projectArg, name: nameArg, everyLanded, cron, command, title, template, labels },
  (args) =>
    Effect.gen(function* () {
      const every =
        Option.isSome(args.cron) && Option.isSome(args.everyLanded)
          ? yield* new PolicyError({ detail: "give one of --cron and --every-landed, not both" })
          : Option.isNone(args.cron) && Option.isNone(args.everyLanded)
            ? yield* new PolicyError({
                detail:
                  "give a cadence: --every-landed N to file after N landings, or --cron to fire at a clock time",
              })
            : Option.isSome(args.cron)
              ? // A clock cadence starts now: the slots before it are not the
                // new schedule's, so its first firing is its next slot.
                { cron: args.cron.value, from: DateTime.formatIso(yield* DateTime.now) }
              : { landed: Option.getOrThrow(args.everyLanded) };
      const runs = Option.isSome(args.command);
      if (runs && (Option.isSome(args.title) || Option.isSome(args.template))) {
        return yield* new PolicyError({
          detail: "a --command schedule runs, it files no task: leave --title and --template out",
        });
      }
      const action = runs
        ? { command: Option.getOrThrow(args.command) }
        : Option.isSome(args.title) && Option.isSome(args.template)
          ? { title: args.title.value, template: args.template.value }
          : yield* new PolicyError({
              detail:
                "a schedule without --command files a task, so --title and --template are required",
            });
      // The cadence carries the action: a clock time runs, landings file. The
      // Schedule union refuses the same mixes on a hand-edited file.
      if ("cron" in every && !runs) {
        return yield* new PolicyError({
          detail:
            "a --cron schedule runs a command: give --command, or file on landings with --every-landed",
        });
      }
      if ("landed" in every && runs) {
        return yield* new PolicyError({
          detail:
            "a --command schedule fires at a clock time: give --cron, or file on landings with --every-landed",
        });
      }
      // Decoding gives the schedule the shape the policy file gives it back,
      // so the template is the stem whether the operator wrote retro or retro.md.
      const schedule = Schema.decodeUnknownSync(Schedule)({
        name: args.name,
        every,
        labels: args.labels,
        ...action,
      });
      yield* write((policy) => addSchedule(policy, args.project, schedule));
    }),
).pipe(
  Command.withDescription(
    "Add or replace a schedule for a project: files a task from a template after N landings, or runs a command at a cron time",
  ),
);

const remove = Command.make("remove", { project: projectArg, name: nameArg }, (args) =>
  write((policy) => removeSchedule(policy, args.project, args.name)),
).pipe(Command.withDescription("Remove one schedule of a project"));

export const scheduleCommand = Command.make("schedule", {}).pipe(
  Command.withDescription(`Read and change recurring task patterns (${policyPath()})`),
  Command.withSubcommands([list, add, remove]),
);

const write = (edit: (policy: PolicyType) => PolicyType) =>
  updatePolicy(policyPath(), edit).pipe(
    Effect.flatMap((policy) =>
      Schema.encodeEffect(Policy)(policy).pipe(
        Effect.flatMap((encoded) => Console.log(JSON.stringify(encoded, null, 2))),
      ),
    ),
  );
