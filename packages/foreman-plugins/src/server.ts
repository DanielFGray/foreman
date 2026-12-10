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
import { layerUiSerialization } from "foreman/ui-serialization";
import { type Frame, PluginContract } from "./contract.ts";
import type { PluginHost, RegisteredView } from "./plugin-host.ts";
import { makeWireHost, type WireHost } from "./wire-host.ts";

export { DEFAULT_PLUGIN_PORT } from "foreman/plugin-status";
export const PLUGIN_RPC_PATH = "/rpc" as const;

/** The Layer that answers `PluginContract` for `host`. */
export const pluginHandlers = (host: PluginHost) =>
  Layer.unwrap(
    Effect.sync(() => {
      // Event is a call apart from the Views stream, so it finds a view's
      // WireHost here. An entry lives exactly as long as its view is open.
      const open = new Map<string, WireHost>();
      let minted = 0;
      // The project each connection's camera rests on, by the RPC server's client id.
      // Focus is a call apart from Views, so either may reach a connection first.
      const focuses = new Map<number, SubscriptionRef.SubscriptionRef<Option.Option<string>>>();
      const focusOf = (client: number) =>
        Effect.suspend(() => {
          const known = focuses.get(client);
          if (known !== undefined) return Effect.succeed(known);
          return SubscriptionRef.make(Option.none<string>()).pipe(
            Effect.tap((made) => Effect.sync(() => void focuses.set(client, made))),
          );
        });

      const views = (client: number) =>
        Stream.callback<Frame>((queue) =>
          Effect.gen(function* () {
            const focus = yield* focusOf(client);
            const mounted = new Map<RegisteredView, Scope.Closeable>();
            const send = (frame: Frame) => Queue.offerUnsafe(queue, frame);

            const show = (view: RegisteredView) =>
              Effect.gen(function* () {
                const scope = Scope.makeUnsafe();
                mounted.set(view, scope);
                // A new id for every mount: an event for a view that closed answers nothing.
                const id = `${view.plugin}/${view.name}#${minted++}`;
                const wire = makeWireHost((ops) => send({ _tag: "Patch", view: id, ops }));
                open.set(id, wire);
                send({ _tag: "Opened", view: id, slot: view.slot });
                // Finalizers run last-in first: the view unmounts, then it closes.
                yield* Scope.addFinalizer(
                  scope,
                  Effect.sync(() => {
                    open.delete(id);
                    send({ _tag: "Closed", view: id });
                  }),
                );
                yield* view.spec
                  .mount(wire, {
                    command: (command) => Effect.sync(() => send({ _tag: "Command", command })),
                    focus: SubscriptionRef.changes(focus),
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

            yield* Effect.addFinalizer(() => Effect.sync(() => void focuses.delete(client)));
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
          focusOf(client.id).pipe(
            Effect.flatMap((focus) => SubscriptionRef.set(focus, Option.fromNullishOr(project))),
          ),
        Status: () => host.status,
        Event: ({ view, node, event, payload }) =>
          Effect.sync(() => open.get(view)?.event(node, event, payload) ?? false),
      });
    }),
  );

/**
 * Admit a request with no `Origin` header and a `Host` that names this
 * listener. A browser page always sends `Origin`, so no web page can drive a
 * plugin's buttons; the canvas client sends none.
 */
const gateMiddleware = (port: number) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const host = headers.host;
        const admitted =
          headers.origin === undefined &&
          (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
        return admitted ? yield* httpEffect : HttpServerResponse.empty({ status: 403 });
      }),
    { global: true },
  );

/** Listen on 127.0.0.1 at `port` and serve `PluginContract` for `host`. */
export const pluginServer = (host: PluginHost, port: number) =>
  HttpRouter.serve(
    Layer.mergeAll(
      RpcServer.layerHttp({ group: PluginContract, path: PLUGIN_RPC_PATH, protocol: "websocket" }),
      gateMiddleware(port),
    ).pipe(Layer.provide(layerUiSerialization), Layer.provide(pluginHandlers(host))),
    { disableLogger: true },
  ).pipe(
    Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port })),
    Layer.provide(BunServices.layer),
  );
