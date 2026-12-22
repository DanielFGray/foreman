import { describe, expect, it } from "@effect/vitest";
import { BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { PluginContract, type Frame } from "./contract.ts";
import { definePlugin, makePluginHost } from "./plugin-host.ts";
import { pluginServer } from "./server.ts";
import { viewFor } from "./views.ts";
import { component } from "./vocabulary.ts";
import { until, listening } from "foreman/test-wait";

// A port far from foreman serve's (7341), the plugin host's (7342) and the other tests'.
const PORT = 17446;

const Message = UiSchema.TaggedEnum({ Selected: { text: Schema.String } });

/** A view that shows what its client has selected. */
const echo = definePlugin({
  id: "selection-echo",
  activate: (context) =>
    context.view(
      viewFor("selection-echo", "hud.left", "Selection echo", (canvas) =>
        component({
          name: "SelectionEcho",
          props: Schema.Struct({}),
          model: Schema.Struct({ text: Schema.String }),
          message: Message,
          events: Schema.Never,
        }).make({
          init: () => ({ text: "nothing" }),
          update: ($, message) =>
            Message.match(message, { Selected: ({ text }) => $.evolve({ text }) }),
          subscriptions: () => [
            Subscription.make(
              "selection",
              canvas.selection.pipe(
                Stream.map((selected) =>
                  Message.Selected({
                    text: Option.match(selected, {
                      onNone: () => "nothing",
                      onSome: (value) =>
                        value._tag === "Card"
                          ? `card ${value.address}`
                          : value._tag === "Task"
                            ? `task ${value.id} of ${value.project}`
                            : `project ${value.name}`,
                    }),
                  }),
                ),
              ),
            ),
          ],
          view: (h, model) => h.text(`selected: ${model.text}`),
        }),
      ),
    ),
});

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("the canvas's selection", () => {
  it.live(
    "reaches a view of the client that sent it, as a card, a task or a project, and clears",
    () =>
      Effect.gen(function* () {
        const program = Effect.gen(function* () {
          const host = yield* makePluginHost;
          yield* host.load(echo);
          yield* Effect.forkScoped(Layer.launch(pluginServer(host, PORT)));
          yield* listening(PORT);

          const connect = Effect.gen(function* () {
            const client = yield* RpcClient.make(PluginContract).pipe(
              Effect.provide(yield* Layer.build(canvasClient)),
            );
            const frames: Array<Frame> = [];
            yield* Effect.forkScoped(
              client
                .Views()
                .pipe(Stream.runForEach((frame) => Effect.sync(() => frames.push(frame)))),
            );
            const shown = () =>
              frames.flatMap((frame) =>
                frame._tag === "Patch"
                  ? frame.ops.flatMap((op) =>
                      op._tag === "Text" || op._tag === "SetText" ? [op.text] : [],
                    )
                  : [],
              );
            return { client, shown };
          });

          const first = yield* connect;
          const second = yield* connect;
          yield* until(() => first.shown().includes("selected: nothing"));
          yield* until(() => second.shown().includes("selected: nothing"));

          yield* first.client.Selection({ selection: { _tag: "Card", address: "t1" } });
          yield* until(() => first.shown().includes("selected: card t1"));
          yield* first.client.Selection({
            selection: { _tag: "Task", id: "ts-1", project: "demo" },
          });
          yield* until(() => first.shown().includes("selected: task ts-1 of demo"));
          yield* first.client.Selection({ selection: { _tag: "Project", name: "demo" } });
          yield* until(() => first.shown().includes("selected: project demo"));
          // A round trip on the second client: the server answers it after any frame it sent that
          // client earlier, so the absence below is read once those frames would have arrived.
          yield* second.client.Status();
          expect(second.shown().filter((text) => text !== "selected: nothing")).toEqual([]);

          yield* first.client.Selection({ selection: null });
          yield* until(() => first.shown().at(-1) === "selected: nothing");
        }).pipe(Effect.scoped);
        yield* program;
      }),
  );
});
