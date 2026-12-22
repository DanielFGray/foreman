import { describe, expect, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { LadderBoard } from "foreman/ladder-board";
import { ScratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import { connectionAt } from "tasks";
import { until } from "foreman/test-wait";
import { drawn } from "../../src/panel-fixture.ts";
import { LadderEditorPanel } from "./index.ts";

const rig = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "foreman", "e2e", "registry.sql"),
  "utf8",
);

/** The panel over a real board on a scratch task store, driven by the events a page would send. */
const mounted = Effect.gen(function* () {
  const store = connectionAt((yield* ScratchStore).file);
  yield* seed(rig).pipe(Effect.provide(store));
  const editor = yield* Layer.build(LadderBoard.layerOn(store, testLoginsLayer)).pipe(
    Effect.map((context) => Context.get(context, LadderBoard)),
  );
  const page = yield* drawn(LadderEditorPanel(editor));
  yield* until(() => page.elements("list").length === 1, "the ladder");
  const list = () => page.elements("list")[0];
  const rows = (): ReadonlyArray<string> => Option.getOrThrow(decodeRows(list()?.props["items"]));
  return {
    ...page,
    editor,
    rows,
    /** The names of the rows: each rung, reviewer or level. */
    names: () => rows().map((row) => row.trim().split("  ")[0]),
    selectRow: (index: number) =>
      Effect.sync(() => list()?.send("select", { index })).pipe(
        Effect.andThen(until(() => list()?.props["selected"] === index, "the row's selection")),
      ),
    /** Clicks the button once the panel enables it. */
    press: (label: string) =>
      until(
        () => page.elements("button").some((one) => one.text === label && !one.props["disabled"]),
        `an enabled "${label}"`,
      ).pipe(Effect.andThen(page.click(label))),
    typeThinking: (value: string) =>
      Effect.sync(() => page.elements("input")[0]?.send("change", { value })).pipe(
        Effect.andThen(until(() => page.elements("input")[0]?.props["value"] === value)),
      ),
    says: (text: string) =>
      until(() => page.texts().some((line) => line.includes(text)), `the note "${text}"`),
  };
});

const decodeRows = Schema.decodeUnknownOption(Schema.Array(Schema.String));

// Each test edits the ladder, so each gets a scratch store of its own.
describe("ladder-editor panel", () => {
  it.live("shows the ladder by level, edits a rung, reorders levels, and shows a refusal", () =>
    Effect.gen(function* () {
      const panel = yield* mounted;
      const rung = (name: string) =>
        Effect.map(panel.editor.read, ({ rungs }) => rungs.find((one) => one.rung === name));
      expect(panel.names()).toEqual([
        "level 1",
        "cheap",
        "level 2",
        "strong",
        "level 3",
        "promo",
        "reviewers",
      ]);

      yield* panel.selectRow(3);
      yield* panel.press("author off");
      yield* panel.says("strong: author off");
      expect((yield* rung("strong"))?.author).toBe(false);
      expect(panel.rows()[3]).toContain("author off");

      yield* panel.typeThinking("high");
      yield* panel.press("set thinking");
      yield* panel.says("strong: thinking high");

      // Level down swaps `strong`'s level with `promo`'s.
      yield* panel.press("level down");
      yield* panel.says("level moved down");
      expect((yield* panel.editor.read).rungs.map((one) => one.rung)).toEqual([
        "cheap",
        "promo",
        "strong",
      ]);
      // The cheapest level cannot go up: the verb's own words show.
      yield* panel.selectRow(1);
      yield* panel.press("level up");
      yield* panel.says("level 1 is already the cheapest");

      // A write that breaks a ladder rule shows the refusal and changes nothing.
      yield* panel.editor.setEnabled("promo", false);
      yield* panel.editor.setEnabled("strong", false);
      yield* panel.press("disable");
      yield* panel.says("every rung is disabled");
      expect((yield* rung("cheap"))?.enabled).toBe(true);
    }).pipe(Effect.provide(ScratchStore.layer)),
  );

  it.live("adds a reviewer, sets its thinking and removes it", () =>
    Effect.gen(function* () {
      const panel = yield* mounted;
      yield* panel.typeThinking("low");
      yield* panel.press("add reviewer");
      yield* panel.says("added reviewer ");
      expect((yield* panel.editor.read).reviewers).toHaveLength(1);

      const added = () => panel.rows().findIndex((row) => row.includes("thinking low"));
      yield* until(() => added() !== -1, "the reviewer's row");
      yield* panel.selectRow(added());
      yield* panel.typeThinking("none");
      // The first button of this name edits a rung.
      yield* until(
        () => panel.elements("button").filter(isSetThinking)[1]?.props["disabled"] === false,
      );
      panel.elements("button").filter(isSetThinking)[1]?.send("click", {});
      yield* until(() => panel.rows().at(-1)?.includes("thinking none") === true);
      yield* panel.press("remove reviewer");
      yield* panel.says("removed reviewer ");
      expect((yield* panel.editor.read).reviewers).toEqual([]);
    }).pipe(Effect.provide(ScratchStore.layer)),
  );
});

const isSetThinking = ({ text }: { readonly text: string }) => text === "set thinking";
