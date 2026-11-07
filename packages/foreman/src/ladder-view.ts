/**
 * Ladder and reviewer shapes the UI contract sends. Browser-safe: Schemas only,
 * no registry I/O (`docs/web-ui.md`).
 */
import { Schema as S } from "effect";

/** Where a rung goes when added or moved. */
export const RungPlace = S.Union([
  S.TaggedStruct("Bottom", {}),
  S.TaggedStruct("Above", { rung: S.String }),
  S.TaggedStruct("Below", { rung: S.String }),
  S.TaggedStruct("Level", { level: S.Int }),
]);
export type RungPlace = typeof RungPlace.Type;

/** One rung as `foreman ladder list --json` prints it. */
export const RungStatus = S.Struct({
  rung: S.String,
  level: S.Int,
  harness: S.String,
  model: S.String,
  thinking: S.NullOr(S.String),
  enabled: S.Boolean,
  state: S.String,
  author: S.Boolean,
  slices: S.Finite,
  succeeded: S.Finite,
  avgRounds: S.NullOr(S.Finite),
});
export type RungStatus = typeof RungStatus.Type;

/** One model as `foreman ladder --json` lists it. */
export const ModelEntry = S.Struct({
  model: S.String,
  harness: S.String,
  provider: S.String,
  retired: S.Boolean,
});
export type ModelEntry = typeof ModelEntry.Type;

/** One reviewer as `foreman reviewers --json` prints it. */
export const ReviewerJson = S.Struct({
  name: S.String,
  model: S.String,
  harness: S.String,
  thinking: S.NullOr(S.String),
  provider: S.NullOr(S.String),
  args: S.Array(S.String),
});
export type ReviewerJson = typeof ReviewerJson.Type;

/** `foreman ladder --json`: rungs, models and reviewers in one read. */
export const LadderDocument = S.Struct({
  rungs: S.Array(RungStatus),
  models: S.Array(ModelEntry),
  reviewers: S.Array(ReviewerJson),
});
export type LadderDocument = typeof LadderDocument.Type;

/** Result of adding or moving a rung. */
export const LadderPlaced = S.Struct({
  rung: S.String,
  place: RungPlace,
});
export type LadderPlaced = typeof LadderPlaced.Type;

/** Result of putting a rung in a numbered level. */
export const LadderLeveled = S.Struct({
  rung: S.String,
  level: S.Int,
});
export type LadderLeveled = typeof LadderLeveled.Type;

/** Result of setting a rung's thinking level. */
export const LadderThinkingResult = S.Struct({
  rung: S.String,
  thinking: S.OptionFromNullOr(S.String),
});
export type LadderThinkingResult = typeof LadderThinkingResult.Type;

/** Result of setting a reviewer's thinking level. */
export const ReviewerThinkingResult = S.Struct({
  name: S.String,
  thinking: S.String,
});
export type ReviewerThinkingResult = typeof ReviewerThinkingResult.Type;
