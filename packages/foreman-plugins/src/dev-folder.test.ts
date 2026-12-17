import { describe, expect, it } from "@effect/vitest";
import { BunServices, BunSocket } from "@effect/platform-bun";
import { Duration, Effect, FileSystem, Layer, Path, Queue, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { fetchPluginStatus, type PluginStatus } from "foreman/plugin-status";
import { HANG_GUARD, waitFor, listening } from "foreman/test-wait";
import { type Frame, PluginContract } from "./contract.ts";
import { watchDevFolder } from "./dev-folder.ts";
import { makePluginHost } from "./plugin-host.ts";
import { pluginServer } from "./server.ts";

// Far from foreman serve's (7341) and the plugin host's (7342) ports.
const PORT = 17448;

/** A plugin as an author writes it: one view that shows `word`. */
const plugin = (word: string) => `
import { Schema } from "effect";
import * as UiSchema from "effect/ui/UiSchema";
import { component, definePlugin, viewOf } from "foreman-plugins/plugin";

const Hello = component({
  name: "Hello",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Never: {} }),
  events: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.text("${word}"),
});

export default definePlugin({
  id: "hello",
  activate: (context) => context.view(viewOf("hello", "hud.left", "Hello", Hello)),
});
`;

describe("the development folder", () => {
  it.live(
    "a plugin written into it appears on the Views stream, a broken edit keeps the old generation and shows its error, and a fix replaces it",
    () =>
      Effect.gen(function* () {
        const program = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "foreman-dev-folder-test-" });
          // The folder does not exist yet: the host makes it.
          const directory = path.join(root, "plugins");
          const file = path.join(directory, "hello", "index.ts");

          const host = yield* makePluginHost;
          yield* watchDevFolder(host, directory, "30 millis");
          yield* Effect.forkScoped(Layer.launch(pluginServer(host, PORT)));
          yield* listening(PORT);

          const frames = yield* Queue.unbounded<Frame>();
          const client = yield* RpcClient.make(PluginContract).pipe(
            Effect.provide(
              yield* Layer.build(
                RpcClient.layerProtocolSocket().pipe(
                  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
                  Layer.provide(RpcSerialization.layerJson),
                ),
              ),
            ),
          );
          yield* Effect.forkScoped(
            client.Views().pipe(Stream.runForEach((frame) => Queue.offer(frames, frame))),
          );

          /** Take frames until `found` picks one; returns the frames passed over too. */
          const until = <A>(found: (frame: Frame) => A | undefined) =>
            Effect.gen(function* () {
              const passed: Array<Frame> = [];
              for (;;) {
                const frame = yield* Queue.take(frames);
                const picked = found(frame);
                if (picked !== undefined) return { picked, passed };
                passed.push(frame);
              }
            }).pipe(Effect.timeout(HANG_GUARD));
          const showing = (word: string) =>
            until((frame) =>
              frame._tag === "Patch" &&
              frame.ops.some(
                (op) => (op._tag === "Text" || op._tag === "SetText") && op.text === word,
              )
                ? frame.view
                : undefined,
            );
          const status = client
            .Status()
            .pipe(Effect.map((all) => all.find((p) => p.id === "hello")));
          const settled = (ready: (row: PluginStatus | undefined) => boolean) =>
            Effect.gen(function* () {
              let row: PluginStatus | undefined;
              yield* waitFor(
                Effect.map(status, (now) => {
                  row = now;
                  return ready(now);
                }),
                "the plugin's status",
              );
              return row;
            });

          // 1. A new plugin file: its view opens, shown with its text.
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, plugin("one"));
          const opened = yield* until((f) => (f._tag === "Opened" ? f : undefined));
          expect(opened.picked.slot).toBe("hud.left");
          yield* showing("one");
          expect(yield* settled((row) => row?.phase === "active")).toMatchObject({
            generation: 0,
            loadError: null,
          });

          // 2. A broken edit: status shows the error; the view stays open.
          yield* fs.writeFileString(file, "export default ;\n");
          const broken = yield* settled((row) => row?.loadError != null);
          expect(broken).toMatchObject({ generation: 0, phase: "active" });
          expect(broken?.loadError).toEqual(expect.any(String));
          expect(yield* Queue.size(frames)).toBe(0);

          // 3. A fix: the new generation replaces the old, whose view closes.
          yield* fs.writeFileString(file, plugin("two"));
          const swapped = yield* until((f) => (f._tag === "Opened" ? f : undefined));
          expect(swapped.picked.view).not.toBe(opened.picked.view);
          yield* showing("two");
          expect(
            yield* settled((row) => row?.generation === 1 && row.loadError === null),
          ).toMatchObject({ phase: "active" });

          // `foreman plugins status` asks the same socket.
          const asked = yield* fetchPluginStatus(PORT);
          expect(asked.map((row) => [row.id, row.generation, row.phase])).toEqual([
            ["hello", 1, "active"],
          ]);

          // Removing the folder unloads the plugin.
          yield* fs.remove(path.dirname(file), { recursive: true });
          yield* settled((row) => row === undefined);
        }).pipe(
          Effect.scoped,
          Effect.provide(BunServices.layer),
          Effect.timeout(Duration.seconds(60)),
        );
        yield* program;
      }),
  );
});
