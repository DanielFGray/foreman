import { afterAll, beforeAll, describe, expect, test } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { LadderBoard } from "./ladder-board.ts";
import { scratchStore, seed, testLoginsLayer } from "./scratch-store.ts";

const rig = readFileSync(join(import.meta.dirname, "..", "e2e", "registry.sql"), "utf8");

const store = scratchStore();
beforeAll(() => Effect.runPromise(seed(rig).pipe(Effect.provide(store.layer))));
afterAll(store.cleanup);

/** Runs `use` on a board over the scratch store; the store is shared, so tests go in order. */
const onBoard = <A, E>(use: (board: LadderBoard["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Layer.build(LadderBoard.layerOn(store.layer, testLoginsLayer)).pipe(
        Effect.flatMap((context) => LadderBoard.use(use).pipe(Effect.provideContext(context))),
      ),
    ),
  );

const rungs = () =>
  onBoard((board) =>
    board.read.pipe(Effect.map((view) => view.rungs.map((rung) => [rung.rung, rung.level]))),
  );

describe("the ladder board over a scratch store", () => {
  test("reads the rungs by level, the models and the reviewers", async () => {
    const view = await onBoard((board) => board.read);
    expect(view.rungs.map((rung) => rung.rung)).toEqual(["cheap", "strong", "promo"]);
    expect(view.models.map((model) => model.model)).toContain("opencode/deepseek-v4-pro");
    expect(view.reviewers).toEqual([]);
  });

  test("sets thinking, the author role and the enabled flag through the ladder verbs", async () => {
    const view = await onBoard((board) =>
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
    await onBoard((board) =>
      Effect.all([
        board.setRungThinking("cheap", Option.none()),
        board.setAuthor("strong", true),
        board.setEnabled("promo", true),
      ]),
    );
  });

  test("swaps two levels, keeps their rungs, and refuses to move the end one off the ladder", async () => {
    await onBoard((board) => board.moveLevel(1, "dearer"));
    expect(await rungs()).toEqual([
      ["strong", 1],
      ["cheap", 2],
      ["promo", 3],
    ]);
    const refused = await onBoard((board) => board.moveLevel(1, "cheaper").pipe(Effect.flip));
    expect(refused.detail).toBe("level 1 is already the cheapest");
    await onBoard((board) => board.moveLevel(2, "cheaper"));
    expect(await rungs()).toEqual([
      ["cheap", 1],
      ["strong", 2],
      ["promo", 3],
    ]);
  });

  test("moves a rung into another level, or into a level of its own", async () => {
    await onBoard((board) => board.joinLevel("promo", 2));
    expect(await rungs()).toEqual([
      ["cheap", 1],
      ["strong", 2],
      ["promo", 2],
    ]);
    await onBoard((board) => board.moveRung("promo", { _tag: "Above", rung: "strong" }));
    expect(await rungs()).toEqual([
      ["cheap", 1],
      ["strong", 2],
      ["promo", 3],
    ]);
  });

  test("adds and removes a rung, and names the ladder rule a bad write breaks", async () => {
    await onBoard((board) =>
      board.addRung({
        rung: "extra",
        model: "opencode/claude-sonnet-5",
        thinking: Option.some("low"),
        place: { _tag: "Bottom" },
      }),
    );
    expect((await rungs())[0]).toEqual(["extra", 1]);
    const unknown = await onBoard((board) =>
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
    await onBoard((board) => board.removeRung("extra"));
    expect((await rungs()).map(([name]) => name)).toEqual(["cheap", "strong", "promo"]);
    const missing = await onBoard((board) => board.removeRung("extra").pipe(Effect.flip));
    expect(missing.detail).toContain("no rung extra; rungs: cheap, strong, promo");
  });

  test("refuses a write that would leave every rung disabled, and changes nothing", async () => {
    await onBoard((board) =>
      Effect.all([board.setEnabled("cheap", false), board.setEnabled("strong", false)]),
    );
    const refused = await onBoard((board) => board.setEnabled("promo", false).pipe(Effect.flip));
    expect(refused.detail).toContain("every rung is disabled");
    const view = await onBoard((board) => board.read);
    expect(view.rungs.find((rung) => rung.rung === "promo")?.enabled).toBe(true);
    await onBoard((board) =>
      Effect.all([board.setEnabled("cheap", true), board.setEnabled("strong", true)]),
    );
  });

  test("adds a reviewer, sets its thinking, and removes it", async () => {
    const added = await onBoard((board) =>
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
    const duplicate = await onBoard((board) =>
      board
        .addReviewer({ name: "second", model: "opencode/claude-sonnet-5", thinking: Option.none() })
        .pipe(Effect.flip),
    );
    expect(duplicate.detail).toBe("reviewer second is already listed");
    await onBoard((board) => board.removeReviewer("second"));
    expect((await onBoard((board) => board.read)).reviewers).toEqual([]);
  });
});
