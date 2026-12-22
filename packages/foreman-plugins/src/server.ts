/**
 * The plugin host's server: `PluginContract` over an Effect RPC WebSocket
 * (`src/contract.ts`), with the same JSON framing as foreman's UI server.
 *
 * Every `Views` subscription is one canvas client. It gets each active view
 * mounted on a WireHost of its own, and follows the host's views: a plugin
 * that deactivates closes its views, and one that activates again opens them
 * fresh, under new view ids.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { Effect, Exit, Layer, Option, Queue, Scope, Stream, SubscriptionRef } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcServer } from "effect/rpc";
import { type Gate, admits } from "foreman/ui-server";
import { layerUiSerialization } from "foreman/ui-serialization";
import { type CanvasAction, type Frame, PluginContract } from "./contract.ts";
import type { PluginHost, RegisteredView } from "./plugin-host.ts";
import type { Selectable } from "./contract.ts";
import type { CameraView, FloorView, RoomView } from "./views.ts";
import { makeWireHost, type WireHost } from "./wire-host.ts";

export { DEFAULT_PLUGIN_PORT } from "foreman/plugin-status";
export const PLUGIN_RPC_PATH = "/rpc" as const;

/** The node a view's frame events name: its container, which the title bar's buttons belong to. */
const CHROME_NODE = 0;

/** What one canvas client has said of itself; each is the latest value. */
interface ClientState {
  readonly focus: SubscriptionRef.SubscriptionRef<Option.Option<string>>;
  readonly selection: SubscriptionRef.SubscriptionRef<Option.Option<Selectable>>;
  readonly floor: SubscriptionRef.SubscriptionRef<FloorView>;
  readonly camera: SubscriptionRef.SubscriptionRef<Option.Option<CameraView>>;
  readonly actions: SubscriptionRef.SubscriptionRef<ReadonlyArray<CanvasAction>>;
}

const makeClientState = Effect.all({
  focus: SubscriptionRef.make(Option.none<string>()),
  selection: SubscriptionRef.make(Option.none<Selectable>()),
  floor: SubscriptionRef.make<FloorView>({ projects: [], cards: [] }),
  camera: SubscriptionRef.make(Option.none<CameraView>()),
  actions: SubscriptionRef.make<ReadonlyArray<CanvasAction>>([]),
});

