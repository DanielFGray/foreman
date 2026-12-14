/**
 * A plugin host that serves the whole default HUD set (`DEFAULT_PLUGINS`)
 * over the fixed fleet of `hud-fixture.ts`, for screenshots and layout
 * checks that must look the same on every run.
 *
 * The kept plugins load as the real host loads them. The ones that reach out
 * of the process are replaced: `foreman-client` by a provider of the fixed
 * reading (no `foreman serve`), `agent-attention` by a fixed list of waiting
 * terminals (no hc, no desktop notification), and `foreman-tracker` and
 * `foreman-ladder` by the same plugins over a scratch task store
 * (`scratchWorld`, which also points every foreman path and the XDG folders
 * at a temporary folder, so nothing of the operator's is read or written).
 */
import { Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { scratchWorld } from "foreman/scratch-world";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { connectionAt } from "tasks";
import { Waiting } from "../../foreman-plugins/plugins/agent-attention/attention.ts";
import { DEFAULT_PLUGINS, definitionOf } from "../../foreman-plugins/src/configured.ts";
import {
  Factory,
  Fleet,
  FleetEvents,
  FleetPolicy,
  Production,
  TaskActionFailed,
  TaskActions,
  TaskGraphs,
} from "../../foreman-plugins/src/foreman-client.ts";
import { foremanLadderOn } from "../../foreman-plugins/src/foreman-ladder.ts";
import { foremanTrackerOn } from "../../foreman-plugins/src/foreman-tracker.ts";
import {
  definePlugin,
  makePluginHost,
  type PluginDefinition,
} from "../../foreman-plugins/src/plugin-host.ts";
import { pluginServer } from "../../foreman-plugins/src/server.ts";
import type { FactoryView } from "foreman/factory-view";
import { events, factory as hudFactory, policy, selectedTask, waiting } from "./hud-fixture.ts";

const refused = Effect.fail(new TaskActionFailed({ detail: "a fixed fleet takes no action" }));

/** foreman serve's services, over a fixed reading. Every verb is refused. */
const fixedForeman = (factory: FactoryView) =>
  definePlugin({
    id: "foreman-client",
    provide: [Factory, TaskGraphs, FleetEvents, FleetPolicy, Production, TaskActions, Fleet],
    activate: (context) =>
      context
        .provide(Factory, Stream.concat(Stream.make(factory), Stream.never))
        .pipe(
          Effect.andThen(context.provide(TaskGraphs, Stream.never)),
          Effect.andThen(
            context.provide(FleetEvents, Stream.concat(Stream.fromIterable(events), Stream.never)),
          ),
          Effect.andThen(
            context.provide(FleetPolicy, Stream.concat(Stream.make(policy), Stream.never)),
          ),
          Effect.andThen(
            context.provide(Production, () => Effect.fail("a fixed fleet has no runs")),
          ),
          Effect.andThen(context.provide(TaskActions, { run: () => refused })),
          Effect.andThen(
            context.provide(Fleet, { pause: refused, resume: refused, setSlots: () => refused }),
          ),
        ),
  });

/** The terminals that wait for the operator, fixed. */
const fixedAttention = definePlugin({
  id: "agent-attention",
  provide: [Waiting],
  activate: (context) =>
    context.provide(Waiting, Stream.concat(Stream.make(waiting(Date.now())), Stream.never)),
});

/**
 * Serves `plugins` (the HUD set by default) on 127.0.0.1:`port` over
 * `factory` (the HUD fixture's reading by default) until the scope closes;
 * the scratch world is removed with it.
 */
export const serveFixedHud = (
  port: number,
  factory: FactoryView = hudFactory,
  plugins: ReadonlyArray<string> = DEFAULT_PLUGINS,
) =>
  Effect.gen(function* () {
    const world = yield* Effect.acquireRelease(
      Effect.sync(() => scratchWorld("atlas")),
      (made) => Effect.sync(made.cleanup),
    );
    yield* seedLadder(world.tasksDb);
    const sql = connectionAt(world.tasksDb);
    yield* Effect.gen(function* () {
      const store = yield* SqlClient.SqlClient;
      yield* store`INSERT INTO items (id, project, type, title) VALUES (${selectedTask.key}, ${selectedTask.project}, 'task', ${selectedTask.label})`;
      yield* store`INSERT INTO logs (item_id, message) VALUES (${selectedTask.key}, ${"The review asks whether to wait for the server's ready message or open the connection immediately and retry. The caller needs a clear error when the server exits before it answers."})`;
    }).pipe(Effect.provide(sql));
    const replaced: Record<string, PluginDefinition<any>> = {
      "foreman-client": fixedForeman(factory),
      "agent-attention": fixedAttention,
      "foreman-tracker": foremanTrackerOn(idleFleet, noQuota, sql, testLoginsLayer),
      "foreman-ladder": foremanLadderOn(sql, testLoginsLayer),
    };
    const host = yield* makePluginHost;
    for (const name of plugins) {
      yield* host.load(replaced[name] ?? (yield* definitionOf(name, "ws://127.0.0.1:1/rpc")));
    }
    yield* Effect.forkScoped(Layer.launch(pluginServer(host, port)));
    return host;
  });
