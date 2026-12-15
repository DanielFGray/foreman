/**
 * A plugin host with one HUD view, for the browser test: the view counts the
 * presses its button sends, so the test sees a plugin event reach the host
 * and the page draw the answer. Started by `startPluginHost` in `commands.ts`.
 *
 * argv: the port to listen on, then the page origin the host admits.
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Schema } from "effect";
import { definePlugin } from "foreman-plugins/plugin";
import { makePluginHost } from "foreman-plugins/host";
import { pluginServer } from "foreman-plugins/server";
import { viewOf } from "foreman-plugins/plugin";
import { component } from "foreman-plugins/vocabulary";
import * as UiSchema from "effect/ui/UiSchema";

const Message = UiSchema.TaggedEnum({ Pressed: {} });

const Counter = component({
  name: "Counter",
  props: Schema.Struct({}),
  model: Schema.Struct({ presses: Schema.Int }),
  message: Message,
  events: Schema.Never,
}).make({
  init: () => ({ presses: 0 }),
  update: ($, message) =>
    Message.match(message, {
      Pressed: () => $.evolve({ presses: $.model.presses + 1 }),
    }),
  view: (h, model) =>
    h.stack(
      h.text(`Web HUD presses: ${model.presses}`),
      h.button().on("click", Message.Pressed()).children("press"),
    ),
});

const counter = definePlugin({
  id: "web-hud",
  activate: (context) =>
    context.view(viewOf("counter", "hud.right", "Web HUD", Counter)).pipe(Effect.asVoid),
});

const [port = "0", page = ""] = process.argv.slice(2);

const program = Effect.gen(function* () {
  const host = yield* makePluginHost;
  yield* host.load(counter);
  process.stdout.write("ready\n");
  return yield* Layer.launch(pluginServer(host, Number(port), [page]));
}).pipe(Effect.scoped);

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
