import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option, Scope, Stream, SubscriptionRef } from "effect";
import type { CanvasAction, CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import { viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { CommandCard, KeysOverlay } from "./index.ts";
import { said, type Offer } from "./offers.ts";
import { until } from "foreman/test-wait";

const action = (
  name: string,
  description: string,
  keys: ReadonlyArray<string>,
  applies: CanvasAction["applies"] = "always",
  typing = false,
): CanvasAction => ({ name, description, keys, applies, typing });

const table: ReadonlyArray<CanvasAction> = [
  action("prefix", "prefix (twice types it)", ["ctrl+a"], "always", true),
  action("fit", "see everything", ["f", "home"]),
  action("pin", "pin the hovered card", ["p"], "card"),
  action("stop_typing", "stop typing", ["shift+escape"], "typing", true),
  action("tidy", "tidy", []),
  action("font_larger", "font size up", ["ctrl+="], "always", true),
];

/**
 * The card on a wire host, fed `selection` first; `select` changes it.
 * Records the Commands the card issues.
 */
const mounted = (selection: Option.Option<Selectable>, offers: ReadonlyArray<Offer> = []) =>
  Effect.gen(function* () {
    const commands: Array<CanvasCommand> = [];
    const scope = Scope.makeUnsafe();
    const selected = yield* SubscriptionRef.make(selection);
    const keys = yield* SubscriptionRef.make(false);
    const select = (next: Selectable) => SubscriptionRef.set(selected, Option.some(next));
    const canvas = {
      command: (command: CanvasCommand) => Effect.sync(() => void commands.push(command)),
      focus: Stream.make(Option.none<string>()),
      selection: SubscriptionRef.changes(selected),
      floor: Stream.empty,
      camera: Stream.empty,
      room: Stream.empty,
      actions: Stream.make(table),
    };
    const card = yield* probe(
      viewFor("command-card", "hud.bottom", "Commands", (c) =>
        CommandCard({
          actions: c.actions,
          selection: c.selection,
          offers: Stream.make(offers),
          keys,
        }),
      ),
      canvas,
      scope,
    );
    const overlay = yield* probe(
      viewFor("keys", "hud.overlay", "Keys", (c) => KeysOverlay({ actions: c.actions, keys })),
      canvas,
      scope,
    );
    const close = () => Scope.close(scope, Exit.void);
    return { ...card, overlay, until, commands, select, close };
  });

/** A view mounted on a wire host of its own, and what its ops show. */
const probe = (
  view: ReturnType<typeof viewFor>,
  canvas: Parameters<ReturnType<typeof viewFor>["mount"]>[1],
  scope: Scope.Closeable,
) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const wire = makeWireHost((patch) => ops.push(...patch));
    yield* view.mount(wire, canvas).pipe(Effect.provideService(Scope.Scope, scope));
    /** The texts still in the tree: a removed node takes its subtree with it. */
    const shown = () => {
      const text = new Map<number, string>();
      const parent = new Map<number, number>();
      for (const op of ops) {
        if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
        if (op._tag === "Insert") parent.set(op.id, op.parent);
        if (op._tag === "Remove") parent.delete(op.id);
      }
      const attached = (id: number): boolean => {
        const up = parent.get(id);
        return up === 0 || (up !== undefined && attached(up));
      };
      return [...text].flatMap(([id, value]) => (attached(id) ? [value] : []));
    };
    const buttonId = (label: string) => {
      const tags = new Map<number, string>();
      const text = new Map<number, string>();
      const parent = new Map<number, number>();
      for (const op of ops) {
        if (op._tag === "Create") tags.set(op.id, op.tag);
        if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
        if (op._tag === "Insert") parent.set(op.id, op.parent);
        if (op._tag === "Remove") text.delete(op.id);
      }
      for (const [id, shownText] of text) {
        const owner = parent.get(id);
        if (shownText === label && owner !== undefined && tags.get(owner) === "button")
          return owner;
      }
      return undefined;
    };
    const inputId = () => {
      const made = ops.find((op) => op._tag === "Create" && op.tag === "input");
      return made?._tag === "Create" ? made.id : -1;
    };
    /** The key element bound to `chord`. */
    const keyId = (chord: string) => {
      const made = ops.findLast(
        (op) => op._tag === "Prop" && op.name === "chord" && op.value === chord,
      );
      return made?._tag === "Prop" ? made.id : -1;
    };
    /** The last value the node `id` was given for prop `name`. */
    const propOf = (id: number, name: string) => {
      const set = ops.findLast((op) => op._tag === "Prop" && op.id === id && op.name === name);
      return set?._tag === "Prop" ? set.value : undefined;
    };
    return { wire, shown, buttonId, inputId, keyId, propOf };
  });

