import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Schema, Scope } from "effect";
import * as Renderer from "effect/ui/Renderer";
import * as UiSchema from "effect/ui/UiSchema";
import type { Op } from "./contract.ts";
import { Chord, component } from "./vocabulary.ts";
import { makeWireHost } from "./wire-host.ts";
import { quiet } from "foreman/test-wait";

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

const mount = () =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const wire = makeWireHost((sent) => ops.push(...sent));
    const scope = Scope.makeUnsafe();
    yield* Renderer.mount(View, {}, wire.root).pipe(
      Effect.provide(wire.layer),
      Effect.provideService(Scope.Scope, scope),
    );
    yield* quiet();
    const idOf = (tag: string) => {
      const made = ops.find((op) => op._tag === "Create" && op.tag === tag);
      return made?._tag === "Create" ? made.id : -1;
    };
    return {
      ops,
      wire,
      key: idOf("key"),
      shapes: idOf("shapes"),
      close: () => Scope.close(scope, Exit.void),
    };
  });

describe("the key element", () => {
  it.live("a chord crosses the wire as a prop, and a press reaches its handler", () =>
    Effect.gen(function* () {
      const view = yield* mount();
      expect(view.ops).toContainEqual({
        _tag: "Prop",
        id: view.key,
        name: "chord",
        value: "ctrl+k",
      });
      expect(view.ops).toContainEqual({ _tag: "Listen", id: view.key, events: ["press"] });
      expect(view.wire.event(view.key, "press", {})).toBe(true);
      yield* quiet();
      expect(view.ops).toContainEqual(
        expect.objectContaining({ _tag: "SetText", text: "at none bound 1" }),
      );
      yield* view.close();
    }),
  );

  test("a chord is lower-case modifiers in order, then one key", () => {
    const ok = ["k", "ctrl+k", "ctrl+shift+p", "alt+f12", "escape", "meta+slash", "down", "7"];
    const bad = ["Ctrl+K", "shift+ctrl+k", "ctrl+", "ctrl+kk", "f13", "ctrl+ctrl+k", "", "return"];
    expect(ok.filter((chord) => !Schema.is(Chord)(chord))).toEqual([]);
    expect(bad.filter((chord) => Schema.is(Chord)(chord))).toEqual([]);
  });
});

describe("the shapes element", () => {
  it.live("its size and shapes cross the wire as props, optional colours left out", () =>
    Effect.gen(function* () {
      const view = yield* mount();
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
      yield* view.close();
    }),
  );

  it.live(
    "a press carries its place in the drawing's units; one that is not numbers is dropped",
    () =>
      Effect.gen(function* () {
        const view = yield* mount();
        expect(view.wire.event(view.shapes, "press", { x: 40, y: 12.5 })).toBe(true);
        expect(view.wire.event(view.shapes, "press", { x: "40", y: 1 })).toBe(false);
        expect(view.wire.event(view.shapes, "click", {})).toBe(false);
        yield* quiet();
        expect(view.ops).toContainEqual(
          expect.objectContaining({ _tag: "SetText", text: "at 40 bound 0" }),
        );
        yield* view.close();
      }),
  );
});
