/**
 * A plugin's view: an `effect/ui` component of the foreman vocabulary and the
 * slot where the canvas puts it. The plugin host mounts it once per canvas
 * connection, on that connection's WireHost, so each client has its own Model.
 */
import { Effect, Layer, Option, Schema, Stream } from "effect";
import * as Scope from "effect/Scope";
import * as Command from "effect/ui/Command";
import type * as Component from "effect/ui/Component";
import * as Renderer from "effect/ui/Renderer";
import type { CanvasCommand, Slot as SlotSchema } from "./contract.ts";
import type { Elements } from "./vocabulary.ts";
import type { WireHost } from "./wire-host.ts";

/** Where a view's container goes. */
export type Slot = typeof SlotSchema.Type;

/** What a mounted view may do to the client that draws it. */
export interface CanvasSink {
  readonly command: (command: CanvasCommand) => Effect.Effect<void>;
  /**
   * The project the client's camera has settled on: the current one first,
   * then each change. None while it rests on no project, or the client has not
   * said. It is per client, like the view.
   */
  readonly focus: Stream.Stream<Option.Option<string>>;
}

/**
 * The PanTo Command: fly the client's camera to a project. A view's `update`
 * issues it; the host answers it with a `Command` frame to the client that
 * drew the view.
 */
export class PanTo extends Command.Service<PanTo>()("foreman/PanTo", {
  args: { project: Schema.String },
}) {}

/**
 * The FocusTerminal Command: fly the client's camera to a terminal's card, by
 * its hc address, and give that card the keyboard.
 */
export class FocusTerminal extends Command.Service<FocusTerminal>()("foreman/FocusTerminal", {
  args: { address: Schema.String },
}) {}

/**
 * The Attach Command: show a terminal the client's floor has no card for yet.
 * The client flies to the card when the terminal appears.
 */
export class Attach extends Command.Service<Attach>()("foreman/Attach", {
  args: { address: Schema.String },
}) {}

/** The Commands a view may issue. */
export type ViewCommands = PanTo | FocusTerminal | Attach;

export interface ViewSpec {
  readonly name: string;
  readonly slot: Slot;
  /** Mount the view on `wire`; it unmounts when the calling scope closes. */
  readonly mount: (wire: WireHost, canvas: CanvasSink) => Effect.Effect<void, never, Scope.Scope>;
}

/** A canvas that never says where its camera rests. */
export const NO_FOCUS: Stream.Stream<Option.Option<string>> = Stream.make(Option.none());

type ViewComponent = Component.Members<string, {}, any, any, any, ViewCommands, Elements, any>;

/** A view that shows `component`, with no props, in `slot`. */
export const viewOf = (name: string, slot: Slot, component: ViewComponent): ViewSpec =>
  viewFor(name, slot, () => component);

/**
 * A view whose component is made for the client that shows it, from that
 * client's `CanvasSink`: for a view that follows the client's focus.
 */
export const viewFor = (
  name: string,
  slot: Slot,
  make: (canvas: CanvasSink) => ViewComponent,
): ViewSpec => ({
  name,
  slot,
  mount: (wire, canvas) =>
    Renderer.mount(make(canvas), {}, wire.root).pipe(
      Effect.asVoid,
      Effect.provide(
        Layer.mergeAll(
          wire.layer,
          PanTo.toLayer(({ project }) => canvas.command({ _tag: "PanTo", project })),
          FocusTerminal.toLayer(({ address }) =>
            canvas.command({ _tag: "FocusTerminal", address }),
          ),
          Attach.toLayer(({ address }) => canvas.command({ _tag: "Attach", address })),
        ),
      ),
    ),
});
