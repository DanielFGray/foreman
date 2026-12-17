import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Schema, Scope } from "effect";
import { Frame, type Op } from "./contract.ts";
import { Story } from "./vocabulary-story.ts";
import { NO_CANVAS, viewOf } from "./views.ts";
import { makeWireHost } from "./wire-host.ts";
import { quiet } from "foreman/test-wait";

/** The canvas's fixture: this view's frames, as the plugin host sends them. */
const fixture = new URL(
  "../../foreman-canvas/tests/fixtures/plugin-vocabulary.json",
  import.meta.url,
);

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();
const view = "spike/vocabulary#1";

/** Mount the Story, drive each event once, and unmount: every frame, in order. */
const session = () =>
  Effect.gen(function* () {
    const frames: Array<Frame> = [
      {
        _tag: "Opened",
        view,
        slot: "hud.right",
        key: "spike/story",
        title: "Story",
        closable: false,
      },
    ];
    const wire = makeWireHost((ops) => frames.push({ _tag: "Patch", view, ops }));
    const scope = Scope.makeUnsafe();
    yield* viewOf("story", "hud.right", "Story", Story)
      .mount(wire, {
        command: (command) => Effect.sync(() => void frames.push({ _tag: "Command", command })),
        ...NO_CANVAS,
      })
      .pipe(Effect.provideService(Scope.Scope, scope));
    yield* settle;

    const first = frames[1];
    const ops = first?._tag === "Patch" ? first.ops : [];
    const nodeOf = (tag: string) => {
      const created = ops.find((op) => op._tag === "Create" && op.tag === tag);
      return created?._tag === "Create" ? created.id : -1;
    };
    const input = nodeOf("input");
    const list = nodeOf("list");
    const button = nodeOf("button");
    const textarea = nodeOf("textarea");
    const select = nodeOf("select");
    const line = nodeOf("line");

    const taken = [
      wire.event(input, "change", { value: "term-2" }),
      wire.event(input, "submit", { value: "term-2" }),
      wire.event(list, "select", { index: 1 }),
      wire.event(button, "click", {}),
      wire.event(textarea, "change", { value: "two\nlines" }),
      wire.event(select, "select", { index: 1 }),
      wire.event(line, "click", {}),
    ];
    yield* settle;
    yield* Scope.close(scope, Exit.void);
    wire.flush();
    frames.push({ _tag: "Closed", view });
    return { frames, taken, wire, input, list, button };
  });

describe("the vocabulary's Story", () => {
  it.live("each tag crosses the wire and each Command reaches the client", () =>
    Effect.gen(function* () {
      const { frames, taken } = yield* session();
      expect(taken).toEqual([true, true, true, true, true, true, true]);

      const created = frames.flatMap((frame) =>
        frame._tag === "Patch"
          ? frame.ops.flatMap((op: Op) => (op._tag === "Create" ? [op.tag] : []))
          : [],
      );
      expect(created).toEqual([
        "panel",
        "text",
        "input",
        "list",
        "terminal",
        "button",
        "textarea",
        "select",
        "chip",
        "meter",
        "meter",
        "dot",
        "line",
      ]);

      expect(frames.flatMap((frame) => (frame._tag === "Command" ? [frame.command] : []))).toEqual([
        { _tag: "FocusTerminal", address: "term-2" },
        { _tag: "Attach", address: "term-2" },
        { _tag: "PanTo", project: "demo" },
        { _tag: "Select", selection: { _tag: "Task", id: "ts-1", project: "demo" } },
      ]);

      const props = frames.flatMap((frame) =>
        frame._tag === "Patch" ? frame.ops.filter((op: Op) => op._tag === "Prop") : [],
      );
      expect(props).toContainEqual(
        expect.objectContaining({ name: "placeholder", value: "an address" }),
      );
      expect(props).toContainEqual(
        expect.objectContaining({ name: "items", value: ["term-1", "term-2"] }),
      );
      expect(props).toContainEqual(expect.objectContaining({ name: "address", value: "term-1" }));
      expect(props).toContainEqual(expect.objectContaining({ name: "value", value: "two\nlines" }));
      expect(props).toContainEqual(
        expect.objectContaining({ name: "options", value: ["term-1", "term-2"] }),
      );
      expect(props).toContainEqual(expect.objectContaining({ name: "title", value: "story" }));
      // The line's click moved the Model, and its text says so.
      expect(props).toContainEqual(
        expect.objectContaining({ name: "text", value: "asks whether to go on (1)" }),
      );
      // The echo of the typed text is the input's value, moved by one Prop.
      expect(props).toContainEqual(expect.objectContaining({ name: "value", value: "term-2" }));
    }),
  );

  it.live(
    "every frame is one the contract's Schema accepts, and matches the canvas's fixture",
    () =>
      Effect.gen(function* () {
        const { frames } = yield* session();
        const encode = Schema.encodeSync(Schema.toCodecJson(Frame));
        const json = frames.map((frame) => encode(frame));
        if (process.env.UPDATE_FIXTURES === "1") {
          yield* Effect.promise(() => Bun.write(fixture, JSON.stringify(json, null, 1) + "\n"));
        }
        expect(json).toEqual(yield* Effect.promise(() => Bun.file(fixture).json()));
      }),
  );

  it.live("an event whose payload the vocabulary's Schema refuses is dropped", () =>
    Effect.gen(function* () {
      const { wire, input, list, button } = yield* session();
      // The nodes are gone with the view; mount again to have live ones.
      const again = makeWireHost(() => {});
      const scope = Scope.makeUnsafe();
      yield* viewOf("story", "hud.right", "Story", Story)
        .mount(again, { command: () => Effect.void, ...NO_CANVAS })
        .pipe(Effect.provideService(Scope.Scope, scope));
      yield* settle;
      expect(wire.event(input, "change", { value: "late" })).toBe(false);
      expect(again.event(input, "change", { value: 3 })).toBe(false);
      expect(again.event(input, "change", {})).toBe(false);
      expect(again.event(list, "select", { index: 1.5 })).toBe(false);
      expect(again.event(list, "select", { index: "1" })).toBe(false);
      // An event the tag does not declare is not part of the vocabulary.
      expect(again.event(button, "submit", {})).toBe(false);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  test("a prop its tag does not declare, or its Schema refuses, is a defect", () => {
    const wire = makeWireHost(() => {});
    const input = wire.host.createElement("input", {});
    expect(() => wire.host.setProp(input, "value", 3)).toThrow();
    expect(() => wire.host.setProp(input, "colour", "red")).toThrow();
    const list = wire.host.createElement("list", {});
    expect(() => wire.host.setProp(list, "items", ["a", 1])).toThrow();
    expect(() => wire.host.setProp(list, "selected", 1.5)).toThrow();
    expect(() => wire.host.setProp(list, "selected", null)).not.toThrow();
    const select = wire.host.createElement("select", {});
    expect(() => wire.host.setProp(select, "options", ["a", 1])).toThrow();
    expect(() => wire.host.setProp(select, "selected", 0)).not.toThrow();
    const area = wire.host.createElement("textarea", {});
    expect(() => wire.host.setProp(area, "value", 3)).toThrow();
  });
});
