#!/usr/bin/env bun
/**
 * Check: the command card and the minimap, served by a real plugin host, are
 * laid out inside the default 1600x1000 window and clickable. Starts a plugin
 * host with the two plugins on a free port, writes a keys.json that rebinds
 * `crt` to `x`, and runs `tests/hud.gd` under a virtual display against it;
 * the check fails when a control is out of the window or a click does nothing.
 *
 * Usage: bun tools/hud-check.ts  (needs godot and xvfb-run; skips without them)
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import commandCard from "../../foreman-plugins/plugins/command-card/index.ts";
import minimap from "../../foreman-plugins/plugins/minimap/index.ts";
import { makePluginHost } from "../../foreman-plugins/src/plugin-host.ts";
import { pluginServer } from "../../foreman-plugins/src/server.ts";

const here = new URL("..", import.meta.url).pathname;
if (!Bun.which("godot") || !Bun.which("xvfb-run")) {
  console.error("foreman-canvas: the HUD check skipped (needs godot and xvfb-run)");
  process.exit(0);
}

const port = 17000 + Math.floor(Math.random() * 2000);
const data = await mkdtemp(join(tmpdir(), "hud-check-"));
await mkdir(join(data, "config", "foreman"), { recursive: true });
await writeFile(join(data, "config", "foreman", "keys.json"), JSON.stringify({ crt: "x" }));

const program = Effect.gen(function* () {
  const host = yield* makePluginHost;
  yield* host.load(minimap);
  yield* host.load(commandCard);
  yield* Effect.forkScoped(Layer.launch(pluginServer(host, port)));
  yield* Effect.sleep("500 millis");
  return yield* Effect.promise(async () => {
    const run = Bun.spawn(
      [
        "xvfb-run", "-a", "-s", "-screen 0 1600x1000x24",
        "godot", "--rendering-driver", "opengl3", "--path", here, "--script", "res://tests/hud.gd",
        "--", "--url=", `--plugins-url=ws://127.0.0.1:${port}/rpc`,
      ],
      { env: { ...process.env, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(data, "config") }, stdout: "inherit", stderr: "inherit" },
    );
    return await run.exited;
  });
}).pipe(Effect.scoped);

const code = await Effect.runPromise(program);
await rm(data, { recursive: true, force: true });
process.exit(code);
