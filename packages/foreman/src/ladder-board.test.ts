import { expect, layer } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { LadderBoard } from "./ladder-board.ts";
import { ScratchStore, seed, testLoginsLayer } from "./scratch-store.ts";

const rig = readFileSync(join(import.meta.dirname, "..", "e2e", "registry.sql"), "utf8");

/** A board over a scratch store seeded with the rig; the store is shared, so tests go in order. */
const boardLayer = Layer.effectDiscard(seed(rig)).pipe(
  Layer.provideMerge(ScratchStore.connected),
  (store) => LadderBoard.layerOn(store, testLoginsLayer),
);

const onBoard = <A, E>(use: (board: LadderBoard["Service"]) => Effect.Effect<A, E>) =>
  LadderBoard.use(use);

const rungs = () =>
  onBoard((board) =>
    board.read.pipe(Effect.map((view) => view.rungs.map((rung) => [rung.rung, rung.level]))),
  );

layer(boardLayer, { excludeTestServices: true })("the ladder board over a scratch store", (it) => {
  it.effect("reads the rungs by level, the models and the reviewers", () =>
    Effect.gen(function* () {
      const view = yield* onBoard((board) => board.read);
      expect(view.rungs.map((rung) => rung.rung)).toEqual(["cheap", "strong", "promo"]);
      expect(view.models.map((model) => model.model)).toContain("opencode/deepseek-v4-pro");
      expect(view.reviewers).toEqual([]);
    }),
  );

  it.effect("sets thinking, the author role and the enabled flag through the ladder verbs", () =>
    Effect.gen(function* () {
      const view = yield* onBoard((board) =>
        Effect.gen(function* () {
          yield* board.setRungThinking("cheap", Option.some("high"));
          yield* board.setAuthor("strong", false);
          yield* board.setEnabled("promo", false);
          return yield* board.read;
        }),
      );
      const byName = (name: string) => view.rungs.find((rung) => rung.rung === name);
      expect(byName("cheap")?.thinking).toBe("high");
      expect(byName("strong")?.author).toBe(false);
      expect(byName("promo")?.enabled).toBe(false);
      yield* onBoard((board) =>
        Effect.all([
          board.setRungThinking("cheap", Option.none()),
          board.setAuthor("strong", true),
          board.setEnabled("promo", true),
        ]),
      );
    }),
  );

  it.effect(
    "swaps two levels, keeps their rungs, and refuses to move the end one off the ladder",
    () =>
      Effect.gen(function* () {
        yield* onBoard((board) => board.moveLevel(1, "dearer"));
        expect(yield* rungs()).toEqual([
          ["strong", 1],
          ["cheap", 2],
          ["promo", 3],
        ]);
        const refused = yield* onBoard((board) => board.moveLevel(1, "cheaper").pipe(Effect.flip));
        expect(refused.detail).toBe("level 1 is already the cheapest");
        yield* onBoard((board) => board.moveLevel(2, "cheaper"));
        expect(yield* rungs()).toEqual([
          ["cheap", 1],
          ["strong", 2],
          ["promo", 3],
        ]);
      }),
  );

  it.effect("moves a rung into another level, or into a level of its own", () =>
    Effect.gen(function* () {
      yield* onBoard((board) => board.joinLevel("promo", 2));
      expect(yield* rungs()).toEqual([
        ["cheap", 1],
        ["strong", 2],
        ["promo", 2],
      ]);
      yield* onBoard((board) => board.moveRung("promo", { _tag: "Above", rung: "strong" }));
      expect(yield* rungs()).toEqual([
        ["cheap", 1],
        ["strong", 2],
        ["promo", 3],
      ]);
    }),
  );

  it.effect("adds and removes a rung, and names the ladder rule a bad write breaks", () =>
    Effect.gen(function* () {
      yield* onBoard((board) =>
        board.addRung({
          rung: "extra",
          model: "opencode/claude-sonnet-5",
          thinking: Option.some("low"),
          place: { _tag: "Bottom" },
        }),
      );
      expect((yield* rungs())[0]).toEqual(["extra", 1]);
      const unknown = yield* onBoard((board) =>
        board
          .addRung({
            rung: "ghost",
            model: "no/such",
            thinking: Option.none(),
            place: { _tag: "Bottom" },
          })
          .pipe(Effect.flip),
      );
      expect(unknown.detail).toContain('model "no/such", which has no row in the models table');
      yield* onBoard((board) => board.removeRung("extra"));
      expect((yield* rungs()).map(([name]) => name)).toEqual(["cheap", "strong", "promo"]);
      const missing = yield* onBoard((board) => board.removeRung("extra").pipe(Effect.flip));
      expect(missing.detail).toContain("no rung extra; rungs: cheap, strong, promo");
    }),
  );

  it.effect("refuses a write that would leave every rung disabled, and changes nothing", () =>
    Effect.gen(function* () {
      yield* onBoard((board) =>
        Effect.all([board.setEnabled("cheap", false), board.setEnabled("strong", false)]),
      );
      const refused = yield* onBoard((board) => board.setEnabled("promo", false).pipe(Effect.flip));
      expect(refused.detail).toContain("every rung is disabled");
      const view = yield* onBoard((board) => board.read);
      expect(view.rungs.find((rung) => rung.rung === "promo")?.enabled).toBe(true);
      yield* onBoard((board) =>
        Effect.all([board.setEnabled("cheap", true), board.setEnabled("strong", true)]),
      );
    }),
  );

  it.effect("adds a reviewer, sets its thinking, and removes it", () =>
    Effect.gen(function* () {
      const added = yield* onBoard((board) =>
        Effect.gen(function* () {
          yield* board.addReviewer({
            name: "second",
            model: "opencode/claude-sonnet-5",
            thinking: Option.none(),
          });
          yield* board.setReviewerThinking("second", Option.some("high"));
          return (yield* board.read).reviewers;
        }),
      );
      expect(added).toMatchObject([
        { name: "second", model: "opencode/claude-sonnet-5", thinking: "high" },
      ]);
      const duplicate = yield* onBoard((board) =>
        board
          .addReviewer({
            name: "second",
            model: "opencode/claude-sonnet-5",
            thinking: Option.none(),
          })
          .pipe(Effect.flip),
      );
      expect(duplicate.detail).toBe("reviewer second is already listed");
      yield* onBoard((board) => board.removeReviewer("second"));
      expect((yield* onBoard((board) => board.read)).reviewers).toEqual([]);
    }),
  );
});
