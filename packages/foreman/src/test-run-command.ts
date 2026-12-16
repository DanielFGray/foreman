import { Argument, Command } from "effect/cli";
import { Effect } from "effect";
import {
  closeWorld,
  openWorld,
  withEnvironment,
  worldEnvironment,
  type World,
} from "./test-world.ts";

/**
 * `foreman test-run -- <command> [args...]`: runs the command in a test world
 * (`test-world.ts`) and tears the world down when the command ends, whatever
 * the outcome, including a SIGTERM from a deadline. The exit status is the
 * command's; a world that could not be cleaned up makes it 1 when the command
 * itself passed, and every leftover is printed on stderr.
 */

const argv = Argument.String("command").pipe(
  Argument.withDescription("The command and its arguments, after `--`"),
  Argument.atLeast(1),
);

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/** How long a command has to end after SIGTERM before it is killed. */
const GRACE_MS = 5000;

/**
 * Runs `argv` in `world`, with the world's environment and the terminal's
 * stdio. The command is ended if the run is interrupted before it exits.
 */
export const runInWorld = (argv: ReadonlyArray<string>, world: World): Effect.Effect<number> =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([...argv], {
        cwd: process.cwd(),
        env: withEnvironment(process.env, worldEnvironment(world)),
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    ),
    (child) =>
      Effect.promise(async () => {
        const code = await child.exited;
        return child.signalCode === null ? code : 128 + (SIGNALS[child.signalCode] ?? 0);
      }),
    (child) => Effect.promise(() => endChild(child)),
  );

const endChild = async (child: Bun.Subprocess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exitedInTime = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(GRACE_MS).then(() => false),
  ]);
  if (!exitedInTime) child.kill("SIGKILL");
  await child.exited;
};

export const testRunCommand = Command.make("test-run", { argv }, ({ argv }) =>
  Effect.gen(function* () {
    const world = openWorld();
    yield* Effect.gen(function* () {
      process.exitCode = yield* runInWorld(argv, world);
    }).pipe(
      Effect.onExit(() =>
        closeWorld(world).pipe(
          Effect.andThen((problems) =>
            Effect.sync(() => {
              for (const problem of problems)
                process.stderr.write(`test-run: left behind: ${problem}\n`);
              if (problems.length > 0 && !process.exitCode) process.exitCode = 1;
            }),
          ),
        ),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Run a command in its own hc core and scratch folders, and remove what it left behind",
  ),
);
