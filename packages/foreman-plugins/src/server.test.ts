import { describe, expect, it } from "@effect/vitest";
import { BunHttpServer, BunServices, BunSocket } from "@effect/platform-bun";
import { Duration, Effect, Fiber, Layer, Queue, Stream } from "effect";
import { HttpRouter } from "effect/http";
import { RpcClient, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import type { FactoryView } from "foreman/factory-view";
import { Factory } from "foreman/ui-contract";
import { layerUiSerialization } from "foreman/ui-serialization";
import { type Frame, PluginContract } from "./contract.ts";
import { foremanClient } from "./foreman-client.ts";
import { makePluginHost, type PluginHost } from "./plugin-host.ts";
import { pluginServer } from "./server.ts";
import { Waiting } from "../plugins/agent-attention/attention.ts";
import needsYou from "../plugins/needs-you/index.ts";
import { definePlugin } from "./plugin-host.ts";
import { HANG_GUARD, waitFor, listening } from "foreman/test-wait";

// Ports far from foreman serve's (7341) and the plugin host's (7342): a live
// serve may be listening there.
const SERVE_PORT = 17441;
const PLUGIN_PORT = 17442;

const reading = (texts: ReadonlyArray<string>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  mode: "running",
  slots: 1,
  slotStalls: [],
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [],
  links: [],
  alerts: texts.map((text, i) => ({
    scope: "task",
    key: `t${i}`,
    project: i === 0 ? "foreman" : null,
    text,
    detail: null,
    actions: [],
  })),
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

/** A stand-in for foreman serve: only the Factory stream of its UI contract, one reading. */
const fakeServe = (view: FactoryView) => {
  const group = RpcGroup.make(Factory);
  return HttpRouter.serve(
    RpcServer.layerHttp({ group, path: "/rpc", protocol: "websocket" }).pipe(
      Layer.provide(layerUiSerialization),
      Layer.provide(
        group.toLayer({ Factory: () => Stream.concat(Stream.make(view), Stream.never) }),
      ),
    ),
    { disableLogger: true },
  ).pipe(
    Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port: SERVE_PORT })),
    Layer.provide(BunServices.layer),
  );
};

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PLUGIN_PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

const phases = (host: PluginHost) =>
  host.status.pipe(Effect.map((all) => Object.fromEntries(all.map((p) => [p.id, p.phase]))));

