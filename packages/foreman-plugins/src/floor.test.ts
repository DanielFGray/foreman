import { describe, expect, it } from "@effect/vitest";
import { BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { PluginContract, type Frame } from "./contract.ts";
import { definePlugin, makePluginHost } from "./plugin-host.ts";
import { pluginServer } from "./server.ts";
import { viewFor, type CameraView, type FloorView } from "./views.ts";
import { component } from "./vocabulary.ts";
import { until, listening } from "foreman/test-wait";

// A port far from foreman serve's (7341), the plugin host's (7342) and the other tests'.
const PORT = 17445;

const Message = UiSchema.TaggedEnum({
  Floor: { text: Schema.String },
  Camera: { text: Schema.String },
});

/** A view that shows the floor and the camera its client reported. */
const echo = definePlugin({
  id: "floor-echo",
  activate: (context) =>
    context.view(
      viewFor("floor-echo", "hud.left", "Floor echo", (canvas) =>
        component({
          name: "FloorEcho",
          props: Schema.Struct({}),
          model: Schema.Struct({ floor: Schema.String, camera: Schema.String }),
          message: Message,
          events: Schema.Never,
        }).make({
          init: () => ({ floor: "no floor", camera: "no camera" }),
          update: ($, message) =>
            Message.match(message, {
              Floor: ({ text }) => $.evolve({ floor: text }),
              Camera: ({ text }) => $.evolve({ camera: text }),
            }),
          subscriptions: () => [
            Subscription.make(
              "floor",
              canvas.floor.pipe(
                Stream.map((floor: FloorView) =>
                  Message.Floor({
                    text: `floor ${floor.projects.length} projects ${floor.cards.map((card) => card.title).join(",")}`,
                  }),
                ),
              ),
            ),
            Subscription.make(
              "camera",
              canvas.camera.pipe(
                Stream.flatMap(
                  Option.match({
                    onNone: () => Stream.empty,
                    onSome: (camera: CameraView) => Stream.make(camera),
                  }),
                ),
                Stream.map((camera) => Message.Camera({ text: `camera zoom ${camera.zoom}` })),
              ),
            ),
          ],
          view: (h, model) => h.stack(h.text(model.floor), h.text(model.camera)),
        }),
      ),
    ),
});

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

const rect = { x: 0, y: 0, w: 10, h: 10 };

describe("the canvas's floor and camera", () => {
  it.live("reach a view of the client that sent them, and not another client's", () =>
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
        yield* until(
          () => first.shown().includes("no floor") && second.shown().includes("no floor"),
        );

        yield* first.client.Floor({
          projects: [{ name: "alpha", rect }],
          cards: [{ address: "t1", project: "alpha", title: "alpha / 1", rect }],
        });
        yield* first.client.Camera({ view: rect, zoom: 0.5 });
        yield* until(() => first.shown().includes("floor 1 projects alpha / 1"));
        yield* until(() => first.shown().includes("camera zoom 0.5"));
        // A round trip on the second client: the server answers it after any frame it sent that
        // client earlier, so the absence below is read once those frames would have arrived.
        yield* second.client.Status();
        expect(second.shown().filter((text) => text.startsWith("floor 1"))).toEqual([]);
        expect(second.shown()).not.toContain("camera zoom 0.5");
      }).pipe(Effect.scoped);
      yield* program;
    }),
  );
});
