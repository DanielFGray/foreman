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

// A port far from foreman serve's (7341) and the plugin host's (7342).
const PORT = 17447;

const Message = UiSchema.TaggedEnum({ Sized: { text: Schema.String } });

/** A view that shows the room its client says its content has. */
const echo = definePlugin({
  id: "room-echo",
  activate: (context) =>
    context.view(
      viewFor("room-echo", "hud.left", "Room echo", (canvas) =>
        component({
          name: "RoomEcho",
          props: Schema.Struct({}),
          model: Schema.Struct({ text: Schema.String }),
          message: Message,
          events: Schema.Never,
        }).make({
          init: () => ({ text: "none" }),
          update: ($, message) =>
            Message.match(message, { Sized: ({ text }) => $.evolve({ text }) }),
          subscriptions: () => [
            Subscription.make(
              "room",
              canvas.room.pipe(
                Stream.map((room) =>
                  Message.Sized({
                    text: Option.match(room, {
                      onNone: () => "none",
                      onSome: ({ w, h }) => `${w}x${h}`,
                    }),
                  }),
                ),
              ),
            ),
          ],
          view: (h, model) => h.text(`room: ${model.text}`),
        }),
      ),
    ),
});

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("the canvas's room for a view", () => {
  it.live("reaches the view it was sent for, and not another client's", () =>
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
          const viewId = () => {
            const mounted = frames.find((frame) => frame._tag === "Opened");
            return mounted?._tag === "Opened" ? mounted.view : undefined;
          };
          return { client, shown, viewId };
        });

        const first = yield* connect;
        const second = yield* connect;
        yield* until(() => first.shown().includes("room: none"));
        yield* until(() => second.shown().includes("room: none"));
        const view = first.viewId();
        expect(view).toBeDefined();

        yield* first.client.Room({ view: view!, w: 420, h: 300 });
        yield* until(() => first.shown().includes("room: 420x300"));
        // A round trip on the second client: the server answers it after any frame it sent that
        // client earlier, so the absence below is read once those frames would have arrived.
        yield* second.client.Status();
        expect(second.shown()).not.toContain("room: 420x300");

        // A room for a view that has closed is dropped, not an error.
        yield* first.client.Room({ view: "gone", w: 1, h: 1 });
        yield* first.client.Room({ view: view!, w: 900, h: 640 });
        yield* until(() => first.shown().at(-1) === "room: 900x640");
      }).pipe(Effect.scoped);
      yield* program;
    }),
  );
});
