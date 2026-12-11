/**
 * The heads-up view: what the window bar shows of the whole fleet, apart from
 * the floor's `Factory` value, so a bar in every space reads a few numbers
 * instead of every project's tokens. Schemas only; `hudOf` in `factory.ts`
 * builds the value from a reading.
 */
import { Schema as S } from "effect";
import { PowerMachine } from "./power-view.ts";
import { DispatcherStatus } from "./published-schema.ts";

export const HudView = S.Struct({
  /** The dispatcher's state, or null when no dispatcher made the reading. */
  dispatcher: S.NullOr(DispatcherStatus),
  /** Agents running now, against `slots`, as the factory counts them. */
  running: S.Int,
  slots: S.Int,
  /** How many of the factory's alerts there are: what foreman knows needs the operator. */
  alerts: S.Int,
  /**
   * The hc terminals of the tasks' live agents. A herdr agent that waits on
   * the operator counts as needing them only when it is none of these, as on
   * the floor (`needsYouOf` in `packages/foreman-herdr/factory/floor.js`).
   */
  taskTerminals: S.Array(S.String),
  /** Bytes of free RAM, or null when unread. */
  availableMemory: S.NullOr(S.Finite),
  /** The machine's RAM, pressure, load and CPU, or null when unread. */
  machine: S.NullOr(PowerMachine),
});
export type HudView = typeof HudView.Type;
