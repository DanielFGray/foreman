/**
 * The configured plugin list: `plugins.json` in foreman's config folder names
 * the kept plugins the host loads. A bare host, with no such file, loads none.
 * A name is a folder under `plugins/` in this package, `foreman-tracker`, the
 * plugin that gives plugins foreman's tasks, or `foreman-client`, the
 * plugin that owns the connection to `foreman serve`.
 */
import { Effect, FileSystem, Path, Schema } from "effect";
import { foremanClient } from "./foreman-client.ts";
import { foremanLadder } from "./foreman-ladder.ts";
import { foremanTracker } from "./foreman-tracker.ts";
import { PluginModule, type PluginDefinition, type PluginHost } from "./plugin-host.ts";

const PluginList = Schema.fromJsonString(
  Schema.Struct({
    plugins: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))),
  }),
);

/** Read `plugins.json` from `configDirectory`; no file means no plugins. */
export const readPluginList = (configDirectory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(configDirectory, "plugins.json");
    if (!(yield* fs.exists(file))) return [];
    const text = yield* fs.readFileString(file);
    return (yield* Schema.decodeEffect(PluginList)(text)).plugins;
  });

/** Load each named plugin into `host`; a name that does not load is reported in status. */
export const loadConfigured = (host: PluginHost, names: ReadonlyArray<string>, serveUrl: string) =>
  Effect.forEach(
    names,
    (name) =>
      definitionOf(name, serveUrl).pipe(
        Effect.matchEffect({
          onSuccess: (definition) => host.load(definition),
          onFailure: (detail) => host.reportLoadFailure(name, detail),
        }),
      ),
    { discard: true },
  );

const definitionOf = (
  name: string,
  serveUrl: string,
): Effect.Effect<PluginDefinition<any>, string> =>
  name === "foreman-tracker"
    ? Effect.succeed(foremanTracker())
    : name === "foreman-ladder"
      ? Effect.succeed(foremanLadder())
      : name === "foreman-client"
        ? Effect.succeed(foremanClient({ url: serveUrl }))
        : Effect.tryPromise({
            try: () => import(`../plugins/${name}/index.ts`),
            catch: (cause) =>
              `no kept plugin '${name}': ${cause instanceof Error ? cause.message : String(cause)}`,
          }).pipe(
            Effect.flatMap((loaded) => Schema.decodeUnknownEffect(PluginModule)(loaded)),
            Effect.map((module) => module.default),
            Effect.mapError((error) =>
              typeof error === "string" ? error : `'${name}' is not a plugin module`,
            ),
          );
