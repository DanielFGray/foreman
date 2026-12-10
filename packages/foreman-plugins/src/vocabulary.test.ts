import { describe, expect, test } from "bun:test";
import { Effect, Exit, Schema, Scope } from "effect";
import * as Renderer from "effect/ui/Renderer";
import * as UiSchema from "effect/ui/UiSchema";
import type { Op } from "./contract.ts";
import { Chord, component } from "./vocabulary.ts";
import { makeWireHost } from "./wire-host.ts";

const Msg = UiSchema.TaggedEnum({ Pressed: { x: Schema.Finite, y: Schema.Finite }, Bound: {} });

/** A view of one `key` and one `shapes`, which count what reaches them. */
const View = component({
  name: "KeysAndShapes",
  props: Schema.Struct({}),
  model: Schema.Struct({ at: Schema.NullOr(Schema.Finite), bound: Schema.Finite }),
  message: Msg,
  events: Schema.Never,
}).make({
  init: () => ({ at: null, bound: 0 }),
  update: ($, message) =>
    Msg.match(message, {
      Pressed: ({ x }) => $.evolve({ at: x }),
      Bound: () => $.evolve({ bound: $.model.bound + 1 }),
    }),
  view: (h, model) =>
    h.stack(
      h.key().chord("ctrl+k").on("press", Msg.Bound()),
      h
        .shapes()
        .size(100, 50)
        .shapes([
          { _tag: "Rect", x: 0, y: 0, w: 100, h: 50, fill: "plate" },
          { _tag: "Rect", x: 10, y: 10, w: 5, h: 5, stroke: "text" },
        ])
        .on("press", (event) => Msg.Pressed({ x: event.x, y: event.y })),
      h.text(`at ${model.at ?? "none"} bound ${model.bound}`),
    ),
});

const mount = async () => {
  const ops: Array<Op> = [];
  const wire = makeWireHost((sent) => ops.push(...sent));
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    Renderer.mount(View, {}, wire.root).pipe(
      Effect.provide(wire.layer),
      Effect.provideService(Scope.Scope, scope),
    ),
  );
  await Effect.runPromise(Effect.sleep("20 millis"));
  const idOf = (tag: string) => {
    const made = ops.find((op) => op._tag === "Create" && op.tag === tag);
    return made?._tag === "Create" ? made.id : -1;
  };
  return {
    ops,
    wire,
    key: idOf("key"),
    shapes: idOf("shapes"),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

describe("the key element", () => {
  test("a chord crosses the wire as a prop, and a press reaches its handler", async () => {
    const view = await mount();
    expect(view.ops).toContainEqual({ _tag: "Prop", id: view.key, name: "chord", value: "ctrl+k" });
    expect(view.ops).toContainEqual({ _tag: "Listen", id: view.key, events: ["press"] });
    expect(view.wire.event(view.key, "press", {})).toBe(true);
    await Effect.runPromise(Effect.sleep("20 millis"));
    expect(view.ops).toContainEqual(
      expect.objectContaining({ _tag: "SetText", text: "at none bound 1" }),
    );
    await view.close();
  });

  test("a chord is lower-case modifiers in order, then one key", () => {
    const ok = ["k", "ctrl+k", "ctrl+shift+p", "alt+f12", "escape", "meta+slash", "down", "7"];
    const bad = ["Ctrl+K", "shift+ctrl+k", "ctrl+", "ctrl+kk", "f13", "ctrl+ctrl+k", "", "return"];
    expect(ok.filter((chord) => !Schema.is(Chord)(chord))).toEqual([]);
    expect(bad.filter((chord) => Schema.is(Chord)(chord))).toEqual([]);
  });
});

describe("the shapes element", () => {
  test("its size and shapes cross the wire as props, optional colours left out", async () => {
    const view = await mount();
    const props = view.ops.filter((op) => op._tag === "Prop" && op.id === view.shapes);
    expect(props).toEqual([
      { _tag: "Prop", id: view.shapes, name: "width", value: 100 },
      { _tag: "Prop", id: view.shapes, name: "height", value: 50 },
      {
        _tag: "Prop",
        id: view.shapes,
        name: "shapes",
        value: [
          { _tag: "Rect", x: 0, y: 0, w: 100, h: 50, fill: "plate" },
          { _tag: "Rect", x: 10, y: 10, w: 5, h: 5, stroke: "text" },
        ],
      },
    ]);
    await view.close();
  });

  test("a press carries its place in the drawing's units; one that is not numbers is dropped", async () => {
    const view = await mount();
    expect(view.wire.event(view.shapes, "press", { x: 40, y: 12.5 })).toBe(true);
    expect(view.wire.event(view.shapes, "press", { x: "40", y: 1 })).toBe(false);
    expect(view.wire.event(view.shapes, "click", {})).toBe(false);
    await Effect.runPromise(Effect.sleep("20 millis"));
    expect(view.ops).toContainEqual(
      expect.objectContaining({ _tag: "SetText", text: "at 40 bound 0" }),
    );
    await view.close();
  });
});
