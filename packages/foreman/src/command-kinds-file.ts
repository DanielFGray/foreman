/**
 * The commands file: read and rewrite the operator's named command-block kinds.
 *
 * It sits beside the policy and pipelines files. Schemas and pure rules live
 * in `command-kinds.ts`; this module is the one place that touches the file, through
 * `paths` and `shared-file`.
 *
 * A reader gets the file's own entries with the built-in `check` filling the
 * gap when the file defines none.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import { commandKindsPath } from "./paths.ts";
import { CommandKindsFile, kindsOf } from "./command-kinds.ts";
import { type Read, rewrite } from "./shared-file.ts";

export { commandKindsPath, kindsOf };

/**
 * The kinds the file states, with the built-in `check` present when the file
 * defines none.
 *
 * A missing file holds only the built-in. A file that does not decode holds
 * only the built-in, with the reason: what reads it decides what an unreadable
 * commands file stops.
 */
export const readCommandKinds = (path: string) =>
  readFile(path).pipe(
    Effect.map((read): Read<CommandKindsFile> => ({ ...read, value: effective(read.value) })),
  );

/**
 * Rewrites the commands file through `change`, the one way anything writes it.
 *
 * The file is read and written as stored: the built-in `check` is a reading
 * default, never written into a file that does not name it.
 */
export const updateCommandKinds = (
  path: string,
  change: (file: CommandKindsFile) => CommandKindsFile,
) => rewrite(path, CommandKindsFile, readFile, change);

/** The stored file, made effective: the built-in `check` fills the gap. */
const effective = (file: CommandKindsFile): CommandKindsFile => ({ commands: kindsOf(file) });

const NONE: CommandKindsFile = { commands: {} };

const readFile = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(text)) return { value: NONE, error: undefined, text: undefined };
    return yield* S.decodeEffect(S.fromJsonString(CommandKindsFile))(text.value).pipe(
      Effect.map((value): Read<CommandKindsFile> => ({
        value,
        error: undefined,
        text: text.value,
      })),
      Effect.catch((error) =>
        Effect.succeed<Read<CommandKindsFile>>({
          value: NONE,
          error: `${path} does not decode: ${error.message}`,
          text: text.value,
        }),
      ),
    );
  });
