#!/usr/bin/env -S bun --no-env-file
/**
 * The turn hook foreman gives each Claude agent it starts (`Stop`, `StopFailure` and
 * `UserPromptSubmit`). It reports when the agent's turn ends or starts so
 * settle judges a stall from the agent, never from the terminal screen.
 * Outside a foreman worker (`FOREMAN_TASK` unset), it does nothing.
 */
import { fileURLToPath } from "node:url";

export type TurnState = "ended" | "started" | "failed";

/** Reports the turn transition to foreman when running inside a worker. */
export const reportTurn = async (
  state: TurnState,
  env: Readonly<Record<string, string | undefined>>,
  run: (argv: ReadonlyArray<string>) => Promise<number> = spawnQuiet,
  mainPath: string = fileURLToPath(new URL("./main.ts", import.meta.url)),
): Promise<void> => {
  const task = env["FOREMAN_TASK"] || undefined;
  if (task === undefined) return;
  const foreman = (...args: string[]) => run([process.execPath, mainPath, ...args]).catch(() => 0);
  // A failed turn is an ended turn that is also an error: the task log says so.
  await foreman("turn", state === "failed" ? "ended" : state, task);
  if (state === "failed") {
    await foreman("log", task, "Claude Code's turn ended on an API error (StopFailure hook)");
  }
};

const spawnQuiet = async (argv: ReadonlyArray<string>): Promise<number> => {
  const child = Bun.spawn([...argv], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return child.exited;
};

if (import.meta.main) {
  const state = Bun.argv[2];
  if (state !== "ended" && state !== "started" && state !== "failed") process.exit(2);
  await reportTurn(state, process.env);
}