describe("the command card", () => {
  it.live("with no selection it shows no action: one that always applies is under ?", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.none());
      yield* card.until(() => card.buttonId("keys") !== undefined);
      expect(card.buttonId("see everything")).toBeUndefined();
      expect(card.buttonId("font size up")).toBeUndefined();
      expect(card.buttonId("pin the hovered card")).toBeUndefined();
      expect(card.buttonId("stop typing")).toBeUndefined();
      expect(card.buttonId("prefix (twice types it)")).toBeUndefined();
      yield* card.close();
    }),
  );

  it.live("a selected task adds no card action", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        Option.some<Selectable>({ _tag: "Task", id: "ts-1", project: "demo" }),
      );
      yield* card.until(() => card.buttonId("deselect") !== undefined);
      expect(card.buttonId("pin the hovered card")).toBeUndefined();
      yield* card.close();
    }),
  );

  it.live("a selected card adds its actions, and a click runs one on that card", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.some<Selectable>({ _tag: "Card", address: "t1" }));
      yield* card.until(() => card.buttonId("pin the hovered card") !== undefined);
      // A command cell: its keys stand before its text, which is the description.
      expect(card.propOf(card.buttonId("pin the hovered card") ?? -1, "keys")).toBe("p");
      expect(card.propOf(card.buttonId("keys") ?? -1, "keys")).toBe("?");
      card.wire.event(card.buttonId("pin the hovered card") ?? -1, "click", {});
      yield* card.until(() => card.commands.length === 1);
      expect(card.commands).toEqual([
        { _tag: "RunAction", name: "pin", selection: { _tag: "Card", address: "t1" } },
      ]);
      yield* card.close();
    }),
  );

  it.live("a click names the card its button was drawn for, though the selection moves on", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.some<Selectable>({ _tag: "Card", address: "t1" }));
      yield* card.until(() => card.buttonId("pin the hovered card") !== undefined);
      card.wire.event(card.buttonId("pin the hovered card") ?? -1, "click", {});
      yield* card.select({ _tag: "Card", address: "t2" });
      yield* card.until(() => card.commands.length === 1);
      expect(card.commands).toEqual([
        { _tag: "RunAction", name: "pin", selection: { _tag: "Card", address: "t1" } },
      ]);
      yield* card.close();
    }),
  );

  it.live("a selection has a deselect button, which clears it", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.some<Selectable>({ _tag: "Card", address: "t1" }));
      yield* card.until(() => card.buttonId("deselect") !== undefined);
      card.wire.event(card.buttonId("deselect") ?? -1, "click", {});
      yield* card.until(() => card.commands.length === 1);
      expect(card.commands).toEqual([{ _tag: "Select", selection: null }]);
      yield* card.close();
    }),
  );

  it.live("no selection, no deselect button", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.none());
      yield* card.until(() => card.buttonId("keys") !== undefined);
      expect(card.buttonId("deselect")).toBeUndefined();
      yield* card.close();
    }),
  );

  it.live("? opens the keys overlay: every binding, the typing ones too; hide keys closes it", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.none());
      yield* card.until(() => card.buttonId("keys") !== undefined);
      expect(card.overlay.shown()).not.toContain("stop typing");
      card.wire.event(card.buttonId("keys") ?? -1, "click", {});
      yield* card.until(() => card.overlay.shown().includes("stop typing"));
      expect(card.overlay.shown()).toEqual(
        expect.arrayContaining([
          "shift+escape",
          "ctrl+a",
          "prefix (twice types it)",
          "unbound",
          "tidy",
        ]),
      );
      card.overlay.wire.event(card.overlay.buttonId("hide keys") ?? -1, "click", {});
      yield* card.until(() => !card.overlay.shown().includes("stop typing"));
      yield* card.close();
    }),
  );

  it.live("the ? key opens the overlay and Escape closes it", () =>
    Effect.gen(function* () {
      const card = yield* mounted(Option.none());
      yield* card.until(() => card.overlay.keyId("shift+slash") !== -1);
      card.overlay.wire.event(card.overlay.keyId("shift+slash"), "press", {});
      yield* card.until(() => card.overlay.shown().includes("stop typing"));
      card.overlay.wire.event(card.overlay.keyId("escape"), "press", {});
      yield* card.until(() => !card.overlay.shown().includes("stop typing"));
      yield* card.close();
    }),
  );

  it.live("an offer that answers a canvas command has the card issue it", () =>
    Effect.gen(function* () {
      const project: Selectable = { _tag: "Project", name: "demo" };
      const card = yield* mounted(Option.some(project), [
        {
          key: "open",
          label: "open shell",
          target: project,
          confirm: false,
          needsNotes: false,
          disabled: false,
          run: () => Effect.succeed({ note: "opened", then: { _tag: "Attach", address: "t9" } }),
        },
      ]);
      yield* card.until(() => card.buttonId("open shell") !== undefined);
      card.wire.event(card.buttonId("open shell") ?? -1, "click", {});
      yield* card.until(() => card.commands.length === 1);
      expect(card.commands).toEqual([{ _tag: "Attach", address: "t9" }]);
      yield* card.until(() => card.shown().includes("opened"));
      yield* card.close();
    }),
  );

  describe("offers from other plugins", () => {
    const ran: Array<[string, string]> = [];
    const offer = (key: string, label: string, over: Partial<Offer> = {}): Offer => ({
      key,
      label,
      target: { _tag: "Task", id: "ts-1", project: "demo" },
      confirm: false,
      needsNotes: false,
      disabled: false,
      run: (notes) =>
        Effect.sync(() => void ran.push([key, notes])).pipe(Effect.as(said(`${label} ts-1`))),
      ...over,
    });
    const offers = [
      offer("kill", "kill", { confirm: true }),
      offer("reject", "reject", { needsNotes: true }),
      offer("other", "end", { target: { _tag: "Task", id: "ts-2", project: "demo" } }),
    ];

    it.live("an offer has a button only while its target is selected", () =>
      Effect.gen(function* () {
        ran.length = 0;
        const card = yield* mounted(
          Option.some<Selectable>({ _tag: "Task", id: "ts-1", project: "demo" }),
          offers,
        );
        yield* card.until(() => card.buttonId("kill") !== undefined);
        expect(card.buttonId("reject")).toBeDefined();
        expect(card.buttonId("end")).toBeUndefined();
        yield* card.select({ _tag: "Task", id: "ts-2", project: "demo" });
        yield* card.until(() => card.buttonId("end") !== undefined);
        expect(card.buttonId("kill")).toBeUndefined();
        yield* card.close();
      }),
    );

    it.live(
      "a greyed offer does nothing; one that warns shows its line first, then runs on the second click",
      () =>
        Effect.gen(function* () {
          ran.length = 0;
          const card = yield* mounted(
            Option.some<Selectable>({ _tag: "Task", id: "ts-1", project: "demo" }),
            [
              offer("grey", "grey", { disabled: true }),
              offer("held", "held", { warn: Effect.succeed("the author step is off; go on?") }),
              offer("clear", "clear", { warn: Effect.succeed(null) }),
            ],
          );
          yield* card.until(() => card.buttonId("held") !== undefined);
          card.wire.event(card.buttonId("grey") ?? -1, "click", {});
          card.wire.event(card.buttonId("held") ?? -1, "click", {});
          yield* card.until(() => card.shown().includes("the author step is off; go on?"));
          expect(card.buttonId("held?")).toBeDefined();
          expect(ran).toEqual([]);
          card.wire.event(card.buttonId("held?") ?? -1, "click", {});
          yield* card.until(() => ran.length === 1);
          // Nothing to warn of: the first click runs it.
          card.wire.event(card.buttonId("clear") ?? -1, "click", {});
          yield* card.until(() => ran.length === 2);
          expect(ran.map(([key]) => key)).toEqual(["held", "clear"]);
          yield* card.close();
        }),
    );

    it.live("one that ends work asks twice; one that takes notes refuses without them", () =>
      Effect.gen(function* () {
        ran.length = 0;
        const card = yield* mounted(
          Option.some<Selectable>({ _tag: "Task", id: "ts-1", project: "demo" }),
          offers,
        );
        yield* card.until(() => card.buttonId("kill") !== undefined);
        const kill = card.buttonId("kill") ?? -1;
        card.wire.event(kill, "click", {});
        yield* card.until(() => card.buttonId("kill?") !== undefined);
        expect(ran).toEqual([]);
        card.wire.event(kill, "click", {});
        yield* card.until(() => ran.length === 1);
        yield* card.until(() => card.shown().includes("kill ts-1"));

        const reject = card.buttonId("reject") ?? -1;
        card.wire.event(reject, "click", {});
        yield* card.until(() => card.shown().includes("reject needs notes"));
        expect(ran).toHaveLength(1);
        card.wire.event(card.inputId(), "change", { value: "two defects" });
        card.wire.event(reject, "click", {});
        yield* card.until(() => ran.length === 2);
        expect(ran[1]).toEqual(["reject", "two defects"]);
        yield* card.close();
      }),
    );
  });
});
