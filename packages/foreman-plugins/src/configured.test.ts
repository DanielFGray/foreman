import { describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path } from "effect";
import { DEFAULT_PLUGINS, definitionOf, loadConfigured, readPluginList } from "./configured.ts";
import { makePluginHost } from "./plugin-host.ts";

describe("the configured plugin list", () => {
  it.live(
    "no file loads the default list; a file decides, and an unknown name is a status row",
    () =>
      Effect.gen(function* () {
        const program = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-configured-test-" });
          const host = yield* makePluginHost;

          // No plugins.json: the default HUD set.
          expect(yield* readPluginList(config)).toEqual(DEFAULT_PLUGINS);

          yield* fs.writeFileString(
            path.join(config, "plugins.json"),
            JSON.stringify({ plugins: ["needs-you", "no-such-plugin"] }),
          );
          const names = yield* readPluginList(config);
          yield* loadConfigured(host, names, "ws://127.0.0.1:17446/rpc");
          const rows = yield* host.status;
          // needs-you waits: nothing here provides the Factory it injects.
          expect(rows.map((row) => [row.id, row.generation, row.phase])).toEqual([
            ["needs-you", 0, "waiting"],
            ["no-such-plugin", null, "failed"],
          ]);
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
        yield* program;
      }),
  );

  it.live("every service a default plugin injects is provided by a default plugin", () =>
    Effect.gen(function* () {
      // Read the definitions without activating them: activation would start
      // hc watchers and open the live stores.
      const definitions = yield* Effect.forEach(DEFAULT_PLUGINS, (name) =>
        definitionOf(name, "ws://127.0.0.1:1/rpc"),
      );
      expect(definitions.map((definition) => definition.id)).toEqual([...DEFAULT_PLUGINS]);
      const provided = new Set(
        definitions.flatMap((definition) =>
          (definition.provide ?? []).map((service) => service.key),
        ),
      );
      const unprovided = definitions.flatMap((definition) =>
        Object.values<{ key: string }>(definition.inject ?? {})
          .filter((service) => !provided.has(service.key))
          .map((service) => `${definition.id} injects ${service.key}`),
      );
      expect(unprovided).toEqual([]);
    }),
  );
});
