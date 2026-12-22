/** What the floor's two halves agree on: the plugin in the program, and its page code. */
import { Effect, Schema as S } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { SlotView, StageStalls } from "foreman/factory-view";
import { FloorBlock, FloorToken, Rect } from "foreman/floor-view";

/** What one floor pane shows. */
export const Props = S.Struct({
  /** The project whose line it draws; the first one foreman knows when absent. */
  project: S.optionalKey(S.String),
});
export type Props = typeof Props.Type;

/** The props the layout holds for a pane; one made without any holds none. */
export const decodeProps = (props: unknown) =>
  props === undefined ? Effect.succeed<Props>({}) : S.decodeUnknownEffect(Props)(props);

const Point = S.Tuple([S.Finite, S.Finite]);

/** A project's line as the floor draws it, in the pipeline drawing's own units. */
export const Floor = S.Struct({
  project: S.String,
  region: Rect,
  blocks: S.Array(FloorBlock),
  /** The way between blocks; `back` runs against the flow. */
  wires: S.Array(S.Struct({ points: S.Array(Point), back: S.Boolean })),
  tasks: S.Array(
    S.Struct({
      ...FloorToken.fields,
      /** The block it stands at, or null for a blocked or landed task. */
      block: S.NullOr(S.String),
      /** The hc terminal of its live agent, or null. */
      terminal: S.NullOr(S.String),
    }),
  ),
  stalls: StageStalls,
  slots: S.Array(SlotView),
  /** Why the line cannot run, or its tracker does not answer; empty when all is well. */
  problems: S.Array(S.String),
});
export type Floor = typeof Floor.Type;
export type FloorTask = Floor["tasks"][number];

export const FloorState = S.Union([
  S.TaggedStruct("Shown", { floor: Floor, projects: S.Array(S.String) }),
  /** `wanted` is not registered with foreman, or nothing is. */
  S.TaggedStruct("NoProject", { wanted: S.NullOr(S.String), projects: S.Array(S.String) }),
  /** `foreman serve` does not answer now; the plugin asks again. */
  S.TaggedStruct("Lost", { reason: S.String }),
]);
export type FloorState = typeof FloorState.Type;

export const FloorApi = RpcGroup.make(
  /** One project's floor: now, then at each change. */
  Rpc.make("floor", { payload: Props, success: FloorState, stream: true }),
);
