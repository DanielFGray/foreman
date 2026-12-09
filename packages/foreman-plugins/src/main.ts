#!/usr/bin/env -S bun --no-env-file
// --no-env-file: the plugin host runs from any folder, and bun would load that
// folder's .env into process.env, which every plugin then inherits.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";
import needsYou from "../plugins/needs-you/index.ts";
import { DEFAULT_SERVE_URL, foremanClient } from "./foreman-client.ts";
import { makePluginHost } from "./plugin-host.ts";
import { DEFAULT_PLUGIN_PORT, pluginServer } from "./server.ts";

const port = Flag.Int("port").pipe(
  Flag.withDefault(DEFAULT_PLUGIN_PORT),
  Flag.withDescription("Port of the plugin contract WebSocket, on 127.0.0.1 at /rpc"),
);

const serveUrl = Flag.String("serve-url").pipe(
  Flag.withDefault(DEFAULT_SERVE_URL),
  Flag.withDescription("The UI contract WebSocket of foreman serve"),
);

// The plugins are loaded statically for now: a configured list of plugins to
// load is its own task.
const run = Command.make("foreman-plugins", { port, serveUrl }, ({ port, serveUrl }) =>
  Effect.gen(function* () {
    const host = yield* makePluginHost;
    yield* host.load(foremanClient({ url: serveUrl }));
    yield* host.load(needsYou);
    return yield* Layer.launch(pluginServer(host, port));
  }).pipe(Effect.scoped),
).pipe(Command.withDescription("Run the plugin host: foreman's plugins, served to the canvas"));

BunRuntime.runMain(run.pipe(Command.run({ version: "0.0.0" }), Effect.provide(BunServices.layer)), {
  disableErrorReporting: false,
});
