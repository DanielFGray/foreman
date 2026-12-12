/**
 * Foreman's tasks as a service: the plugin that gives other plugins a
 * `Tracker` over foreman's own `ProjectTracker`
 * (`packages/foreman/docs/design/plugins.md`, "Foreman as services").
 *
 * The plugin host builds foreman's services in its own process, as a one-shot
 * `foreman` command does, and hands plugins the task board (`foreman/task-board`).
 * Plugins list, create, edit and move tasks, and dispatch one, through that
 * board: every write goes through foreman's Records and Tracker layers, which
 * route by project to the project's own tracker, and a dispatch is the verb
 * `foreman dispatch` runs, so the policy answers it. No plugin reads `~/.tasks`
 * or runs a tracker's CLI.
 */
import { Context, Effect, Layer } from "effect";
import type { Fleet } from "foreman/fleet";
import { HcFleet } from "foreman/hc";
import { Logins } from "foreman/logins";
import { Quota } from "foreman/quota";
import { TaskBoard } from "foreman/task-board";
import { SqlClient } from "effect/sql";
import { store } from "tasks";
import { definePlugin, pluginService } from "./plugin-host.ts";

/** The task board: what a project's tracker supports, its tasks, the writes, and dispatch. */
export const Tracker = pluginService<TaskBoard["Service"]>("foreman/Tracker");

/** The plugin over hc, the providers' own quota endpoints and this machine's logins, as `foreman` runs. */
export const foremanTracker = () =>
  trackerOver(TaskBoard.layerOn(HcFleet, Quota.Default, store, Logins.layer));

/**
 * The plugin over a fleet, a quota and logins of the caller's, for a host that
 * must start no agent and ask no provider or harness (a test, a preview).
 */
export const foremanTrackerOn = (
  fleet: Layer.Layer<Fleet>,
  quota: Layer.Layer<Quota>,
  sql: Layer.Layer<SqlClient.SqlClient, unknown>,
  logins: Layer.Layer<Logins>,
) => trackerOver(TaskBoard.layerOn(fleet, quota, sql, logins));

const trackerOver = (board: Layer.Layer<TaskBoard, unknown>) =>
  definePlugin({
    id: "foreman-tracker",
    provide: [Tracker],
    activate: (context) =>
      Layer.build(board).pipe(
        Effect.map((built) => Context.get(built, TaskBoard)),
        Effect.flatMap((service) => context.provide(Tracker, service)),
      ),
  });
