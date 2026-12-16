import { Argument, Command } from "effect/cli";
import { Clock, Console, Effect } from "effect";
import { FleetError } from "./errors.ts";
import { Fleet } from "./fleet.ts";
import { type Ladder, type Seat } from "./ladder.ts";
import { Settings } from "./config.ts";
import { intakeServices } from "./host.ts";
import { breakLabel } from "./format.ts";
import { projectSet } from "./projects.ts";
import { Prompts } from "./prompt.ts";
import { Paths } from "./paths.ts";
import { intakeRungOf } from "./policy.ts";
import { readPolicy } from "./policy-file.ts";
import { Quota, type Pace, type Usage, breakOf, exhausted } from "./quota.ts";
import { readLadder } from "./registry.ts";

/**
 * `foreman intake <project> [words...]`: puts what the operator wants done in
 * front of the project's intake agent, which interviews them and files tasks.
 * The agent is started in the project's checkout, or, when one is already
 * live, sent the words. Prints the terminal it runs in.
 *
 * A new agent runs on a rung of the registry, chosen by `intakeRungOf`. A rung
 * that is disabled, or whose account is spent or on break, refuses to start an
 * agent with the reason: the operator asked for it now, so it does not wait.
 * Words for a live agent are sent whatever the rung's state.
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
    const instructions = yield* (yield* Prompts).template("intake", { project: input.project });
    const result = yield* fleet.intake({
      project: input.project,
      checkout: found.directory,
      seat: startSeat(
        yield* readLadder,
        yield* Quota,
        (yield* Settings).paceOf,
        intakeRungOf(policy, input.project),
        input.project,
      ),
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
 * The seat a new intake agent runs on: the policy's rung, resolved in the
 * ladder and checked against the quota reading. Fleet calls it only when it
 * starts an agent, so a live agent takes words whatever its rung is now.
 */
export const startSeat = (
  ladder: Ladder,
  quota: Quota["Service"],
  paceOf: (account: string) => Pace,
  rungName: string | undefined,
  project: string,
): Effect.Effect<Seat, FleetError> =>
  Effect.gen(function* () {
    const resolved = intakeSeatOf(ladder, rungName, project);
    if (typeof resolved === "string") {
      return yield* new FleetError({ operation: "intake", detail: resolved });
    }
    yield* refuseIfHeld(quota, paceOf, resolved);
    return resolved;
  });

/**
 * Fails when the seat's account has no allowance now. An account whose reading
 * fails is not held, the same rule the tick's break notes use.
 */
const refuseIfHeld = (quota: Quota["Service"], paceOf: (account: string) => Pace, seat: Seat) =>
  Effect.gen(function* () {
    const usage = yield* quota.usage(seat.spends).pipe(Effect.option);
    if (usage._tag === "None") return;
    const held = heldDetail(
      usage.value,
      seat,
      new Date(yield* Clock.currentTimeMillis),
      paceOf(usage.value.account),
    );
    if (held !== undefined) {
      return yield* new FleetError({ operation: "intake", detail: held });
    }
  });

/** Why `seat`'s account cannot take a new agent at `now`, or undefined when it can. */
export const heldDetail = (usage: Usage, seat: Seat, now: Date, pace: Pace): string | undefined => {
  if (exhausted(usage)) {
    return `${usage.account} has no allowance left, so ${seat.name} cannot start intake`;
  }
  const onBreak = breakOf(usage, now, pace);
  return onBreak === undefined
    ? undefined
    : `${usage.account} is ${breakLabel(onBreak, now)}, so ${seat.name} cannot start intake`;
};