describe("the plugin host against a serve that goes away and comes back", () => {
  it.live(
    "needs-you shows foreman's list, pans on a click, deactivates with serve and returns",
    () =>
      Effect.gen(function* () {
        const program = Effect.gen(function* () {
          const host = yield* makePluginHost;
          yield* host.load(
            foremanClient({
              url: `ws://127.0.0.1:${SERVE_PORT}/rpc`,
              backoff: "50 millis",
              maxBackoff: "100 millis",
            }),
          );
          yield* host.load(needsYou);
          // No terminal waits: needs-you lists foreman's alerts alone.
          yield* host.load(
            definePlugin({
              id: "no-terminals",
              provide: [Waiting],
              activate: (context) => context.provide(Waiting, Stream.make([])),
            }),
          );
          yield* Effect.forkScoped(Layer.launch(pluginServer(host, PLUGIN_PORT)));

          yield* listening(PLUGIN_PORT);
          const frames = yield* Queue.unbounded<Frame>();
          const client = yield* RpcClient.make(PluginContract).pipe(
            Effect.provide(yield* Layer.build(canvasClient)),
          );
          yield* Effect.forkScoped(
            client.Views().pipe(Stream.runForEach((frame) => Queue.offer(frames, frame))),
          );
          /** Take frames until `found` picks one; the frames before it are dropped. */
          const until = <A>(found: (frame: Frame) => A | undefined) =>
            Effect.gen(function* () {
              for (;;) {
                const picked = found(yield* Queue.take(frames));
                if (picked !== undefined) return picked;
              }
            }).pipe(Effect.timeout(HANG_GUARD));

          // Serve is down: the plugin waits, and the canvas has no view.
          yield* waitFor(
            Effect.map(phases(host), (now) => now["needs-you"] === "waiting"),
            "needs-you to wait for serve",
          );
          expect(yield* phases(host)).toEqual({
            "foreman-client": "active",
            "needs-you": "waiting",
            "no-terminals": "active",
          });
          expect(yield* Queue.size(frames)).toBe(0);

          // Serve comes up: the view opens and fills with foreman's list.
          const firstServe = yield* Effect.forkChild(
            Layer.launch(fakeServe(reading(["decide this", "unowned"]))),
          );
          const opened = yield* until((f) => (f._tag === "Opened" ? f : undefined));
          expect(opened.slot).toBe("hud.left");
          expect(opened.key).toBe("needs-you/list");
          expect(opened.title).toBe("Needs you");
          const button = yield* Effect.gen(function* () {
            let listen: number | undefined;
            let sawList = false;
            for (;;) {
              const frame = yield* Queue.take(frames);
              if (frame._tag !== "Patch") continue;
              for (const op of frame.ops) {
                if (op._tag === "Listen") listen = op.id;
                if (op._tag === "Prop" && op.name === "title" && op.value === "needs you · 2")
                  sawList = true;
              }
              if (sawList && listen !== undefined) return listen;
            }
          }).pipe(Effect.timeout(HANG_GUARD));

          // A click on the row of task t0 in project "foreman" sends PanToTask to this client.
          expect(
            yield* client.Event({ view: opened.view, node: button, event: "click", payload: {} }),
          ).toBe(true);
          const command = yield* until((f) => (f._tag === "Command" ? f.command : undefined));
          expect(command).toEqual({ _tag: "PanToTask", project: "foreman", id: "t0" });
          // An event for a node that does not exist is not an error.
          expect(
            yield* client.Event({ view: opened.view, node: 9999, event: "click", payload: {} }),
          ).toBe(false);

          // Serve goes away: the plugin deactivates, its view closes, the host keeps running.
          yield* Fiber.interrupt(firstServe);
          const closed = yield* until((f) => (f._tag === "Closed" ? f : undefined));
          expect(closed.view).toBe(opened.view);
          expect(yield* phases(host)).toEqual({
            "foreman-client": "active",
            "needs-you": "waiting",
            "no-terminals": "active",
          });
          expect(
            yield* client.Event({ view: opened.view, node: button, event: "click", payload: {} }),
          ).toBe(false);

          // Serve comes back: the plugin activates again, under a new view id.
          const secondServe = yield* Effect.forkChild(Layer.launch(fakeServe(reading(["again"]))));
          const reopened = yield* until((f) => (f._tag === "Opened" ? f : undefined));
          expect(reopened.view).not.toBe(opened.view);
          yield* until((f) =>
            f._tag === "Patch" && f.view === reopened.view && f.ops.some((o) => o._tag === "Create")
              ? true
              : undefined,
          );
          expect(yield* phases(host)).toEqual({
            "foreman-client": "active",
            "needs-you": "active",
            "no-terminals": "active",
          });
          yield* Fiber.interrupt(secondServe);
        }).pipe(Effect.scoped, Effect.timeout(Duration.seconds(40)));
        yield* program;
      }),
  );

  it.live("the server admits the Factory page's origin and refuses any other Origin", () =>
    Effect.gen(function* () {
      const port = 17449;
      const page = "http://127.0.0.1:17441";
      const program = Effect.gen(function* () {
        const host = yield* makePluginHost;
        yield* Effect.forkScoped(Layer.launch(pluginServer(host, port, [page])));
        yield* listening(port);
        const url = `http://127.0.0.1:${port}/rpc`;
        const fromOther = yield* Effect.promise(() =>
          fetch(url, { headers: { origin: "https://example.com" } }),
        );
        const fromPage = yield* Effect.promise(() => fetch(url, { headers: { origin: page } }));
        const fromCanvas = yield* Effect.promise(() => fetch(url));
        // Past the gate, the route wants a WebSocket upgrade, so an admitted request gets 400.
        return [fromOther.status, fromPage.status, fromCanvas.status];
      }).pipe(Effect.scoped);
      expect(yield* program).toEqual([403, 400, 400]);
    }),
  );
});
