/** Foreman's top bar as a panel of a program that runs plugins on trellis. */
import { Effect } from "effect";
import { definePlugin, provide } from "trellis";
import { panel, Panels } from "trellis/panels";
import { TopBar } from "../plugins/top-bar/index.ts";
import { makePanelBoard, Panels as PanelBoard } from "../plugins/top-bar/panels.ts";
import { Factory, Fleet } from "../src/foreman-client.ts";

export default definePlugin({
  id: "top-bar",
  inject: { factory: Factory, fleet: Fleet, shown: Panels },
  provide: [PanelBoard],
  activate: ({ factory, fleet, shown }) =>
    Effect.gen(function* () {
      const { board, panels } = yield* makePanelBoard;
      yield* shown.add(
        panel({ name: "bar", slot: "top", title: "Foreman" }, TopBar({ factory, fleet, panels })),
      );
      yield* provide(PanelBoard, board);
    }),
});
