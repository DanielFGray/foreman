/**
 * minimap: the floor's projects and cards, and where the camera looks, in a
 * small drawing fixed at the bottom of the screen (slot `hud.bottom`). A press
 * on it flies the camera to that point of the floor, at the zoom it has.
 *
 * It reads the client's own floor and camera (`CanvasSink.floor` and
 * `CanvasSink.camera`), so it needs no other plugin and no `foreman serve`.
 */
import { Option, Schema, Stream } from "effect";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { Camera, Floor } from "../../src/contract.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { PanToPoint, viewFor, type CameraView, type FloorView } from "../../src/views.ts";
import { component } from "../../src/vocabulary.ts";
import { HEIGHT, WIDTH, shapesOf, worldAt } from "./map.ts";

const Message = UiSchema.TaggedEnum({
  Floor: { floor: Floor.payloadSchema },
  Camera: { camera: Camera.payloadSchema },
  Pressed: { x: Schema.Finite, y: Schema.Finite },
});

/** The view of the map, fed by the client's `floor` and `camera`. */
export const Minimap = (sources: {
  readonly floor: Stream.Stream<FloorView>;
  readonly camera: Stream.Stream<Option.Option<CameraView>>;
}) =>
  component({
    name: "Minimap",
    props: Schema.Struct({}),
    model: Schema.Struct({
      floor: Floor.payloadSchema,
      camera: Schema.NullOr(Camera.payloadSchema),
    }),
    message: Message,
    events: Schema.Never,
  }).make({
    init: () => ({ floor: { projects: [], cards: [] }, camera: null }),
    update: ($, message) =>
      Message.match(message, {
        Floor: ({ floor }) => $.evolve({ floor }),
        Camera: ({ camera }) => $.evolve({ camera }),
        Pressed: ({ x, y }) =>
          Option.match(worldAt($.model.floor, Option.fromNullishOr($.model.camera), x, y), {
            onNone: () => $.model,
            onSome: (point) => $.run(PanToPoint.make(point)),
          }),
      }),
    subscriptions: () => [
      Subscription.make(
        "floor",
        sources.floor.pipe(
          Stream.map((floor) => Message.Floor({ floor })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
      Subscription.make(
        "camera",
        sources.camera.pipe(
          Stream.flatMap(
            Option.match({ onNone: () => Stream.empty, onSome: (camera) => Stream.make(camera) }),
          ),
          Stream.map((camera) => Message.Camera({ camera })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    ],
    view: (h, model) =>
      h
        .shapes()
        .size(WIDTH, HEIGHT)
        .shapes(shapesOf(model.floor, Option.fromNullishOr(model.camera)))
        .on("press", (event) => Message.Pressed({ x: event.x, y: event.y })),
  });

export default definePlugin({
  id: "minimap",
  activate: (context) =>
    context.view(
      viewFor("minimap", "hud.bottom", "Minimap", (canvas) =>
        Minimap({ floor: canvas.floor, camera: canvas.camera }),
      ),
    ),
});
