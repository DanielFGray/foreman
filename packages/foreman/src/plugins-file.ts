/**
 * The plugins file: read and rewrite the operator's named command-block kinds.
 *
 * It sits beside the policy and pipelines files. Schemas and pure rules live
 * in `plugins.ts`; this module is the one place that touches the file, through
 * `paths` and `shared-file`.
 *
 * A reader gets the file's own entries with the built-in `check` filling the
 * gap when the file defines none.
 */
import { Effect, FileSystem, Option, Schema as S } from "effect";
import { pluginsPath } from "./paths.ts";
import { PluginsFile, pluginsOf } from "./plugins.ts";
import { type Read, rewrite } from "./shared-file.ts";

export { pluginsPath, pluginsOf };

/**
 * The plugins the file states, with the built-in `check` present when the file
 * defines none.
 *
 * A missing file holds only the built-in. A file that does not decode holds
 * only the built-in, with the reason: what reads it decides what an unreadable
 * plugins file stops.
 */
export const readPlugins = (path: string) =>
  readFile(path).pipe(
    Effect.map((read): Read<PluginsFile> => ({ ...read, value: effective(read.value) })),
  );

/**
 * Rewrites the plugins file through `change`, the one way anything writes it.
 *
 * The file is read and written as stored: the built-in `check` is a reading
 * default, never written into a file that does not name it.
 */
export const updatePlugins = (path: string, change: (file: PluginsFile) => PluginsFile) =>
  rewrite(path, PluginsFile, readFile, change);

/** The stored file, made effective: the built-in `check` fills the gap. */
const effective = (file: PluginsFile): PluginsFile => ({ plugins: pluginsOf(file) });

const NONE: PluginsFile = { plugins: {} };

const readFile = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(path).pipe(Effect.option);
    if (Option.isNone(text)) return { value: NONE, error: undefined, text: undefined };
    return yield* S.decodeEffect(S.fromJsonString(PluginsFile))(text.value).pipe(
      Effect.map((value): Read<PluginsFile> => ({ value, error: undefined, text: text.value })),
      Effect.catch((error) =>
        Effect.succeed<Read<PluginsFile>>({
          value: NONE,
          error: `${path} does not decode: ${error.message}`,
          text: text.value,
        }),
      ),
    );
  });
