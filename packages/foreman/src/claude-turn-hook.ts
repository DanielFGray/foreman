#!/usr/bin/env -S bun --no-env-file
/**
 * The turn hook foreman gives each Claude agent it starts (`Stop` and
 * `UserPromptSubmit`). It reports when the agent's turn ends or starts so
 * settle judges a stall from the agent, never from the terminal screen.
 * Outside a foreman worker (`FOREMAN_TASK` unset), it does nothing.
 */
import { fileURLToPath } from "node:url";

export type TurnState = "ended" | "started";

/** Reports the turn transition to foreman when running inside a worker. */
export const reportTurn = async (
  state: TurnState,
  env: Readonly<Record<string, string | undefined>>,
  run: (argv: ReadonlyArray<string>) => Promise<number> = spawnQuiet,
  mainPath: string = fileURLToPath(new URL("./main.ts", import.meta.url)),
): Promise<void> => {
  const task = env["FOREMAN_TASK"] || undefined;
  if (task === undefined) return;
  await run([process.execPath, mainPath, "turn", state, task]).catch(() => 0);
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
  if (state !== "ended" && state !== "started") process.exit(2);
  await reportTurn(state, process.env);
}
