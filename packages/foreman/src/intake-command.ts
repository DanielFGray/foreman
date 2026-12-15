import { Argument, Command } from "effect/cli";
import { Console, Effect } from "effect";
import { FleetError } from "./errors.ts";
import { Fleet } from "./fleet.ts";
import { type Ladder, type Seat, accountOf } from "./ladder.ts";
import { intakeServices } from "./host.ts";
import { breakLabel } from "./format.ts";
import { projectSet } from "./projects.ts";
import { Prompts } from "./prompt.ts";
import { Paths } from "./paths.ts";
import { intakeRungOf } from "./policy.ts";
import { readPolicy } from "./policy-file.ts";
import { Quota, breakOf, exhausted } from "./quota.ts";
import { readLadder } from "./registry.ts";

/**
 * `foreman intake <project> [words...]`: puts what the operator wants done in
 * front of the project's intake agent, which interviews them and files tasks.
 * The agent is started in the project's checkout, or, when one is already
 * live, sent the words. Prints the terminal it runs in.
 *
 * The agent runs on a rung of the registry, chosen by `intakeRungOf`. A rung
 * that is disabled, or whose account is spent or on break, refuses the run
 * with the reason: the operator asked for it now, so it does not wait.
 */
const project = Argument.String("project").pipe(
  Argument.withDescription("The project, named by its checkout's folder"),
);

const words = Argument.String("words").pipe(
  Argument.withDescription("What needs doing, in plain words"),
  Argument.atLeast(0),
);

/** The rung an intake for `project` runs on: named by the policy, present in the ladder, enabled. */
export const intakeSeatOf = (
  rungs: Ladder,
  rungName: string | undefined,
  project: string,
): Seat | string => {
  if (rungName === undefined)
    return `${project} has no intake rung: foreman policy intake <rung> [--project ${project}]`;
  const rung = rungs.find((candidate) => candidate.name === rungName);
  if (rung === undefined) return `intake rung ${rungName} is not in the ladder`;
  if (!rung.enabled)
    return `intake rung ${rungName} is disabled: foreman ladder enable ${rungName}`;
  return rung;
};

export const intakeCommand = Command.make("intake", { project, words }, (input) =>
  Effect.gen(function* () {
    const fleet = yield* Fleet;
    const { policy } = yield* readPolicy((yield* Paths).policy);
    const found = projectSet(policy).find((candidate) => candidate.name === input.project);
    if (found === undefined) {
      return yield* new FleetError({
        operation: "intake",
        detail: `${input.project} is not a registered project: foreman project add <checkout>`,
      });
    }
    const ladder = yield* readLadder;
    const resolved = intakeSeatOf(ladder, intakeRungOf(policy, input.project), input.project);
    if (typeof resolved === "string") {
      return yield* new FleetError({ operation: "intake", detail: resolved });
    }
    yield* refuseIfHeld(resolved);
    const instructions = yield* (yield* Prompts).template("intake", { project: input.project });
    const result = yield* fleet.intake({
      project: input.project,
      checkout: found.directory,
      seat: resolved,
      instructions,
      words: input.words.join(" "),
    });
    yield* Console.log(
      result.started
        ? `intake ${input.project}: started in hc terminal ${result.address}`
        : `intake ${input.project}: sent to the live agent in hc terminal ${result.address}`,
    );
  }),
).pipe(
  Command.withDescription(
    "Tell a project's intake agent what needs doing; it asks questions, then files tasks",
  ),
  Command.provide(intakeServices),
);

/**
 * Fails when the seat's account has no allowance now. An account whose reading
 * fails is not held, the same rule the tick's break notes use.
 */
const refuseIfHeld = (seat: Seat) =>
  Effect.gen(function* () {
    const quota = yield* Quota;
    const usage = yield* quota.usage(seat.spends).pipe(Effect.option);
    if (usage._tag === "None") return;
    const now = new Date();
    const account = accountOf(seat);
    if (exhausted(usage.value)) {
      return yield* new FleetError({
        operation: "intake",
        detail: `${account} has no allowance left, so ${seat.name} cannot start intake`,
      });
    }
    const onBreak = breakOf(usage.value, now);
    if (onBreak !== undefined) {
      return yield* new FleetError({
        operation: "intake",
        detail: `${account} is ${breakLabel(onBreak, now)}, so ${seat.name} cannot start intake`,
      });
    }
  });
