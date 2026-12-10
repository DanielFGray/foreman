import { Config, Effect, Option } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/**
 * Labels the `hc` terminal this command runs in, so the terminal list shows
 * which task and project it works on. Pass `task=<id>` and `project=<p>` to
 * set labels, or `task=` to remove one.
 *
 * The label is a hint: the status change is the primary act. Outside an `hc`
 * terminal (no HC_TERMINAL_ID), or when computing the labels or running `hc` fails, this does
 * nothing and reports nothing. The labels are an effect so that a lookup
 * for them never runs outside a terminal.
 */
export const labelTerminal = <E>(pairs: Effect.Effect<ReadonlyArray<string>, E>) =>
  Effect.gen(function* () {
    const terminal = yield* Config.option(Config.String("HC_TERMINAL_ID"));
    if (Option.isNone(terminal) || terminal.value === "") return;
    const labels = yield* pairs;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const child = yield* spawner.spawn(
          ChildProcess.make("hc", ["label", terminal.value, ...labels], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        );
        yield* child.exitCode;
      }),
    );
  }).pipe(Effect.ignoreCause);
