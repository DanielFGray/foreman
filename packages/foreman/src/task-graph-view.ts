import { Schema as S } from "effect";
import { ItemType, Status } from "tasks/item";

export const TaskGraphNode = S.Struct({
  id: S.String,
  project: S.String,
  type: ItemType,
  title: S.String,
  status: Status,
  priority: S.Int,
  labels: S.Array(S.String),
  epic: S.NullOr(S.String),
  children: S.Record(Status, S.Int),
  blockedBy: S.Array(S.String),
  blocks: S.Array(S.String),
  /** One-based fleet position after project rotation. Null outside the dispatch queue. */
  dispatch: S.NullOr(S.Struct({ position: S.Int, score: S.Finite })),
});
export type TaskGraphNode = typeof TaskGraphNode.Type;
