import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Path } from "effect";
import { DEFAULT_PLUGINS, loadConfigured, readPluginList } from "./configured.ts";
import { makePluginHost } from "./plugin-host.ts";

describe("the configured plugin list", () => {
  test("no file loads the default list; a file decides, and an unknown name is a status row", async () => {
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
    await Effect.runPromise(program);
  });

  test("every default name loads", async () => {
    const program = Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* loadConfigured(host, DEFAULT_PLUGINS, "ws://127.0.0.1:1/rpc");
      const rows = yield* host.status;
      expect(rows.map((row) => row.id).toSorted()).toEqual([...DEFAULT_PLUGINS].toSorted());
      expect(rows.filter((row) => row.phase === "failed")).toEqual([]);
      // With no serve to connect to, a plugin waits only for a service a
      // default plugin declares.
      expect(
        rows.flatMap((row) => row.waitingFor).filter((wait) => wait.provider === null),
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer));
    await Effect.runPromise(program);
  });
});
