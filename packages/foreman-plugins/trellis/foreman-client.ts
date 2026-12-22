/**
 * Foreman's connection, for a program that runs plugins on trellis: the same
 * services the plugin host's `foreman-client` provides, for as long as
 * `foreman serve` answers. `FOREMAN_SERVE_URL` names another serve.
 */
import { Config, Effect } from "effect";
import { definePlugin, provide } from "trellis";
import {
  DEFAULT_SERVE_URL,
  Factory,
  Fleet,
  FleetEvents,
  FleetPolicy,
  keepConnected,
  Production,
  TaskActions,
  TaskGraphs,
} from "../src/foreman-client.ts";

const ServeUrl = Config.String("FOREMAN_SERVE_URL").pipe(Config.withDefault(DEFAULT_SERVE_URL));

export default definePlugin({
  id: "foreman-client",
  provide: [Factory, TaskGraphs, FleetEvents, FleetPolicy, Production, TaskActions, Fleet],
  activate: () =>
    Effect.gen(function* () {
      const url = yield* ServeUrl;
      yield* keepConnected({ url }, (connection) =>
        Effect.all(
          [
            provide(Factory, connection.factory),
            provide(TaskGraphs, connection.graph),
            provide(FleetEvents, connection.events),
            provide(FleetPolicy, connection.policy),
            provide(Production, connection.production),
            provide(TaskActions, connection.actions),
            provide(Fleet, connection.fleet),
          ],
          { discard: true },
        ),
      ).pipe(Effect.forkScoped);
    }),
});
