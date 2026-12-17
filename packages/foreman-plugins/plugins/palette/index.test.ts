import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option, Scope, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import type { FloorView } from "../../src/views.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { Palette } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();

const rect = { x: 0, y: 0, w: 10, h: 10 };
const floor: FloorView = {
  projects: [{ name: "alpha", rect }],
  cards: [{ address: "t1", project: "alpha", title: "alpha / 1", rect }],
};
const factory = {
  boxes: [
    {
      project: "alpha",
      tokens: [
        { key: "ts-1", label: "fix the belt", project: "alpha", state: "running", terminal: "t9" },
        { key: "ts-2", label: "write docs", project: "alpha", state: "idle", terminal: null },
        { key: "ts-3", label: "done long ago", project: "alpha", state: "landed", terminal: null },
      ],
    },
  ],
} as unknown as FactoryView;

const mounted = () =>
  Effect.gen(function* () {
    const commands: Array<CanvasCommand> = [];
    const ran: Array<string> = [];
    const ops: Array<Op> = [];
    const wire = makeWireHost((sent) => ops.push(...sent));
    const scope = Scope.makeUnsafe();
    yield* viewOf(
      "palette",
      "hud.overlay",
      "Command palette",
      Palette({
        commands: Stream.make([
          { plugin: "demo", id: "hi", title: "say hi", run: Effect.succeedNone },
        ]),
        actions: Stream.make([
          {
            name: "fit",
            description: "see everything",
            keys: ["f", "home"],
            applies: "always",
            typing: false,
          },
        ]),
        selection: Stream.make(Option.some<Selectable>({ _tag: "Card", address: "t1" })),
        floor: Stream.make(floor),
        factory: Stream.make(factory),
        run: (key) =>
          Effect.sync(() => {
            ran.push(key);
            return Option.some<CanvasCommand>({ _tag: "Attach", address: "t5" });
          }),
      }),
    )
      .mount(wire, {
        command: (command) => Effect.sync(() => void commands.push(command)),
        ...NO_CANVAS,
      })
      .pipe(Effect.provideService(Scope.Scope, scope));
    yield* settle;
    /** The id of the newest element of `tag`: the palette makes its elements again each time it opens. */
    const idOf = (tag: string) => {
      const made = ops.findLast((op) => op._tag === "Create" && op.tag === tag);
      return made?._tag === "Create" ? made.id : -1;
    };
    const rows = () => {
      const items = ops.findLast(
        (op) => op._tag === "Prop" && op.id === idOf("list") && op.name === "items",
      );
      return items?._tag === "Prop" ? items.value : null;
    };
    const press = (chord: string) =>
      Effect.gen(function* () {
        const keys = ops.flatMap((op) =>
          op._tag === "Prop" && op.name === "chord" && op.value === chord ? [op.id] : [],
        );
        const live = keys.findLast((id) => wire.event(id, "press", {}));
        yield* settle;
        return live !== undefined;
      });
    const type = (value: string) =>
      Effect.gen(function* () {
        wire.event(idOf("input"), "change", { value });
        yield* settle;
      });
    return {
      commands,
      ran,
      ops,
      wire,
      idOf,
      rows,
      press,
      type,
      close: () => Scope.close(scope, Exit.void),
    };
  });

describe("palette", () => {
  it.live("it shows nothing but a key binding until Ctrl+K opens it, and Escape closes it", () =>
    Effect.gen(function* () {
      const palette = yield* mounted();
      expect(palette.idOf("input")).toBe(-1);
      expect(yield* palette.press("ctrl+k")).toBe(true);
      expect(palette.idOf("input")).toBeGreaterThan(0);
      expect(palette.ops).toContainEqual({
        _tag: "Prop",
        id: palette.idOf("input"),
        name: "autofocus",
        value: true,
      });
      expect(yield* palette.press("escape")).toBe(true);
      // Closed again: the escape binding is gone with the panel.
      expect(yield* palette.press("escape")).toBe(false);
      yield* palette.close();
    }),
  );

  it.live(
    "typed words narrow the rows to commands, projects, terminals and tasks that hold them",
    () =>
      Effect.gen(function* () {
        const palette = yield* mounted();
        yield* palette.press("ctrl+k");
        expect(palette.rows()).toEqual([
          "say hi",
          "see everything (f / home)",
          "project alpha",
          "terminal alpha / 1 (alpha) t1",
          "task ts-1 fix the belt (alpha)",
          "task ts-2 write docs (alpha)",
        ]);
        yield* palette.type("TASK belt");
        expect(palette.rows()).toEqual(["task ts-1 fix the belt (alpha)"]);
        yield* palette.type("nothing like this");
        expect(palette.rows()).toEqual([]);
        yield* palette.close();
      }),
  );

  it.live(
    "Enter runs the first row: a task with an agent flies to its terminal and takes the keyboard",
    () =>
      Effect.gen(function* () {
        const palette = yield* mounted();
        yield* palette.press("ctrl+k");
        yield* palette.type("fix");
        palette.wire.event(palette.idOf("input"), "submit", { value: "fix" });
        yield* settle;
        expect(palette.commands).toEqual([{ _tag: "FocusTerminal", address: "t9" }]);
        // Running a row closes the palette.
        expect(yield* palette.press("escape")).toBe(false);
        yield* palette.close();
      }),
  );

  it.live("a click on a row runs that row: a task with no agent flies to its project", () =>
    Effect.gen(function* () {
      const palette = yield* mounted();
      yield* palette.press("ctrl+k");
      palette.wire.event(palette.idOf("list"), "select", { index: 5 });
      yield* settle;
      expect(palette.commands).toEqual([{ _tag: "PanTo", project: "alpha" }]);
      yield* palette.close();
    }),
  );

  it.live("a command runs by its key, and the Command it answers goes to the canvas", () =>
    Effect.gen(function* () {
      const palette = yield* mounted();
      yield* palette.press("ctrl+k");
      yield* palette.type("say");
      palette.wire.event(palette.idOf("input"), "submit", { value: "say" });
      yield* settle;
      expect(palette.ran).toEqual(["demo/hi"]);
      expect(palette.commands).toEqual([{ _tag: "Attach", address: "t5" }]);
      yield* palette.close();
    }),
  );

  it.live(
    "a keymap action is a row, labelled with its keys, and choosing it asks the canvas to run it on the selection",
    () =>
      Effect.gen(function* () {
        const palette = yield* mounted();
        yield* palette.press("ctrl+k");
        yield* palette.type("everything");
        expect(palette.rows()).toEqual(["see everything (f / home)"]);
        palette.wire.event(palette.idOf("input"), "submit", { value: "everything" });
        yield* settle;
        expect(palette.commands).toEqual([
          { _tag: "RunAction", name: "fit", selection: { _tag: "Card", address: "t1" } },
        ]);
        yield* palette.close();
      }),
  );
});
