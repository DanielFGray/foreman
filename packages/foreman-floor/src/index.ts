/**
 * The floor as a pane: one project's line, its tasks and their agents'
 * terminals (`packages/foreman/docs/design/floor.md`).
 */
import { DateTime, Effect, Layer, Option, Stream } from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { definePlugin } from "trellis";
import { PaneRefused, Panes } from "trellis/panes";
import { decodeProps, FloorApi } from "./contract.ts";
import { floorText } from "./floor-state.ts";
import { Floors } from "./serve.ts";

const Handlers = FloorApi.toLayer(
  Effect.map(Floors, ({ watch }) => ({
    floor: ({ project }) => watch(Option.fromUndefinedOr(project)),
  })),
);

export default definePlugin({
  id: "foreman-floor",
  inject: { panes: Panes },
  activate: ({ panes }) =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        Layer.mergeAll(Handlers, RpcSerialization.layerJson).pipe(Layer.provideMerge(Floors.layer)),
      );
      const http = yield* RpcServer.toHttpEffectWebsocket(FloorApi).pipe(
        Effect.provideContext(services),
      );
      const { watch } = yield* Floors.pipe(Effect.provideContext(services));
      yield* panes.add({
        name: "foreman-floor",
        title: "Floor",
        page: new URL("./page.ts", import.meta.url),
        http,
        commands: (props) =>
          decodeProps(props).pipe(
            Effect.mapError(({ message }) => new PaneRefused({ kind: "refused", message })),
            Effect.map(({ project }) => ({
              read: watch(Option.fromUndefinedOr(project)).pipe(
                Stream.map((state) => floorText(state, clock)),
              ),
            })),
          ),
      });
    }),
});

const clock = (iso: string) =>
  DateTime.make(iso).pipe(
    Option.match({
      onNone: () => iso,
      onSome: DateTime.formatLocal({ hour: "2-digit", minute: "2-digit" }),
    }),
  );
