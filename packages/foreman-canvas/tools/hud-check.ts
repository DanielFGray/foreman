#!/usr/bin/env bun
/**
 * Check: the command card and the minimap, served by a real plugin host, are
 * laid out inside the window and clickable, at the default 1600x1000 and at a
 * narrower 1280x1000. Starts a plugin host with the two plugins on a free port,
 * writes a keys.json that rebinds `crt` to the prefix then `x`, and runs
 * `tests/hud.gd` under a virtual display against it at each size; the check
 * fails when a control is out of the window or a click does nothing.
 *
 * Usage: bun tools/hud-check.ts  (needs godot and xvfb-run; skips without them)
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Stream, SubscriptionRef } from "effect";
import dashboard from "../../foreman-plugins/plugins/dashboard/index.ts";
import { connectFactory } from "../../foreman-plugins/plugins/dashboard/fixtures.ts";
import { Tasks } from "../../foreman-plugins/plugins/tasks/index.ts";
import { sample } from "../../foreman-plugins/plugins/tasks/sample.ts";
import topBar from "../../foreman-plugins/plugins/top-bar/index.ts";
import { Panels } from "../../foreman-plugins/plugins/top-bar/panels.ts";
import { Fleet, FleetPolicy, TaskActionFailed } from "../../foreman-plugins/src/foreman-client.ts";
import { definePlugin } from "../../foreman-plugins/src/plugin-host.ts";
import { viewFor } from "../../foreman-plugins/src/views.ts";
import commandCard from "../../foreman-plugins/plugins/command-card/index.ts";
import { Offers, said } from "../../foreman-plugins/plugins/command-card/offers.ts";
import minimap from "../../foreman-plugins/plugins/minimap/index.ts";
import { makePluginHost } from "../../foreman-plugins/src/plugin-host.ts";
import { pluginServer } from "../../foreman-plugins/src/server.ts";

const here = new URL("..", import.meta.url).pathname;
if (!Bun.which("godot") || !Bun.which("xvfb-run")) {
  console.error("foreman-canvas: the HUD check skipped (needs godot and xvfb-run)");
  process.exit(0);
}

/** The window sizes the card must fit: the default, and a narrower one. */
const SIZES = [
  [1600, 1000],
  [1280, 1000],
] as const;
const port = 17000 + Math.floor(Math.random() * 2000);
const data = await mkdtemp(join(tmpdir(), "hud-check-"));
await mkdir(join(data, "config", "foreman"), { recursive: true });
await writeFile(
  join(data, "config", "foreman", "keys.json"),
  JSON.stringify({ crt: "<prefix> x" }),
);

const program = Effect.gen(function* () {
  const host = yield* makePluginHost;
  // A new canvas must pay for only the current connection's cards.
  yield* host.load(dashboard);
  for (let i = 0; i < 2; i++) {
    const provider = yield* connectFactory(host);
    yield* host.unload(provider);
  }
  yield* connectFactory(host);
  yield* host.load(
    definePlugin({
      id: "tasks",
      inject: { panels: Panels },
      activate: (context, { panels }) =>
        Effect.gen(function* () {
          const open = yield* SubscriptionRef.make(true);
          yield* panels.list({ key: "tasks", label: "tasks", open });
          yield* context.view(
            viewFor("tasks", "hud.float", "Tasks", () =>
              Tasks(
                Stream.make(sample),
                { projects: Effect.succeed(["Studio", "Hosting"]), create: () => Effect.die("Unexpected create") },
                Stream.make(Option.some("Studio")),
                Stream.make(Option.none()),
                Stream.make(Option.some({ w: 900, h: 640 })),
                open,
              ),
            ),
          );
        }),
    }),
  );
  // The top bar, over a fleet whose verbs are refused: the tasks panel's button is in it.
  const refused = Effect.fail(new TaskActionFailed({ detail: "a check takes no action" }));
  yield* host.load(
    definePlugin({
      id: "fleet",
      provide: [Fleet, FleetPolicy],
      activate: (context) =>
        context
          .provide(Fleet, { pause: refused, resume: refused, setSlots: () => refused })
          .pipe(Effect.andThen(context.provide(FleetPolicy, Stream.never))),
    }),
  );
  yield* host.load(topBar);
  yield* host.load(minimap);
  yield* host.load(commandCard);
  // Status offers on a task, as `task-detail` gives them: one the tracker can make and one it cannot.
  const target = { _tag: "Task", id: "ts-offer", project: "demo" } as const;
  const offer = (label: string, disabled: boolean) => ({
    key: `check:${label}`,
    label,
    target,
    confirm: false,
    needsNotes: false,
    disabled,
    run: () => Effect.succeed(said(`ran ${label}`)),
  });
  yield* host.load(
    definePlugin({
      id: "status-offers",
      inject: { offers: Offers },
      activate: (_context, { offers }) =>
        offers.offer(Stream.make([offer("status: start", false), offer("status: propose", true)])),
    }),
  );
  yield* Effect.forkScoped(Layer.launch(pluginServer(host, port)));
  yield* Effect.sleep("500 millis");
  return yield* Effect.promise(async () => {
    let failed = 0;
    for (const [width, height] of SIZES) {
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
          "res://tests/hud.gd",
          "--resolution",
          `${width}x${height}`,
          "--",
          "--url=",
          `--plugins-url=ws://127.0.0.1:${port}/rpc`,
          `--size=${width}x${height}`,
        ],
        {
          env: { ...process.env, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(data, "config") },
          stdout: "inherit",
          stderr: "inherit",
        },
      );
      if ((await run.exited) !== 0) failed = 1;
    }
    return failed;
  });
}).pipe(Effect.scoped);

const code = await Effect.runPromise(program);
await rm(data, { recursive: true, force: true });
process.exit(code);
