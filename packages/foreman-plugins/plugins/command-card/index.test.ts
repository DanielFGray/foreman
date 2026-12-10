import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option, Scope, Stream, SubscriptionRef } from "effect";
import type { CanvasAction, CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import { viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { CommandCard } from "./index.ts";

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
const mounted = async (selection: Option.Option<Selectable>) => {
  const ops: Array<Op> = [];
  const commands: Array<CanvasCommand> = [];
  const wire = makeWireHost((patch) => ops.push(...patch));
  const scope = Scope.makeUnsafe();
  const selected = await Effect.runPromise(SubscriptionRef.make(selection));
  const select = (next: Selectable) =>
    Effect.runPromise(SubscriptionRef.set(selected, Option.some(next)));
  const canvas = {
    command: (command: CanvasCommand) => Effect.sync(() => void commands.push(command)),
    focus: Stream.make(Option.none<string>()),
    selection: SubscriptionRef.changes(selected),
    floor: Stream.empty,
    camera: Stream.empty,
    actions: Stream.make(table),
  };
  await Effect.runPromise(
    viewFor("command-card", "hud.bottom", (c) =>
      CommandCard({ actions: c.actions, selection: c.selection }),
    )
      .mount(wire, canvas)
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const shown = () => {
    const text = new Map<number, string>();
    for (const op of ops) {
      if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
      if (op._tag === "Remove") text.delete(op.id);
    }
    return [...text.values()];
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
      if (shownText === label && owner !== undefined && tags.get(owner) === "button") return owner;
    }
    return undefined;
  };
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) {
      await Effect.runPromise(Effect.sleep("25 millis"));
    }
    expect(check()).toBe(true);
  };
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return { wire, shown, buttonId, until, commands, select, close };
};

describe("the command card", () => {
  test("with no selection it shows the actions that always apply, not the card ones", async () => {
    const card = await mounted(Option.none());
    await card.until(() => card.buttonId("f / home  see everything") !== undefined);
    expect(card.buttonId("tidy")).toBeDefined();
    // Allowed bare while a card types, and always applicable: it has a button.
    expect(card.buttonId("ctrl+=  font size up")).toBeDefined();
    expect(card.buttonId("p  pin the hovered card")).toBeUndefined();
    expect(card.buttonId("shift+escape  stop typing")).toBeUndefined();
    expect(card.buttonId("ctrl+a  prefix (twice types it)")).toBeUndefined();
    await card.close();
  });

  test("a selected task adds no card action", async () => {
    const card = await mounted(
      Option.some<Selectable>({ _tag: "Task", id: "ts-1", project: "demo" }),
    );
    await card.until(() => card.buttonId("f / home  see everything") !== undefined);
    expect(card.buttonId("p  pin the hovered card")).toBeUndefined();
    await card.close();
  });

  test("a selected card adds its actions, and a click runs one on that card", async () => {
    const card = await mounted(Option.some<Selectable>({ _tag: "Card", address: "t1" }));
    await card.until(() => card.buttonId("p  pin the hovered card") !== undefined);
    card.wire.event(card.buttonId("p  pin the hovered card") ?? -1, "click", {});
    await card.until(() => card.commands.length === 1);
    expect(card.commands).toEqual([
      { _tag: "RunAction", name: "pin", selection: { _tag: "Card", address: "t1" } },
    ]);
    await card.close();
  });

  test("a click names the card its button was drawn for, though the selection moves on", async () => {
    const card = await mounted(Option.some<Selectable>({ _tag: "Card", address: "t1" }));
    await card.until(() => card.buttonId("p  pin the hovered card") !== undefined);
    card.wire.event(card.buttonId("p  pin the hovered card") ?? -1, "click", {});
    await card.select({ _tag: "Card", address: "t2" });
    await card.until(() => card.commands.length === 1);
    expect(card.commands).toEqual([
      { _tag: "RunAction", name: "pin", selection: { _tag: "Card", address: "t1" } },
    ]);
    await card.close();
  });

  test("? lists every binding, the typing ones too", async () => {
    const card = await mounted(Option.none());
    await card.until(() => card.buttonId("?") !== undefined);
    expect(card.shown()).not.toContain("shift+escape  stop typing");
    card.wire.event(card.buttonId("?") ?? -1, "click", {});
    await card.until(() => card.shown().includes("shift+escape  stop typing"));
    expect(card.shown()).toContain("ctrl+a  prefix (twice types it)");
    expect(card.shown()).toContain("(unbound)  tidy");
    await card.close();
  });
});
