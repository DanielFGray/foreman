#!/usr/bin/env -S bun --no-env-file
/**
 * The status line foreman gives each Claude agent it starts. Claude Code hands
 * a status line its plan's usage windows on stdin, so recording them here lets
 * the dispatcher read the account without asking the usage endpoint. The same
 * input then goes to the operator's own status line command, so the agent's
 * screen looks as it would without foreman.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Option, Schema as S, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { recordClaudeStatus, statusDirectoryFor } from "./claude-status.ts";
import { publishedPath } from "./paths.ts";

/** Records Claude's account windows, then returns what the operator's own status line prints for the same input. */
export const runStatusLine = Effect.fn("runStatusLine")(function* (
  input: string,
  account: string,
  places: { readonly statusDirectory: string; readonly settings: string },
) {
  // A failed record must not hide the operator's own display.
  yield* S.decodeUnknownEffect(S.fromJsonString(S.Unknown))(input).pipe(
    Effect.flatMap((payload) => recordClaudeStatus(places.statusDirectory, account, payload)),
    Effect.ignore,
  );
  const command = yield* operatorCommand(places.settings);
  if (Option.isNone(command)) return "";
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      ChildProcess.make("sh", ["-c", command.value], {
        stdin: Stream.make(input).pipe(Stream.encodeText),
        stderr: "ignore",
      }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
});

const Settings = S.Struct({
  statusLine: S.optional(S.Struct({ command: S.optional(S.String) })),
});

/** The status line command in the operator's Claude settings, when there is one. */
const operatorCommand = (path: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(path)),
    Effect.flatMap(S.decodeUnknownEffect(S.fromJsonString(Settings))),
    Effect.map((settings) =>
      Option.fromNullishOr(settings.statusLine?.command).pipe(
        Option.filter((command) => command !== ""),
      ),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

if (import.meta.main) {
  const account = Bun.argv[2];
  if (account === undefined) process.exit(2);
  const settings = join(
    process.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"),
    "settings.json",
  );
  BunRuntime.runMain(
    Effect.promise(() => Bun.stdin.text()).pipe(
      Effect.flatMap((input) =>
        runStatusLine(input, account, {
          statusDirectory: statusDirectoryFor(publishedPath()),
          settings,
        }),
      ),
      Effect.flatMap((line) => Console.log(line)),
      Effect.provide(BunServices.layer),
    ),
  );
}
