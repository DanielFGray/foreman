import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Exit, Layer, Option, Scope, Stream, SubscriptionRef } from "effect";
import { LadderBoard } from "foreman/ladder-board";
import { scratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { LadderEditorPanel } from "./index.ts";

const rig = readFileSync(
  join(import.meta.dir, "..", "..", "..", "foreman", "e2e", "registry.sql"),
  "utf8",
);

/**
 * The panel over a real board on a scratch task store, drawn to a wire host,
 * and opened the way the palette command opens it. It is driven by the client
 * events a canvas would send.
 */
const mounted = async () => {
  const store = scratchStore();
  await Effect.runPromise(seed(rig).pipe(Effect.provide(store.layer)));
  const patches: Array<Op> = [];
  const wire = makeWireHost((ops) => patches.push(...ops));
  const scope = Scope.makeUnsafe();
  const editor = await Effect.runPromise(
    Layer.buildWithScope(LadderBoard.layerOn(store.layer, testLoginsLayer), scope).pipe(
      Effect.map((context) => Context.get(context, LadderBoard)),
    ),
  );
  const open = await Effect.runPromise(SubscriptionRef.make(false));
  await Effect.runPromise(
    viewOf("ladder-editor", "hud.right", "Ladder", LadderEditorPanel({ editor, open }))
      .mount(wire, {
        command: () => Effect.void,
        ...NO_CANVAS,
        focus: Stream.make(Option.none()),
      })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );

  const ids = (tag: string) =>
    patches.flatMap((op) => (op._tag === "Create" && op.tag === tag ? [op.id] : []));
  const prop = (id: number, name: string) =>
    patches
      .flatMap((op) => (op._tag === "Prop" && op.id === id && op.name === name ? [op.value] : []))
      .at(-1);
  const texts = () =>
    patches.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : [],
    );
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) {
      await Effect.runPromise(Effect.sleep("25 millis"));
    }
    expect(check()).toBe(true);
  };
  return {
    editor,
    open: () => Effect.runPromise(SubscriptionRef.set(open, true)),
    ids,
    prop,
    texts,
    until,
    items: (list: number) => prop(list, "items") as ReadonlyArray<string>,
    send: (id: number, event: string, payload: unknown) => wire.event(id, event, payload),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      store.cleanup();
    },
  };
};

/** The panel's fourteen buttons, in the order the view draws them. */
type Buttons = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

describe("ladder-editor panel", () => {
  test("shows the ladder by level, edits a rung, reorders levels, and shows a refusal", async () => {
    const panel = await mounted();
    // Closed: nothing, so no frame covers the floor; its button is in the
    // top bar. The palette command opens the panel.
    expect(panel.ids("list")).toEqual([]);
    expect(panel.ids("button")).toEqual([]);
    await panel.open();
    await panel.until(() => panel.ids("list").length === 1);
    const [list] = panel.ids("list") as [number];
    await panel.until(() => panel.items(list)?.length === 7);
    expect(panel.items(list).map((line) => line.trim().split("  ")[0])).toEqual([
      "level 1",
      "cheap",
      "level 2",
      "strong",
      "level 3",
      "promo",
      "reviewers",
    ]);

    // Buttons, in the order the view draws them (after the close button).
    const [, disable, author, setThinking, , levelUp, levelDown] = panel
      .ids("button")
      .slice(-14) as Buttons;
    const [thinkingInput] = panel.ids("input").slice(-2) as [number];

    // Select `strong`: its author role goes off through the ladder verb.
    panel.send(list, "select", { index: 3 });
    await panel.until(() => panel.prop(author, "disabled") === false);
    panel.send(author, "click", {});
    await panel.until(() => panel.texts().includes("strong: author off"));
    expect(
      (await Effect.runPromise(panel.editor.read)).rungs.find((rung) => rung.rung === "strong")
        ?.author,
    ).toBe(false);
    await panel.until(() =>
      panel.items(list).some((line) => line.includes("strong") && line.includes("author off")),
    );

    // Thinking goes through the input.
    panel.send(thinkingInput, "change", { value: "high" });
    await panel.until(() => panel.prop(thinkingInput, "value") === "high");
    panel.send(setThinking, "click", {});
    await panel.until(() => panel.texts().includes("strong: thinking high"));

    // Level down swaps `strong`'s level with `promo`'s.
    panel.send(levelDown, "click", {});
    await panel.until(() => panel.texts().includes("level moved down"));
    expect((await Effect.runPromise(panel.editor.read)).rungs.map((rung) => rung.rung)).toEqual([
      "cheap",
      "promo",
      "strong",
    ]);
    // The top rung's level cannot go up past the cheapest: the verb's own words show.
    panel.send(list, "select", { index: 1 });
    await panel.until(() => panel.prop(levelUp, "disabled") === false);
    panel.send(levelUp, "click", {});
    await panel.until(() => panel.texts().includes("level 1 is already the cheapest"));

    // A write that breaks a ladder rule shows the refusal and changes nothing.
    panel.send(list, "select", { index: 1 });
    await panel.until(() => panel.prop(disable, "disabled") === false);
    await Effect.runPromise(
      Effect.all([
        panel.editor.setEnabled("promo", false),
        panel.editor.setEnabled("strong", false),
      ]),
    );
    panel.send(disable, "click", {});
    await panel.until(() => panel.texts().some((line) => line.includes("every rung is disabled")));
    expect(
      (await Effect.runPromise(panel.editor.read)).rungs.find((rung) => rung.rung === "cheap")
        ?.enabled,
    ).toBe(true);

    await panel.close();
  }, 30_000);

  test("adds a reviewer, sets its thinking and removes it", async () => {
    const panel = await mounted();
    await panel.open();
    await panel.until(() => panel.ids("list").length === 1);
    const [list] = panel.ids("list") as [number];
    const [, , , , , , , , , , setReviewerThinking, removeReviewer, , addReviewer] = panel
      .ids("button")
      .slice(-14) as Buttons;
    const [thinkingInput] = panel.ids("input").slice(-2) as [number];

    panel.send(thinkingInput, "change", { value: "low" });
    await panel.until(() => panel.prop(thinkingInput, "value") === "low");
    panel.send(addReviewer, "click", {});
    await panel.until(() => panel.texts().some((line) => line.startsWith("added reviewer ")));
    await panel.until(() => panel.items(list).some((line) => line.includes("thinking low")));
    const reviewers = (await Effect.runPromise(panel.editor.read)).reviewers;
    expect(reviewers).toHaveLength(1);

    const row = panel.items(list).findIndex((line) => line.includes("thinking low"));
    panel.send(list, "select", { index: row });
    await panel.until(() => panel.prop(removeReviewer, "disabled") === false);
    panel.send(thinkingInput, "change", { value: "none" });
    await panel.until(() => panel.prop(thinkingInput, "value") === "none");
    panel.send(setReviewerThinking, "click", {});
    await panel.until(() =>
      panel.items(list).some((line) => line.includes("thinking none") && !line.includes("author")),
    );
    panel.send(removeReviewer, "click", {});
    await panel.until(() => panel.texts().some((line) => line.startsWith("removed reviewer ")));
    expect((await Effect.runPromise(panel.editor.read)).reviewers).toEqual([]);

    await panel.close();
  }, 30_000);
});
