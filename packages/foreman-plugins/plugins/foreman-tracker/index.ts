/**
 * foreman-tracker: foreman's tasks as the `Tracker` service, over foreman's own
 * `TaskBoard` (`packages/foreman/docs/design/plugins.md`, "Foreman as services").
 *
 * It builds foreman's services in the program that runs the plugins, as a
 * one-shot `foreman` command does. Plugins list, create, edit and move tasks,
 * and dispatch one, through that board: every write goes through foreman's
 * Records and Tracker layers, which route by project to the project's own
 * tracker, and a dispatch is the verb `foreman dispatch` runs, so the policy
 * answers it. No plugin reads the task store or runs a tracker's CLI.
 */
import { Context, Effect, Layer } from "effect";
import { HcFleet } from "foreman/hc";
import { Logins } from "foreman/logins";
import { Quota } from "foreman/quota";
import { TaskBoard } from "foreman/task-board";
import { store } from "tasks";
import { definePlugin, provide } from "trellis";
import { Tracker } from "../../src/boards.ts";

/** Hc, the providers' own quota endpoints and this machine's logins, as `foreman` runs. */
const board = TaskBoard.layerOn(HcFleet, Quota.Default, store, Logins.layer);

export default definePlugin({
  id: "foreman-tracker",
  provide: [Tracker],
  activate: () =>
    Layer.build(board).pipe(
      Effect.flatMap((built) => provide(Tracker, Context.get(built, TaskBoard))),
    ),
});
