/**
 * foreman-ladder: foreman's ladder and reviewers as the `LadderEditor` service,
 * over foreman's own `LadderBoard` (`packages/foreman/docs/design/plugins.md`,
 * "Foreman as services").
 *
 * It builds foreman's services in the program that runs the plugins, as a
 * one-shot `foreman ladder` command does. Every write goes through the verbs of
 * `foreman ladder` and `foreman reviewers`, which validate the whole ladder, so
 * no plugin opens the task store.
 */
import { Context, Effect, Layer } from "effect";
import { LadderBoard } from "foreman/ladder-board";
import { Logins } from "foreman/logins";
import { store } from "tasks";
import { definePlugin, provide } from "trellis";
import { LadderEditor } from "../../src/boards.ts";

/** The operator's task store and this machine's logins, as `foreman` runs. */
const board = LadderBoard.layerOn(store, Logins.layer);

export default definePlugin({
  id: "foreman-ladder",
  provide: [LadderEditor],
  activate: () =>
    Layer.build(board).pipe(
      Effect.flatMap((built) => provide(LadderEditor, Context.get(built, LadderBoard))),
    ),
});
