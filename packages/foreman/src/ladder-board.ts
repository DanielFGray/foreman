/**
 * The ladder board: what a front end shows and does with the registry's
 * ladder and reviewers, over foreman's own verbs. The plugin host provides it
 * to plugins as the `LadderEditor` plugin service
 * (`packages/foreman-plugins/src/foreman-ladder.ts`), so a plugin never opens
 * the task store.
 *
 * Every write is one of the exported verbs of `foreman ladder` and
 * `foreman reviewers` (`ladder-command.ts`, `reviewers-command.ts`), or, for
 * the two edits those commands leave to `foreman ladder edit` (drop a rung,
 * reorder levels), `Registry.writeRows`, the write `ladder edit` applies. All
 * of them validate the whole ladder in one transaction, so a refusal reads the
 * same here as on the command line and leaves the ladder as it was.
 */
import { Context, Effect, Layer, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  ladderAdd,
  ladderAuthor,
  ladderDisable,
  ladderDocument,
  ladderEnable,
  ladderLevel,
  ladderMove,
  ladderThinking,
} from "./ladder-command.ts";
import { Refused } from "./errors.ts";
import { BoardReviewer, ModelEntry, RungStatus, type RungPlace } from "./models-board.ts";
import { readRows, Registry, writeRows } from "./registry.ts";
import type { Logins } from "./logins.ts";
import { reviewersAdd, reviewersRemove, reviewersThinking } from "./reviewers-command.ts";

/** A ladder write was refused or failed: the verb's own reason, which names what to fix. */
export class LadderBoardError extends S.TaggedError<LadderBoardError>()("LadderBoardError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** One read: the rungs in (level, rank) order, every model, and the reviewers. */
export const LadderView = S.Struct({
  rungs: S.Array(RungStatus),
  models: S.Array(ModelEntry),
  reviewers: S.Array(BoardReviewer),
});
export type LadderView = typeof LadderView.Type;

/** Which way `moveLevel` takes a level: toward the cheapest level, or away from it. */
export type LevelStep = "cheaper" | "dearer";

export class LadderBoard extends Context.Service<LadderBoard>()("LadderBoard", {
  make: Effect.gen(function* () {
    const registry = yield* Registry;

    const failing = <A, E extends { readonly message: string }>(
      effect: Effect.Effect<A, E, Registry>,
    ) =>
      effect.pipe(
        Effect.provideService(Registry, registry),
        Effect.mapError((error) => new LadderBoardError({ detail: error.message })),
      );

    /** The ladder, every model and the reviewers, as `foreman ladder --json` prints them. */
    const read = ladderDocument().pipe(
      Effect.map((document): LadderView => ({
        rungs: document.rungs,
        models: document.models,
        reviewers: document.reviewers.map(
          ({ name, model, harness, thinking, account }): BoardReviewer => ({
            name,
            model,
            harness,
            thinking,
            account,
          }),
        ),
      })),
      failing,
    );

    /** `foreman ladder add`: a new rung at `place`, enabled. */
    const addRung = (input: {
      readonly rung: string;
      readonly model: string;
      readonly thinking: Option.Option<string>;
      readonly place: RungPlace;
    }) => ladderAdd({ ...input, enabled: true, note: Option.none() }).pipe(Effect.asVoid, failing);

    /**
     * Drop a rung, as `foreman ladder edit` does by deleting its block. Tasks
     * that recorded its name position nothing after it, and the write refuses
     * to leave the ladder empty or with every rung disabled.
     */
    const removeRung = (rung: string) =>
      Effect.gen(function* () {
        const rows = yield* readRows;
        if (!rows.some((row) => row.rung === rung)) {
          return yield* new Refused({
            detail: `no rung ${rung}; rungs: ${rows.map((row) => row.rung).join(", ")}`,
          });
        }
        yield* writeRows(rows.filter((row) => row.rung !== rung));
      }).pipe(failing);

    /** `foreman ladder enable` and `disable`. */
    const setEnabled = (rung: string, enabled: boolean) =>
      (enabled ? ladderEnable({ rung }) : ladderDisable({ rung })).pipe(Effect.asVoid, failing);

    /** `foreman ladder author <rung> on|off`. */
    const setAuthor = (rung: string, on: boolean) =>
      ladderAuthor({ rung, on }).pipe(Effect.asVoid, failing);

    /** `foreman ladder thinking`; none clears it. */
    const setRungThinking = (rung: string, thinking: Option.Option<string>) =>
      ladderThinking({ rung, thinking }).pipe(Effect.asVoid, failing);

    /** `foreman ladder level`: the rung joins the stored level `level`. */
    const joinLevel = (rung: string, level: number) =>
      ladderLevel({ rung, level }).pipe(Effect.asVoid, failing);

    /** `foreman ladder move`: the rung gets a level of its own at `place`. */
    const moveRung = (rung: string, place: RungPlace) =>
      ladderMove({ rung, place }).pipe(Effect.asVoid, failing);

    /**
     * Swap stored level `level` with the next one toward `step`, rungs and
     * their order inside each level unchanged. The levels' numbers only order
     * them, so a swap of the two numbers is a swap of their places.
     */
    const moveLevel = (level: number, step: LevelStep) =>
      Effect.gen(function* () {
        const rows = yield* readRows;
        const levels = [...new Set(rows.map((row) => row.level))].sort((a, b) => a - b);
        const at = levels.indexOf(level);
        if (at < 0) return yield* new Refused({ detail: `no level ${level} on the ladder` });
        const other = levels[step === "cheaper" ? at - 1 : at + 1];
        if (other === undefined) {
          return yield* new Refused({
            detail: `level ${level} is already the ${step === "cheaper" ? "cheapest" : "dearest"}`,
          });
        }
        yield* writeRows(
          rows.map((row) =>
            row.level === level
              ? { ...row, level: other }
              : row.level === other
                ? { ...row, level }
                : row,
          ),
        );
      }).pipe(failing);

    /** `foreman reviewers add`. */
    const addReviewer = (input: {
      readonly name: string;
      readonly model: string;
      readonly thinking: Option.Option<string>;
    }) => reviewersAdd(input).pipe(Effect.asVoid, failing);

    /** `foreman reviewers remove`. */
    const removeReviewer = (name: string) => reviewersRemove({ name }).pipe(Effect.asVoid, failing);

    /** `foreman reviewers thinking`; none clears it. */
    const setReviewerThinking = (name: string, thinking: Option.Option<string>) =>
      reviewersThinking({ name, thinking }).pipe(Effect.asVoid, failing);

    return {
      read,
      addRung,
      removeRung,
      setEnabled,
      setAuthor,
      setRungThinking,
      joinLevel,
      moveRung,
      moveLevel,
      addReviewer,
      removeReviewer,
      setReviewerThinking,
    };
  }),
}) {
  /** Over the task store `sql` names and the logins `logins` reads; a test passes scratch ones. */
  static readonly layerOn = <E, R, LE, LR>(
    sql: Layer.Layer<SqlClient.SqlClient, E, R>,
    logins: Layer.Layer<Logins, LE, LR>,
  ) =>
    Layer.effect(this, this.make).pipe(
      Layer.provide(Registry.layerSql),
      Layer.provide(sql),
      Layer.provide(logins),
    );
}
