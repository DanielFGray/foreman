import { describe, expect, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Option, Stream, SubscriptionRef } from "effect";
import { LadderBoard } from "foreman/ladder-board";
import { ScratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import { connectionAt } from "tasks";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { LadderEditorPanel } from "./index.ts";
import { until } from "foreman/test-wait";

const rig = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "foreman", "e2e", "registry.sql"),
  "utf8",
);

/**
 * The panel over a real board on a scratch task store, drawn to a wire host,
 * and opened the way the palette command opens it. It is driven by the client
 * events a canvas would send. The board and the view stay until the test's
 * scope closes.
 */
const mounted = Effect.gen(function* () {
  const store = connectionAt((yield* ScratchStore).file);
  yield* seed(rig).pipe(Effect.provide(store));
  const patches: Array<Op> = [];
  const wire = makeWireHost((ops) => patches.push(...ops));
  const editor = yield* Layer.build(LadderBoard.layerOn(store, testLoginsLayer)).pipe(
    Effect.map((context) => Context.get(context, LadderBoard)),
  );
  const open = yield* SubscriptionRef.make(false);
  yield* viewOf("ladder-editor", "hud.right", "Ladder", LadderEditorPanel({ editor, open })).mount(
    wire,
    {
      command: () => Effect.void,
      ...NO_CANVAS,
      focus: Stream.make(Option.none()),
    },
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
  return {
    editor,
    open: SubscriptionRef.set(open, true),
    ids,
    prop,
    texts,
    until,
    items: (list: number) => prop(list, "items") as ReadonlyArray<string>,
    send: (id: number, event: string, payload: unknown) => wire.event(id, event, payload),
  };
});

/** The panel's thirteen buttons, in the order the view draws them. */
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
];

// Each test edits the ladder, so each gets a scratch store of its own.
describe("ladder-editor panel", () => {
  it.live("shows the ladder by level, edits a rung, reorders levels, and shows a refusal", () =>
    Effect.gen(function* () {
      const panel = yield* mounted;
      // Closed: nothing, so no frame covers the floor; its button is in the
      // top bar. The palette command opens the panel.
      expect(panel.ids("list")).toEqual([]);
      expect(panel.ids("button")).toEqual([]);
      yield* panel.open;
      yield* panel.until(() => panel.ids("list").length === 1);
      const [list] = panel.ids("list") as [number];
      yield* panel.until(() => panel.items(list)?.length === 7);
      expect(panel.items(list).map((line) => line.trim().split("  ")[0])).toEqual([
        "level 1",
        "cheap",
        "level 2",
        "strong",
        "level 3",
        "promo",
        "reviewers",
      ]);

      // Buttons, in the order the view draws them.
      const [disable, author, setThinking, , levelUp, levelDown] = panel
        .ids("button")
        .slice(-13) as Buttons;
      const [thinkingInput] = panel.ids("input").slice(-2) as [number];

      // Select `strong`: its author role goes off through the ladder verb.
      panel.send(list, "select", { index: 3 });
      yield* panel.until(() => panel.prop(author, "disabled") === false);
      panel.send(author, "click", {});
      yield* panel.until(() => panel.texts().includes("strong: author off"));
      expect((yield* panel.editor.read).rungs.find((rung) => rung.rung === "strong")?.author).toBe(
        false,
      );
      yield* panel.until(() =>
        panel.items(list).some((line) => line.includes("strong") && line.includes("author off")),
      );

      // Thinking goes through the input.
      panel.send(thinkingInput, "change", { value: "high" });
      yield* panel.until(() => panel.prop(thinkingInput, "value") === "high");
      panel.send(setThinking, "click", {});
      yield* panel.until(() => panel.texts().includes("strong: thinking high"));

      // Level down swaps `strong`'s level with `promo`'s.
      panel.send(levelDown, "click", {});
      yield* panel.until(() => panel.texts().includes("level moved down"));
      expect((yield* panel.editor.read).rungs.map((rung) => rung.rung)).toEqual([
        "cheap",
        "promo",
        "strong",
      ]);
      // The top rung's level cannot go up past the cheapest: the verb's own words show.
      // The level buttons are already enabled for `strong`, so wait for the new selection.
      panel.send(list, "select", { index: 1 });
      yield* panel.until(() => panel.prop(list, "selected") === 1);
      yield* panel.until(() => panel.prop(levelUp, "disabled") === false);
      panel.send(levelUp, "click", {});
      yield* panel.until(() => panel.texts().includes("level 1 is already the cheapest"));

      // A write that breaks a ladder rule shows the refusal and changes nothing.
      panel.send(list, "select", { index: 1 });
      yield* panel.until(() => panel.prop(disable, "disabled") === false);
      yield* Effect.all([
        panel.editor.setEnabled("promo", false),
        panel.editor.setEnabled("strong", false),
      ]);
      panel.send(disable, "click", {});
      yield* panel.until(() =>
        panel.texts().some((line) => line.includes("every rung is disabled")),
      );
      expect((yield* panel.editor.read).rungs.find((rung) => rung.rung === "cheap")?.enabled).toBe(
        true,
      );
    }).pipe(Effect.provide(ScratchStore.layer)),
  );

  it.live("adds a reviewer, sets its thinking and removes it", () =>
    Effect.gen(function* () {
      const panel = yield* mounted;
      yield* panel.open;
      yield* panel.until(() => panel.ids("list").length === 1);
      const [list] = panel.ids("list") as [number];
      const [, , , , , , , , , setReviewerThinking, removeReviewer, , addReviewer] = panel
        .ids("button")
        .slice(-13) as Buttons;
      const [thinkingInput] = panel.ids("input").slice(-2) as [number];

      panel.send(thinkingInput, "change", { value: "low" });
      yield* panel.until(() => panel.prop(thinkingInput, "value") === "low");
      panel.send(addReviewer, "click", {});
      yield* panel.until(() => panel.texts().some((line) => line.startsWith("added reviewer ")));
      yield* panel.until(() => panel.items(list).some((line) => line.includes("thinking low")));
      const reviewers = (yield* panel.editor.read).reviewers;
      expect(reviewers).toHaveLength(1);

      const row = panel.items(list).findIndex((line) => line.includes("thinking low"));
      panel.send(list, "select", { index: row });
      yield* panel.until(() => panel.prop(removeReviewer, "disabled") === false);
      panel.send(thinkingInput, "change", { value: "none" });
      yield* panel.until(() => panel.prop(thinkingInput, "value") === "none");
      panel.send(setReviewerThinking, "click", {});
      yield* panel.until(() =>
        panel
          .items(list)
          .some((line) => line.includes("thinking none") && !line.includes("author")),
      );
      panel.send(removeReviewer, "click", {});
      yield* panel.until(() => panel.texts().some((line) => line.startsWith("removed reviewer ")));
      expect((yield* panel.editor.read).reviewers).toEqual([]);
    }).pipe(Effect.provide(ScratchStore.layer)),
  );
});
