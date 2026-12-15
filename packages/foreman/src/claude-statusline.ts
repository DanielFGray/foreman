#!/usr/bin/env -S bun --no-env-file
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import {
  recordClaudeStatus,
  statePathFromEnvironment,
  statusDirectoryFor,
} from "./claude-status.ts";

/** Records Claude's account windows, then forwards the same input to the user's display command. */
export const runStatusLine = async (
  input: string,
  account: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  try {
    await Effect.runPromise(
      recordClaudeStatus(
        statusDirectoryFor(statePathFromEnvironment(env)),
        account,
        JSON.parse(input),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  } catch {
    // A status-line write must not hide the operator's existing display.
  }
  const settingsPath = join(
    env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"),
    "settings.json",
  );
  const settings = await readFile(settingsPath, "utf8")
    .then((text) => JSON.parse(text) as { statusLine?: { command?: unknown } })
    .catch(() => undefined);
  const command = settings?.statusLine?.command;
  if (typeof command !== "string" || command === "") return "";
  const child = Bun.spawn(["sh", "-c", command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env,
  });
  child.stdin.write(input);
  child.stdin.end();
  return await new Response(child.stdout).text();
};

if (import.meta.main) {
  const account = Bun.argv[2];
  if (account === undefined) process.exit(2);
  const input = await Bun.stdin.text();
  process.stdout.write(await runStatusLine(input, account));
}
