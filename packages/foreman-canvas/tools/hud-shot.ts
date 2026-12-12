#!/usr/bin/env bun
/**
 * Screenshots of the HUD against a fixed fleet (`hud-fixture.ts`), at
 * 1920x1080 and 1280x800: it serves the default HUD set from a plugin host of
 * its own (`hud-host.ts`), runs the canvas under a virtual display at each
 * size (`tests/hud_shot.gd`), and writes `<out>/<prefix>hud-<W>x<H>.png`.
 * Two runs of one commit write the same bytes. Run it through
 * `scripts/hud-shot`, which sets the clock's zone and the scratch folders
 * before bun starts.
 *
 * Usage: scripts/hud-shot <out-dir> [prefix]
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect, Stream, SubscriptionRef } from "effect";
import { serveFixedHud } from "./hud-host.ts";

/** The window sizes a shot is taken at. */
export const SHOT_SIZES = [
  [1920, 1080],
  [1280, 800],
] as const;

const [outArg, prefix = ""] = process.argv.slice(2);
if (outArg === undefined) {
  console.error("usage: scripts/hud-shot <out-dir> [prefix]");
  process.exit(2);
}
if (!Bun.which("godot") || !Bun.which("xvfb-run")) {
  console.error("hud-shot: needs godot and xvfb-run");
  process.exit(2);
}
const out = resolve(outArg);
await mkdir(out, { recursive: true });
const here = new URL("..", import.meta.url).pathname;
const port = 19000 + Math.floor(Math.random() * 2000);

const program = Effect.gen(function* () {
  const host = yield* serveFixedHud(port);
  // The views open as their services arrive; the count stops growing once
  // every plugin that can activate has.
  const views = yield* SubscriptionRef.changes(host.views).pipe(
    Stream.map((all) => all.length),
    Stream.debounce("1500 millis"),
    Stream.runHead,
    Effect.map((count) => (count._tag === "Some" ? count.value : 0)),
  );
  return yield* Effect.promise(async () => {
    const written: Array<string> = [];
    for (const [width, height] of SHOT_SIZES) {
      const file = join(out, `${prefix}hud-${width}x${height}.png`);
      const run = Bun.spawn(
        [
          "xvfb-run",
          "-a",
          "-s",
          `-screen 0 ${width}x${height}x24`,
          join(here, "scripts/deadline"),
          "godot",
          "--rendering-driver",
          "opengl3",
          "--path",
          here,
          "--script",
          "res://tests/hud_shot.gd",
          "--resolution",
          `${width}x${height}`,
          "--",
          "--url=",
          `--plugins-url=ws://127.0.0.1:${port}/rpc`,
          `--views=${views}`,
          `--out=${file}`,
        ],
        { stdout: "inherit", stderr: "inherit" },
      );
      if ((await run.exited) !== 0) return { written, failed: true };
      written.push(file);
    }
    return { written, failed: false };
  });
}).pipe(Effect.scoped);

const result = await Effect.runPromise(program);
for (const file of result.written) console.log(file);
process.exit(result.failed ? 1 : 0);
