import { Argument, Command, Flag } from "effect/cli";
import { Effect, FileSystem, Option } from "effect";
import { store } from "tasks";
import { reuseGreen, reuseMessage } from "./heavy-reuse.ts";
import { recordHeavyRun } from "./heavy-records.ts";
import { heavyHeld, runInherited, runtimeDir, withHeavySlot } from "./heavy-queue.ts";
import { policyPath, readPolicy } from "./policy-file.ts";

/**
 * `foreman heavy [--label <text>] -- <command> [args...]`: runs a heavy
 * command (a project's verify, a full test suite, a large build) when the
 * machine has a slot for it, and otherwise waits in line (`docs/heavy.md`).
 * The process exits with the command's own status.
 */

const label = Flag.String("label").pipe(
  Flag.withDescription("Names the run in the waiting message and its record"),
  Flag.optional,
);

const force = Flag.Boolean("force").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Run even when a green run of this command on this tree is on record"),
);

const argv = Argument.String("command").pipe(
  Argument.withDescription("The command and its arguments, after `--`"),
  Argument.atLeast(1),
);

/** The slot count the policy file states now. A file that does not read gives the default. */
const slotsNow = readPolicy(policyPath()).pipe(
  Effect.map(({ policy }) => policy.heavy.slots),
  Effect.orElseSucceed(() => 1),
);

export const heavyCommand = Command.make("heavy", { label, force, argv }, (input) =>
  Effect.gen(function* () {
    const cwd = process.cwd();
    const fs = yield* FileSystem.FileSystem;
    const reused =
      input.force || heavyHeld()
        ? undefined
        : yield* reuseGreen({
            argv: input.argv,
            cwd,
            label: Option.getOrNull(input.label),
          }).pipe(Effect.provide(store));
    if (reused !== undefined) {
      process.stderr.write(`${reuseMessage(reused)}\n`);
      process.exitCode = 0;
      return;
    }
    const code = yield* withHeavySlot(
      {
        argv: input.argv,
        cwd,
        label: Option.getOrNull(input.label),
        runtime: runtimeDir(),
        slots: slotsNow.pipe(Effect.provideService(FileSystem.FileSystem, fs)),
        say: (text) => process.stderr.write(`${text}\n`),
        record: (row) => recordHeavyRun(row).pipe(Effect.provide(store)),
      },
      (launch) => runInherited(launch.wrap(input.argv), cwd, launch.env),
      (code) => code,
    );
    process.exitCode = code;
  }),
).pipe(
  Command.withDescription(
    "Run a heavy command when the machine has a slot for it, waiting in line otherwise",
  ),
);
