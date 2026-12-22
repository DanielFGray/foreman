import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Schema, Scope } from "effect";
import * as Renderer from "effect/ui/Renderer";
import * as UiSchema from "effect/ui/UiSchema";
import type { Op } from "./contract.ts";
import { makeWireHost } from "./wire-host.ts";
import { component } from "./vocabulary.ts";
import { quiet } from "foreman/test-wait";

const Msg = UiSchema.TaggedEnum({ Clicked: {} });

const Counter = component({
  name: "Counter",
  props: Schema.Struct({}),
  model: Schema.Struct({ n: Schema.Finite }),
  message: Msg,
  events: Schema.Never,
}).make({
  init: () => ({ n: 0 }),
  update: ($) => ({ n: $.model.n + 1 }),
  view: (h, model) =>
    h.stack(h.text(`count ${model.n}`), h.button().on("click", Msg.Clicked()).children("+")).gap(4),
});

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();

describe("WireHost", () => {
  it.live("a mount, an event and an unmount are ops as data", () =>
    Effect.gen(function* () {
      const patches: Array<ReadonlyArray<Op>> = [];
      const wire = makeWireHost((ops) => patches.push(ops));
      const scope = Scope.makeUnsafe();
      yield* Renderer.mount(Counter, {}, wire.root).pipe(
        Effect.provide(wire.layer),
        Effect.provideService(Scope.Scope, scope),
      );
      yield* settle;
      expect(patches).toEqual([
        [
          { _tag: "Create", id: 1, tag: "stack" },
          { _tag: "Create", id: 2, tag: "text" },
          { _tag: "Text", id: 3, text: "count 0" },
          { _tag: "Insert", parent: 2, id: 3, before: null },
          { _tag: "Insert", parent: 1, id: 2, before: null },
          { _tag: "Create", id: 4, tag: "button" },
          { _tag: "Text", id: 5, text: "+" },
          { _tag: "Insert", parent: 4, id: 5, before: null },
          { _tag: "Listen", id: 4, events: ["click"] },
          { _tag: "Insert", parent: 1, id: 4, before: null },
          { _tag: "Prop", id: 1, name: "gap", value: 4 },
          { _tag: "Insert", parent: 0, id: 1, before: null },
        ],
      ]);

      patches.length = 0;
      expect(wire.event(4, "click", {})).toBe(true);
      yield* settle;
      // The renderer's diff is one SetText, and the unchanged Listen is not sent again.
      expect(patches).toEqual([[{ _tag: "SetText", id: 3, text: "count 1" }]]);

      expect(wire.event(4, "hover", {})).toBe(false);
      expect(wire.event(99, "click", {})).toBe(false);

      patches.length = 0;
      yield* Scope.close(scope, Exit.void);
      wire.flush();
      expect(patches).toEqual([[{ _tag: "Remove", id: 1 }]]);
      // The node is gone with its subtree: a late click is dropped.
      expect(wire.event(4, "click", {})).toBe(false);
    }),
  );

  test("a prop that is not JSON is a defect", () => {
    const wire = makeWireHost(() => {});
    const node = wire.host.createElement("stack", {});
    expect(() => wire.host.setProp(node, "gap", () => 1)).toThrow();
    expect(() => wire.host.setProp(node, "gap", Number.NaN)).toThrow();
    expect(() => wire.host.setProp(node, "gap", { a: undefined })).toThrow();
  });
});
