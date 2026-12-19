#!/usr/bin/env -S bun --no-env-file
// --no-env-file: the plugin host runs from any folder, and bun would load that
// folder's .env into process.env, which every plugin then inherits.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Path } from "effect";
import { Command, Flag } from "effect/cli";
import { Paths } from "foreman/paths";
import { loadConfigured, readPluginList } from "./configured.ts";
import { watchDevFolder } from "./dev-folder.ts";
import { DEFAULT_SERVE_URL } from "./foreman-client.ts";
import { makePluginHost } from "./plugin-host.ts";
import { DEFAULT_PLUGIN_PORT, pluginServer } from "./server.ts";
import { DEFAULT_UI_PORT, serveGate } from "foreman/ui-server";

const port = Flag.Int("port").pipe(
  Flag.withDefault(DEFAULT_PLUGIN_PORT),
  Flag.withDescription("Port of the plugin contract WebSocket, on 127.0.0.1 at /rpc"),
);

const uiPort = Flag.Int("ui-port").pipe(
  Flag.withDefault(DEFAULT_UI_PORT),
  Flag.withDescription("Port of foreman serve's web UI, whose page may call the plugin host"),
);

const serveUrl = Flag.String("serve-url").pipe(
  Flag.withDefault(DEFAULT_SERVE_URL),
  Flag.withDescription("The UI contract WebSocket of foreman serve"),
);

// The host loads the plugins `plugins.json` names (the default HUD set when
// there is no such file), and every plugin in the development folder, both
// under foreman's config folder (`$XDG_CONFIG_HOME/foreman`).
const run = Command.make(
  "foreman-plugins",
  { port, serveUrl, uiPort },
  ({ port, serveUrl, uiPort }) =>
    Effect.gen(function* () {
      const { configDirectory } = yield* Paths;
      const path = yield* Path.Path;
      const host = yield* makePluginHost;
      yield* loadConfigured(host, yield* readPluginList(configDirectory), serveUrl);
      yield* watchDevFolder(host, path.join(configDirectory, "plugins"));
      return yield* Layer.launch(pluginServer(host, port, serveGate(uiPort).origins));
    }).pipe(Effect.scoped, Effect.provide(Paths.layer)),
).pipe(
  Command.withDescription("Run the plugin host: foreman's plugins, served to front-end clients"),
);

BunRuntime.runMain(run.pipe(Command.run({ version: "0.0.0" }), Effect.provide(BunServices.layer)), {
  disableErrorReporting: false,
});
