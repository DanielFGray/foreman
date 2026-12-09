import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path } from "effect";
import { loadConfigured, readPluginList } from "./configured.ts";
import { makePluginHost } from "./plugin-host.ts";

describe("the configured plugin list", () => {
  test("a bare host loads none; a named plugin loads and an unknown name is a status row", async () => {
    const program = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-configured-test-" });
      const host = yield* makePluginHost;

      // No plugins.json: nothing to load.
      expect(yield* readPluginList(config)).toEqual([]);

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
    await Effect.runPromise(program);
  });
});
