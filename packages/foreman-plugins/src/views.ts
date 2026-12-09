/**
 * A plugin's view: an `effect/ui` component of the foreman vocabulary and the
 * slot where the canvas puts it. The plugin host mounts it once per canvas
 * connection, on that connection's WireHost, so each client has its own Model.
 */
import { Effect, Layer, Schema } from "effect";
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
}

/**
 * The PanTo Command: fly the client's camera to a project. A view's `update`
 * issues it; the host answers it with a `Command` frame to the client that
 * drew the view.
 */
export class PanTo extends Command.Service<PanTo>()("foreman/PanTo", {
  args: { project: Schema.String },
}) {}

/** The Commands a view may issue. */
export type ViewCommands = PanTo;

export interface ViewSpec {
  readonly name: string;
  readonly slot: Slot;
  /** Mount the view on `wire`; it unmounts when the calling scope closes. */
  readonly mount: (wire: WireHost, canvas: CanvasSink) => Effect.Effect<void, never, Scope.Scope>;
}

/** A view that shows `component`, with no props, in `slot`. */
export const viewOf = (
  name: string,
  slot: Slot,
  component: Component.Members<string, {}, any, any, any, ViewCommands, Elements, any>,
): ViewSpec => ({
  name,
  slot,
  mount: (wire, canvas) =>
    Renderer.mount(component, {}, wire.root).pipe(
      Effect.asVoid,
      Effect.provide(
        Layer.mergeAll(
          wire.layer,
          PanTo.toLayer(({ project }) => canvas.command({ _tag: "PanTo", project })),
        ),
      ),
    ),
});
