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
const PORT = 17444;

const Message = UiSchema.TaggedEnum({ Focused: { project: Schema.NullOr(Schema.String) } });

/** A view that shows the project its client's camera rests on. */
const echo = definePlugin({
  id: "focus-echo",
  activate: (context) =>
    context.view(
      viewFor("focus-echo", "hud.left", "Focus echo", (canvas) =>
        component({
          name: "FocusEcho",
          props: Schema.Struct({}),
          model: Schema.Struct({ project: Schema.NullOr(Schema.String) }),
          message: Message,
          events: Schema.Never,
        }).make({
          init: () => ({ project: null }),
          update: ($, message) =>
            Message.match(message, { Focused: ({ project }) => $.evolve({ project }) }),
          subscriptions: () => [
            Subscription.make(
              "focus",
              canvas.focus.pipe(
                Stream.map((focus) => Message.Focused({ project: Option.getOrNull(focus) })),
              ),
            ),
          ],
          view: (h, model) => h.text(`focus: ${model.project ?? "none"}`),
        }),
      ),
    ),
});

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("the canvas's focus", () => {
  it.live("reaches a view of the client that sent it, and not another client's", () =>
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
        yield* until(() => first.shown().includes("focus: none"));
        yield* until(() => second.shown().includes("focus: none"));

        yield* first.client.Focus({ project: "alpha" });
        yield* until(() => first.shown().includes("focus: alpha"));
        // A round trip on the second client: the server answers it after any frame it sent that
        // client earlier, so the absence below is read once those frames would have arrived.
        yield* second.client.Status();
        expect(second.shown()).not.toContain("focus: alpha");

        // The camera leaves every project.
        yield* first.client.Focus({ project: null });
        yield* until(() => first.shown().at(-1) === "focus: none");
      }).pipe(Effect.scoped);
      yield* program;
    }),
  );
});
