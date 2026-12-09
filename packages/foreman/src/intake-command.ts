import { Argument, Command } from "effect/cli";
import { Console, Effect } from "effect";
import { Settings } from "./config.ts";
import { FleetError } from "./errors.ts";
import { Fleet } from "./fleet.ts";
import { projectSet } from "./projects.ts";
import { Prompts } from "./prompt.ts";
import { Paths } from "./paths.ts";
import { readPolicy } from "./policy-file.ts";
import { intakeServices } from "./host.ts";

/**
 * `foreman intake <project> [words...]`: puts what the operator wants done in
 * front of the project's intake agent, which interviews them and files tasks.
 * The agent is started in the project's checkout, or, when one is already
 * live, sent the words. Prints the terminal it runs in.
 */
const project = Argument.String("project").pipe(
  Argument.withDescription("The project, named by its checkout's folder"),
);

const words = Argument.String("words").pipe(
  Argument.withDescription("What needs doing, in plain words"),
  Argument.atLeast(0),
);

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
      model: (yield* Settings).intakeModel,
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
