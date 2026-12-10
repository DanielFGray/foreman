import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/**
 * Labels the `hc` terminal this command runs in, so the terminal list shows
 * which task and project it works on. Pass `task=<id>` and `project=<p>` to
 * set labels, or `task=` to remove one.
 *
 * The label is a hint: the status change is the primary act. Outside an `hc`
 * terminal (no HC_TERMINAL_ID), or when `hc` is missing or fails, this does
 * nothing and reports nothing.
 */
export const labelTerminal = (pairs: ReadonlyArray<string>) => {
  const terminal = process.env["HC_TERMINAL_ID"];
  if (terminal === undefined || terminal === "") return Effect.void;
  return Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make("hc", ["label", terminal, ...pairs], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
      yield* child.exitCode;
    }),
  ).pipe(Effect.ignore);
};

