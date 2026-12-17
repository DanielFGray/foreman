import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Schema, Scope } from "effect";
import * as Renderer from "effect/ui/Renderer";
import type { Op } from "./contract.ts";
import { Shape, component } from "./vocabulary.ts";
import { makeWireHost } from "./wire-host.ts";

const View = component({
  name: "Drawing",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
  events: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.stack(
      h
        .shapes()
        .size(100, 50)
        .shapes([
          {
            _tag: "Polyline",
            points: [
              [0, 50],
              [50, 10],
              [100, 25],
            ],
            stroke: "green",
            width: 2,
          },
          { _tag: "Text", x: 100, y: 0, text: "max 4", fill: "muted", align: "right" },
        ]),
      h.badge().address("t1").text("1.2 GB").role("red").tip("t1  1.2 GB"),
    ),
});

describe("lines, text and card figures", () => {
  it.live("a polyline and a text cross the wire as shapes, and a badge as props", () =>
    Effect.gen(function* () {
      const ops: Array<Op> = [];
      const wire = makeWireHost((sent) => ops.push(...sent));
      const scope = Scope.makeUnsafe();
      yield* Renderer.mount(View, {}, wire.root).pipe(
        Effect.provide(wire.layer),
        Effect.provideService(Scope.Scope, scope),
      );
      const idOf = (tag: string) => {
        const made = ops.find((op) => op._tag === "Create" && op.tag === tag);
        return made?._tag === "Create" ? made.id : -1;
      };
      expect(ops).toContainEqual({
        _tag: "Prop",
        id: idOf("shapes"),
        name: "shapes",
        value: [
          {
            _tag: "Polyline",
            points: [
              [0, 50],
              [50, 10],
              [100, 25],
            ],
            stroke: "green",
            width: 2,
          },
          { _tag: "Text", x: 100, y: 0, text: "max 4", fill: "muted", align: "right" },
        ],
      });
      const badge = idOf("badge");
      for (const [name, value] of [
        ["address", "t1"],
        ["text", "1.2 GB"],
        ["role", "red"],
        ["tip", "t1  1.2 GB"],
      ] as const)
        expect(ops).toContainEqual({ _tag: "Prop", id: badge, name, value });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  test("a shape needs finite numbers and a known alignment", () => {
    const ok = Schema.is(Shape);
    expect(ok({ _tag: "Polyline", points: [[0, 1]], stroke: "text" })).toBe(true);
    expect(ok({ _tag: "Polyline", points: [[0, Number.NaN]], stroke: "text" })).toBe(false);
    expect(ok({ _tag: "Text", x: 0, y: 0, text: "a", fill: "text", align: "middle" })).toBe(false);
  });
});
