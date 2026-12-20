/**
 * The development folder: plugins an author is writing, loaded and reloaded
 * as their files change (`packages/foreman/docs/design/plugins.md`, "Live
 * authoring").
 *
 * A plugin is a folder `<name>/index.ts`, or a single `<name>.ts`; its default
 * export is the plugin's definition and its `id` is `<name>`. Each generation
 * is copied into a fresh folder of its own before it is imported. Bun caches a
 * module by path and keeps the cache for the files it imports, so a new path is
 * the one way to get every file of the plugin read again. The copy holds a
 * `node_modules` of links to the host's `effect`, `foreman` and `foreman-plugins`,
 * so the plugin and the host share one copy of each: a second Effect would
 * not recognise the host's services.
 */
import { Duration, Effect, FileSystem, Path, Ref, Schema, Stream } from "effect";
import { PluginModule, type PluginDefinition, type PluginHost } from "./plugin-host.ts";

/** A plugin that could not be turned into a definition. */
export class PluginLoadError extends Schema.TaggedError<PluginLoadError>()("PluginLoadError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** The host's package folder, whose `node_modules` a plugin's imports resolve to. */
const hostPackage = `${import.meta.dirname}/..`;
const SHARED_PACKAGES = ["effect", "@effect", "foreman"] as const;

/** Where a plugin lives under the development folder: its name and its files. */
interface Found {
  readonly name: string;
  readonly path: string;
  readonly isFile: boolean;
}

/**
 * Watch `directory` and keep `host` in step with it: a changed plugin reloads
 * (the old generation keeps running if the new one does not load), a new one
 * loads, a removed one unloads. Creates the folder when it is missing. A pass
 * runs at once and after each burst of changes, in the calling scope.
 */
export const watchDevFolder = (
  host: PluginHost,
  directory: string,
  debounce: Duration.Input = "150 millis",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-plugins-" });
    const known = yield* Ref.make(new Map<string, string>());
    const minted = yield* Ref.make(0);
    yield* fs.makeDirectory(directory, { recursive: true });

    const find = Effect.gen(function* () {
      const found: Array<Found> = [];
      for (const entry of yield* fs.readDirectoryEntries(directory)) {
        if (entry.name.startsWith(".")) continue;
        const at = path.join(directory, entry.name);
        if (entry.type === "Directory" && (yield* fs.exists(path.join(at, "index.ts"))))
          found.push({ name: entry.name, path: at, isFile: false });
        else if (entry.type === "File" && entry.name.endsWith(".ts"))
          found.push({ name: entry.name.slice(0, -3), path: at, isFile: true });
      }
      return found;
    });

    /** What the plugin's files say, so an edit that changes nothing reloads nothing. */
    const signature = (found: Found) =>
      Effect.gen(function* () {
        const files = found.isFile
          ? [found.path]
          : (yield* fs.readDirectory(found.path, { recursive: true }))
              .toSorted()
              .map((file) => path.join(found.path, file));
        const hasher = new Bun.CryptoHasher("sha256");
        for (const file of files) {
          if (file.includes("node_modules")) continue;
          const info = yield* fs.stat(file);
          if (info.type !== "File") continue;
          hasher.update(`${file}\0`);
          hasher.update(yield* fs.readFile(file));
        }
        return hasher.digest("hex");
      });

    /** Copy a plugin to a fresh folder, link the shared packages, and import it. */
    const importGeneration = (found: Found) =>
      Effect.gen(function* () {
        const number = yield* Ref.getAndUpdate(minted, (n) => n + 1);
        const folder = path.join(scratch, `${found.name}-${number}`);
        if (found.isFile) {
          yield* fs.makeDirectory(folder, { recursive: true });
          yield* fs.copyFile(found.path, path.join(folder, "index.ts"));
        } else yield* fs.copy(found.path, folder);
        const modules = path.join(folder, "node_modules");
        yield* fs.makeDirectory(modules, { recursive: true });
        for (const name of SHARED_PACKAGES)
          yield* fs.symlink(path.join(hostPackage, "node_modules", name), path.join(modules, name));
        yield* fs.symlink(hostPackage, path.join(modules, "foreman-plugins"));
        const loaded = yield* Effect.tryPromise({
          try: () => import(path.join(folder, "index.ts")),
          catch: (cause) => new PluginLoadError({ detail: errorText(cause) }),
        });
        const { default: definition } = yield* Schema.decodeUnknownEffect(PluginModule)(
          loaded,
        ).pipe(
          Effect.mapError(
            () =>
              new PluginLoadError({
                detail:
                  "the default export is not a plugin: wrap it in definePlugin({ id, activate })",
              }),
          ),
        );
        if (definition.id !== found.name)
          return yield* new PluginLoadError({
            detail: `the plugin's id is '${definition.id}' but its ${found.isFile ? "file" : "folder"} is '${found.name}'; they must match`,
          });
        return definition;
      });

    const reload = (found: Found) =>
      importGeneration(found).pipe(
        Effect.matchEffect({
          onSuccess: (definition: PluginDefinition<any>) => host.load(definition),
          onFailure: (error) => host.reportLoadFailure(found.name, error.message),
        }),
      );

    /** Compare the folder with what was loaded last, and load, reload or unload the difference. */
    const sync = Effect.gen(function* () {
      const found = yield* find;
      const before = yield* Ref.get(known);
      const after = new Map<string, string>();
      for (const one of found) {
        const now = yield* signature(one);
        after.set(one.name, now);
        if (before.get(one.name) !== now) yield* reload(one);
      }
      for (const name of before.keys()) if (!after.has(name)) yield* host.unload(name);
      yield* Ref.set(known, after);
    });

    // One stream drives every pass, so passes never overlap.
    yield* Stream.merge(
      Stream.make(undefined),
      fs.watch(directory, { recursive: true }).pipe(
        Stream.map(() => undefined),
        Stream.debounce(debounce),
      ),
    ).pipe(
      // A pass that fails (the folder vanished mid-scan) is logged; the next change tries again.
      Stream.runForEach(() =>
        sync.pipe(
          Effect.catchCause((cause) => Effect.logError(`plugin folder '${directory}'`, cause)),
        ),
      ),
      Effect.forkScoped,
    );
  });

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
