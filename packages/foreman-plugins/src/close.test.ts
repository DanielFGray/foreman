import { describe, expect, it } from "@effect/vitest";
import { BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Schema, Stream } from "effect";
import * as UiSchema from "effect/ui/UiSchema";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { PluginContract, type Frame } from "./contract.ts";
import { definePlugin, makePluginHost } from "./plugin-host.ts";
import { pluginServer } from "./server.ts";
import { viewFor } from "./views.ts";
import { component } from "./vocabulary.ts";
import { until, listening } from "foreman/test-wait";

// A port far from foreman serve's (7341), the plugin host's (7342) and room.test.ts's.
const PORT = 17448;

/** Each close button press the host ran, by the view that was pressed. */
const pressed: Array<string> = [];

const Message = UiSchema.TaggedEnum({ Nothing: {} });

const plain = component({
  name: "Plain",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Message,
  events: Schema.Never,
}).make({
  init: () => ({}),
  update: ($, message) => Message.match(message, { Nothing: () => $.model }),
  view: (h) => h.text("plain"),
});

/** One view with a close handler and one without. */
const pair = definePlugin({
  id: "pair",
  activate: (context) =>
    Effect.gen(function* () {
      yield* context.view(
        viewFor(
          "shut",
          "hud.left",
          "Shut",
          () => plain,
          Effect.sync(() => void pressed.push("shut")),
        ),
      );
      yield* context.view(viewFor("kept", "hud.right", "Kept", () => plain));
    }),
});

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("a panel's close button", () => {
  it.live("is offered only to a view with a close handler, and runs that handler", () =>
    Effect.gen(function* () {
      const program = Effect.gen(function* () {
        const host = yield* makePluginHost;
        yield* host.load(pair);
        yield* Effect.forkScoped(Layer.launch(pluginServer(host, PORT)));
        yield* listening(PORT);

        const client = yield* RpcClient.make(PluginContract).pipe(
          Effect.provide(yield* Layer.build(canvasClient)),
        );
        const frames: Array<Frame> = [];
        yield* Effect.forkScoped(
          client.Views().pipe(Stream.runForEach((frame) => Effect.sync(() => frames.push(frame)))),
        );
        const opened = () => frames.flatMap((frame) => (frame._tag === "Opened" ? [frame] : []));
        yield* until(() => opened().length === 2);
        const shut = opened().find((frame) => frame.key === "pair/shut")!;
        const kept = opened().find((frame) => frame.key === "pair/kept")!;
        expect([shut.closable, kept.closable]).toEqual([true, false]);

        // The title bar's button is an event on node 0, which no node listens for.
        expect(yield* client.Event({ view: shut.view, node: 0, event: "close", payload: {} })).toBe(
          true,
        );
        expect(pressed).toEqual(["shut"]);

        // A view with no handler takes no close, and another event on node 0 is not one.
        expect(yield* client.Event({ view: kept.view, node: 0, event: "close", payload: {} })).toBe(
          false,
        );
        expect(yield* client.Event({ view: shut.view, node: 0, event: "click", payload: {} })).toBe(
          false,
        );
        expect(pressed).toEqual(["shut"]);
      }).pipe(Effect.scoped);
      yield* program;
    }),
  );
});
