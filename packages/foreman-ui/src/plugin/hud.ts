/**
 * The page's HUD: the views the plugin host shows beside the floor, each drawn
 * by the web renderer. The host (`foreman-plugins`) owns the plugins. This
 * module opens the host's `Views` stream, mounts one panel per `Opened` frame,
 * applies each `Patch` to that panel, and sends the panel's events back as
 * `Event` calls.
 *
 * The host admits this page's origin (`foreman-plugins/server`), so the page
 * connects to it from the page's own host name.
 */
import { BrowserSocket } from "@effect/platform-browser";
import { Effect, Fiber, Layer, Schedule, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { DEFAULT_PLUGIN_PORT } from "foreman/plugin-status-contract";
import { type Frame, PluginContract } from "foreman-plugins/contract";
import { makeWebRenderer, type TerminalCard, type WebRenderer } from "./web-renderer.ts";

/** The plugin host's WebSocket, on the page's host name at the host's port. */
export const pluginHostUrl = (location: Pick<Location, "hostname" | "protocol">): string =>
  `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.hostname}:${DEFAULT_PLUGIN_PORT}/rpc`;

/** One mounted view: its panel and the renderer that draws into the panel's body. */
interface Panel {
  readonly element: HTMLElement;
  readonly renderer: WebRenderer;
}

type Send = (view: string, node: number, event: string, payload: Record<string, unknown>) => void;

/**
 * Starts the HUD in `container`. While the host is down it retries each
 * second. Returns a function that stops it and removes its panels.
 */
export const startHud = (container: HTMLElement, url: string, card: TerminalCard): (() => void) => {
  const panels = new Map<string, Panel>();

  const reset = () => {
    for (const panel of panels.values()) panel.renderer.dispose();
    panels.clear();
    container.replaceChildren();
  };

  const mount = (frame: Extract<Frame, { _tag: "Opened" }>, send: Send) => {
    const element = document.createElement("section");
    element.className = "hud-view";
    element.dataset.slot = frame.slot;
    const header = document.createElement("header");
    header.textContent = frame.title;
    const body = document.createElement("div");
    body.className = "hud-body";
    element.append(header, body);
    const emit = (node: number, event: string, payload: Record<string, unknown>) =>
      send(frame.view, node, event, payload);
    if (frame.closable) {
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "×";
      close.addEventListener("click", () => emit(0, "close", {}));
      header.append(close);
    }
    container.append(element);
    panels.set(frame.view, { element, renderer: makeWebRenderer(body, { emit, card }) });
  };

  const unmount = (view: string) => {
    const panel = panels.get(view);
    if (panel === undefined) return;
    panel.renderer.dispose();
    panel.element.remove();
    panels.delete(view);
  };

  const apply = (frame: Frame, send: Send) => {
    switch (frame._tag) {
      case "Opened":
        return mount(frame, send);
      case "Patch":
        return panels.get(frame.view)?.renderer.apply(frame.ops);
      case "Closed":
        return unmount(frame.view);
      case "Command":
        return;
    }
  };

  const connection = Layer.provide(
    RpcClient.layerProtocolSocket({
      retryTransientErrors: true,
      retryPolicy: Schedule.spaced("1 second"),
    }),
    Layer.mergeAll(BrowserSocket.layerWebSocket(url), RpcSerialization.layerJson),
  );

  // One session is one client: its Views stream, until the host or the socket ends it.
  const session = Effect.gen(function* () {
    const client = yield* RpcClient.make(PluginContract);
    // An event is sent from a DOM listener, outside this fiber, with this fiber's services.
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const send: Send = (view, node, event, payload) =>
      void runFork(client.Event({ view, node, event, payload }).pipe(Effect.ignore));
    reset();
    yield* client.Views().pipe(Stream.runForEach((frame) => Effect.sync(() => apply(frame, send))));
  }).pipe(Effect.scoped, Effect.provide(connection), Effect.ignore);

  const fiber = Effect.runFork(
    Effect.forever(session.pipe(Effect.andThen(Effect.sleep("1 second")))),
  );
  return () => {
    Effect.runFork(Fiber.interrupt(fiber));
    reset();
  };
};