/** The Layer that answers `PluginContract` for `host`. */
export const pluginHandlers = (host: PluginHost) =>
  Layer.unwrap(
    Effect.sync(() => {
      // Event is a call apart from the Views stream, so it finds a view's
      // WireHost here. An entry lives exactly as long as its view is open.
      const open = new Map<string, WireHost>();
      // The room each open view's content has, by view id: a panel's own, so it lives as long as the view.
      const rooms = new Map<string, SubscriptionRef.SubscriptionRef<Option.Option<RoomView>>>();
      // What each open view's close button does, by view id: the spec's `close`, for a view that has one.
      const closers = new Map<string, Effect.Effect<void>>();
      let minted = 0;
      // What each connection's client has said of its camera and floor, by the RPC
      // server's client id. Focus, Selection, Floor, Camera and Actions are calls apart from Views, so
      // either side may reach a connection first.
      const clients = new Map<number, ClientState>();
      const stateOf = (client: number) =>
        Effect.suspend(() => {
          const known = clients.get(client);
          if (known !== undefined) return Effect.succeed(known);
          return makeClientState.pipe(
            Effect.tap((made) => Effect.sync(() => void clients.set(client, made))),
          );
        });

      const views = (client: number) =>
        Stream.callback<Frame>((queue) =>
          Effect.gen(function* () {
            const state = yield* stateOf(client);
            const mounted = new Map<RegisteredView, Scope.Closeable>();
            const send = (frame: Frame) => Queue.offerUnsafe(queue, frame);

            const show = (view: RegisteredView) =>
              Effect.gen(function* () {
                const scope = Scope.makeUnsafe();
                mounted.set(view, scope);
                // A new id for every mount: an event for a view that closed answers nothing.
                const key = `${view.plugin}/${view.name}`;
                const id = `${key}#${minted++}`;
                const wire = makeWireHost((ops) => send({ _tag: "Patch", view: id, ops }));
                const room = yield* SubscriptionRef.make(Option.none<RoomView>());
                open.set(id, wire);
                rooms.set(id, room);
                if (view.spec.close !== undefined) closers.set(id, view.spec.close);
                send({
                  _tag: "Opened",
                  view: id,
                  slot: view.slot,
                  key,
                  title: view.spec.title,
                  closable: view.spec.close !== undefined,
                });
                // Finalizers run last-in first: the view unmounts, then it closes.
                yield* Scope.addFinalizer(
                  scope,
                  Effect.sync(() => {
                    open.delete(id);
                    rooms.delete(id);
                    closers.delete(id);
                    send({ _tag: "Closed", view: id });
                  }),
                );
                yield* view.spec
                  .mount(wire, {
                    command: (command) => Effect.sync(() => send({ _tag: "Command", command })),
                    focus: SubscriptionRef.changes(state.focus),
                    selection: SubscriptionRef.changes(state.selection),
                    floor: SubscriptionRef.changes(state.floor),
                    camera: SubscriptionRef.changes(state.camera),
                    room: SubscriptionRef.changes(room),
                    actions: SubscriptionRef.changes(state.actions),
                  })
                  .pipe(Effect.provideService(Scope.Scope, scope));
              });

            const follow = (all: ReadonlyArray<RegisteredView>) =>
              Effect.gen(function* () {
                for (const [view, scope] of mounted) {
                  if (all.includes(view)) continue;
                  mounted.delete(view);
                  yield* Scope.close(scope, Exit.void);
                }
                for (const view of all) if (!mounted.has(view)) yield* show(view);
              });

            yield* Effect.addFinalizer(() => Effect.sync(() => void clients.delete(client)));
            yield* Effect.addFinalizer(() =>
              Effect.forEach([...mounted.values()], (scope) => Scope.close(scope, Exit.void), {
                discard: true,
              }),
            );
            yield* SubscriptionRef.changes(host.views).pipe(Stream.runForEach(follow));
          }),
        );

      return PluginContract.toLayer({
        Views: (_payload, { client }) => views(client.id),
        Focus: ({ project }, { client }) =>
          stateOf(client.id).pipe(
            Effect.flatMap((state) =>
              SubscriptionRef.set(state.focus, Option.fromNullishOr(project)),
            ),
          ),
        Selection: ({ selection }, { client }) =>
          stateOf(client.id).pipe(
            Effect.flatMap((state) =>
              SubscriptionRef.set(state.selection, Option.fromNullishOr(selection)),
            ),
          ),
        Floor: (floor, { client }) =>
          stateOf(client.id).pipe(
            Effect.flatMap((state) => SubscriptionRef.set(state.floor, floor)),
          ),
        Camera: (camera, { client }) =>
          stateOf(client.id).pipe(
            Effect.flatMap((state) => SubscriptionRef.set(state.camera, Option.some(camera))),
          ),
        // A room for a view that is gone is not an error: the view closed while the client's call was in flight.
        Room: ({ view, w, h }) =>
          Effect.suspend(() => {
            const room = rooms.get(view);
            return room === undefined
              ? Effect.void
              : SubscriptionRef.set(room, Option.some({ w, h }));
          }),
        Actions: ({ actions }, { client }) =>
          stateOf(client.id).pipe(
            Effect.flatMap((state) => SubscriptionRef.set(state.actions, actions)),
          ),
        Status: () => host.status,
        Event: ({ view, node, event, payload }) => {
          // The title bar is the canvas's, not the plugin's tree: its close button is an event on node 0 that no node listens for.
          const close = node === CHROME_NODE && event === "close" ? closers.get(view) : undefined;
          return close !== undefined
            ? close.pipe(Effect.as(true))
            : Effect.sync(() => open.get(view)?.event(node, event, payload) ?? false);
        },
      });
    }),
  );

/**
 * The gate the plugin host serves: the loopback names of its own listener,
 * and the page origins the Factory web app is served from. A request with no
 * `Origin` (the canvas client) or with one of those origins is admitted; any
 * other page is refused, so no web page it does not serve can drive a
 * plugin's buttons. `admits` is the UI server's check, so both listeners
 * share one rule.
 */
const gateMiddleware = (port: number, pageOrigins: ReadonlyArray<string>) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const gate: Gate = {
          hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`]),
          origins: pageOrigins,
        };
        return admits(gate, { host: headers.host, origin: headers.origin })
          ? yield* httpEffect
          : HttpServerResponse.empty({ status: 403 });
      }),
    { global: true },
  );

/**
 * Listen on 127.0.0.1 at `port` and serve `PluginContract` for `host`.
 * `pageOrigins` are the `Origin` values of the web pages allowed to call it.
 */
export const pluginServer = (
  host: PluginHost,
  port: number,
  pageOrigins: ReadonlyArray<string> = [],
) =>
  HttpRouter.serve(
    Layer.mergeAll(
      RpcServer.layerHttp({ group: PluginContract, path: PLUGIN_RPC_PATH, protocol: "websocket" }),
      gateMiddleware(port, pageOrigins),
    ).pipe(Layer.provide(layerUiSerialization), Layer.provide(pluginHandlers(host))),
    { disableLogger: true },
  ).pipe(
    Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port })),
    Layer.provide(BunServices.layer),
  );
