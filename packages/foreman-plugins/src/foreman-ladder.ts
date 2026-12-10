/**
 * Foreman's ladder and reviewers as a service: the plugin that gives other
 * plugins a `LadderEditor` over foreman's own `LadderBoard`
 * (`packages/foreman/docs/design/plugins.md`, "Foreman as services").
 *
 * The plugin host builds foreman's services in its own process, as a one-shot
 * `foreman ladder` command does. Every write goes through the verbs of
 * `foreman ladder` and `foreman reviewers`, which validate the whole ladder,
 * so no plugin opens the task store.
 */
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { LadderBoard } from "foreman/ladder-board";
import { store } from "tasks";
import { definePlugin, pluginService } from "./plugin-host.ts";

/** The ladder board: the ladder and reviewers to read, and the verbs that edit them. */
export const LadderEditor = pluginService<LadderBoard["Service"]>("foreman/LadderEditor");

/** The plugin over the operator's task store, as `foreman` runs. */
export const foremanLadder = () => ladderOver(LadderBoard.layerOn(store));

/** The plugin over a task store of the caller's (a test, a preview). */
export const foremanLadderOn = (sql: Layer.Layer<SqlClient.SqlClient, unknown>) =>
  ladderOver(LadderBoard.layerOn(sql));

const ladderOver = (board: Layer.Layer<LadderBoard, unknown>) =>
  definePlugin({
    id: "foreman-ladder",
    provide: [LadderEditor],
    activate: (context) =>
      Layer.build(board).pipe(
        Effect.map((built) => Context.get(built, LadderBoard)),
        Effect.flatMap((service) => context.provide(LadderEditor, service)),
      ),
  });
