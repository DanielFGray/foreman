/**
 * Git for the repositories tests build, over Repository's process runner. Each
 * step is an Effect a test composes; the identity comes from the test world's
 * git config.
 */
import { Effect } from "effect";
import { RepositoryError } from "./errors.ts";
import { runProcess } from "./repository.ts";

/** git's whole answer, exit code included, for a test that reads a refusal. */
export const gitAnswer = (
  directory: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) => runProcess(directory, "git", args, undefined, env);

/**
 * A git step that must succeed: its output, trimmed. A refusal fails the step
 * with git's own words, so the test that built the fixture fails there.
 */
export const git = (directory: string, ...args: ReadonlyArray<string>) =>
  gitWith(directory, {}, ...args);

/** `git` with extra environment, such as a commit date. */
export const gitWith = (
  directory: string,
  env: Record<string, string>,
  ...args: ReadonlyArray<string>
) =>
  gitAnswer(directory, args, env).pipe(
    Effect.flatMap((answer) =>
      answer.exitCode === 0
        ? Effect.succeed(answer.stdout.trim())
        : Effect.fail(
            new RepositoryError({
              directory,
              detail: `git ${args.join(" ")} exited ${answer.exitCode}: ${answer.stderr.trim()}`,
            }),
          ),
    ),
  );
