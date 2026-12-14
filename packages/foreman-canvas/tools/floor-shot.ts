#!/usr/bin/env bun
/**
 * Screenshots of a fixed floor (`floor-fixture.ts`) at three zooms (the whole
 * floor, one project, that project's line up close), at 1920x1080. The plugin
 * host serves the floor's own plugins over the same reading (`hud-host.ts`):
 * the dashboard's project cards stand on the floor as they do live, and no
 * HUD panel covers it. It writes
 * `<out>/<prefix>floor-<n>-<zoom>.png` and fails when the floor draws one
 * item over another (`tests/floor_shot.gd`). Run it through
 * `scripts/floor-shot`, which sets the clock's zone and the scratch folders
 * before bun starts.
 *
 * Usage: scripts/floor-shot <out-dir> [prefix]
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect, Stream, SubscriptionRef } from "effect";
import { floorFactory, floorShotFixture } from "./floor-fixture.ts";
import { serveFixedHud } from "./hud-host.ts";

const [outArg, prefix = ""] = process.argv.slice(2);
if (outArg === undefined) {
  console.error("usage: scripts/floor-shot <out-dir> [prefix]");
  process.exit(2);
}
if (!Bun.which("godot") || !Bun.which("xvfb-run")) {
  console.error("floor-shot: needs godot and xvfb-run");
  process.exit(2);
}
const out = resolve(outArg);
await mkdir(out, { recursive: true });
const here = new URL("..", import.meta.url).pathname;
const port = 21000 + Math.floor(Math.random() * 2000);
const [width, height] = [1920, 1080];

/** The plugins that draw on the floor, and the service they read. */
const FLOOR_PLUGINS = ["foreman-client", "dashboard"];

const program = Effect.gen(function* () {
  const host = yield* serveFixedHud(port, floorFactory, FLOOR_PLUGINS);
  // The views open as their services arrive; the count stops growing once
  // every plugin that can activate has.
  const views = yield* SubscriptionRef.changes(host.views).pipe(
    Stream.map((all) => all.length),
    Stream.debounce("1500 millis"),
    Stream.runHead,
    Effect.map((count) => (count._tag === "Some" ? count.value : 0)),
  );
  return yield* Effect.promise(async () => {
    const run = Bun.spawn(
      [
        "xvfb-run",
        "-a",
        "-s",
        `-screen 0 ${width}x${height}x24`,
        join(here, "scripts/deadline"),
        "godot",
        "--audio-driver",
        "Dummy",
        "--max-fps",
        "60",
        "--rendering-driver",
        "opengl3",
        "--path",
        here,
        "--script",
        "res://tests/floor_shot.gd",
        "--resolution",
        `${width}x${height}`,
        "--",
        "--url=",
        `--plugins-url=ws://127.0.0.1:${port}/rpc`,
        `--views=${views}`,
        `--fixture=${JSON.stringify(floorShotFixture)}`,
        `--out=${out}`,
        `--prefix=${prefix}`,
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    return (await run.exited) !== 0;
  });
}).pipe(Effect.scoped);

const failed = await Effect.runPromise(program);
process.exit(failed ? 1 : 0);
