/**
 * The panels the top bar opens. A panel that docks in an edge list only while
 * it is open is listed here with its open state, which the panel, its button
 * and any palette command share. The top bar draws one button per panel, in
 * the order of their keys, inside its own flow, so the buttons wrap with the
 * bar instead of taking width from it. `top-bar` provides `Panels`, so a
 * plugin that lists a panel waits while no top bar is loaded.
 */
import { Effect, Scope, SubscriptionRef } from "effect";
import { pluginService } from "../../src/plugin-host.ts";

/** One panel the top bar opens. */
export interface Panel {
  /** Unique among the panels: the plugin's id. */
  readonly key: string;
  readonly label: string;
  /** Whether the panel is open; its button flips it. */
  readonly open: SubscriptionRef.SubscriptionRef<boolean>;
}

export interface PanelBoard {
  /** Lists `panel` until the calling scope closes. */
  readonly list: (panel: Panel) => Effect.Effect<void, never, Scope.Scope>;
}

export const Panels = pluginService<PanelBoard>("top-bar/Panels");

/** A board and the panels on it, ordered by key. */
export const makePanelBoard = Effect.gen(function* () {
  const panels = yield* SubscriptionRef.make<ReadonlyArray<Panel>>([]);
  const board: PanelBoard = {
    list: (panel) =>
      Effect.acquireRelease(
        SubscriptionRef.update(panels, (all) =>
          [...all, panel].sort((a, b) => a.key.localeCompare(b.key)),
        ),
        () => SubscriptionRef.update(panels, (all) => all.filter((one) => one !== panel)),
      ),
  };
  return { board, panels };
});
