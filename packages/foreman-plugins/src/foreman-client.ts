/**
 * Foreman as a service: the plugin that owns the plugin host's connection to
 * `foreman serve`'s UI contract (`packages/foreman/docs/design/plugins.md`,
 * "Foreman as services").
 *
 * While the connection is up, the `Factory` service holds a stream of foreman's
 * factory reading. When the connection drops the plugin withdraws the service,
 * so every plugin that injects it deactivates; it connects again with backoff
 * and provides the service again. The `TaskActions`, `FleetEvents` and other
 * services ride the same connection and lifetime. serve restarts after every foreman commit
 * that lands, so a drop is the ordinary case.
 */
import { BunSocket } from "@effect/platform-bun";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import type { FactoryView } from "foreman/factory-view";
import type { FleetEvent } from "foreman/fleet-events";
import type { Policy } from "foreman/policy";
import type { ProductionQuery, ProductionView } from "foreman/production-view";
import { type RowAction, TaskGraph, UiContract } from "foreman/ui-contract";
import { definePlugin, pluginService } from "./plugin-host.ts";

/** foreman serve's UI contract socket, as its default listener serves it. */
export const DEFAULT_SERVE_URL = "ws://127.0.0.1:7341/rpc";

/**
 * Foreman's factory reading: the latest value at once, then each change. The
 * stream stays open for as long as the service is provided.
 */
export const Factory = pluginService<Stream.Stream<FactoryView>>("foreman/Factory");

export const Graph = TaskGraph.successSchema.success;
export const TaskGraphs =
  pluginService<Stream.Stream<typeof Graph.Type, string>>("foreman/TaskGraphs");

/**
 * What happened in the fleet (the contract's `Events`): each subscription
 * gets the newest events at once, oldest first, then every later one. The
 * failure is its reason in words.
 */
export const FleetEvents = pluginService<Stream.Stream<FleetEvent, string>>("foreman/FleetEvents");

/**
 * The policy the dispatcher decides from (the `policy` of the contract's
 * `Readings`): the latest at once, then each change. Read-only; the `Fleet`
 * service holds the verbs that write it.
 */
export const FleetPolicy = pluginService<Stream.Stream<Policy, string>>("foreman/FleetPolicy");

/** Asks `foreman serve` for the production reading under a query; the failure is its reason in words. */
export type AskProduction = (query: ProductionQuery) => Effect.Effect<ProductionView, string>;

/**
 * The `Production` call of serve's UI contract, for as long as the connection
 * holds: what the closed runs and the landed tasks of a range turned out.
 */
export const Production = pluginService<AskProduction>("foreman/Production");

/** A row action did not run: foreman refused it, failed it, or did not answer. */
export class TaskActionFailed extends Schema.TaggedError<TaskActionFailed>()("TaskActionFailed", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/**
 * Foreman's row actions: `run(id, action)` sends the contract's `TaskAction`
 * for task `id`, the call the herdr floor's action chips send.
 */
export interface TaskActionRunner {
  readonly run: (id: string, action: RowAction) => Effect.Effect<void, TaskActionFailed>;
}

export const TaskActions = pluginService<TaskActionRunner>("foreman/TaskActions");

/**
 * The policy verbs the operator's own click may send: pause or resume the
 * whole fleet, and set how many agents run at once. A plugin calls them only
 * from an explicit action.
 */
export interface FleetControl {
  readonly pause: Effect.Effect<void, TaskActionFailed>;
  readonly resume: Effect.Effect<void, TaskActionFailed>;
  readonly drain: Effect.Effect<void, TaskActionFailed>;
  readonly setSlots: (count: number) => Effect.Effect<void, TaskActionFailed>;
}

export const Fleet = pluginService<FleetControl>("foreman/Fleet");

/** What a connection to serve gives plugins while it holds. */
interface Connection {
  readonly graph: Stream.Stream<typeof Graph.Type, string>;
  readonly factory: Stream.Stream<FactoryView>;
  readonly events: Stream.Stream<FleetEvent, string>;
  readonly policy: Stream.Stream<Policy, string>;
  readonly production: AskProduction;
  readonly actions: TaskActionRunner;
  readonly fleet: FleetControl;
}

export interface ForemanClientOptions {
  readonly url?: string;
  /** Wait before the first reconnect, doubling to `maxBackoff`. */
  readonly backoff?: Duration.Input;
  readonly maxBackoff?: Duration.Input;
}

export const foremanClient = (options: ForemanClientOptions = {}) =>
  definePlugin({
    id: "foreman-client",
    provide: [Factory, TaskGraphs, FleetEvents, FleetPolicy, Production, TaskActions, Fleet],
    activate: (context) =>
      keepConnected(options, (connection) =>
        context
          .provide(Factory, connection.factory)
          .pipe(
            Effect.andThen(context.provide(TaskGraphs, connection.graph)),
            Effect.andThen(context.provide(FleetEvents, connection.events)),
            Effect.andThen(context.provide(FleetPolicy, connection.policy)),
            Effect.andThen(context.provide(Production, connection.production)),
            Effect.andThen(context.provide(TaskActions, connection.actions)),
            Effect.andThen(context.provide(Fleet, connection.fleet)),
          ),
      ).pipe(Effect.forkScoped, Effect.asVoid),
  });

/**
 * Connect, serve `use` with the factory reading while the connection holds,
 * and connect again when it drops. The backoff resets after a connection that
 * delivered a reading.
 */
export const keepConnected = <R>(
  options: ForemanClientOptions,
  use: (connection: Connection) => Effect.Effect<void, never, R | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const first = Duration.fromInputUnsafe(options.backoff ?? "500 millis");
    const cap = Duration.fromInputUnsafe(options.maxBackoff ?? "10 seconds");
    let delay = first;
    for (;;) {
      const served = yield* connectOnce(options.url ?? DEFAULT_SERVE_URL, use);
      delay = served ? first : delay;
      yield* Effect.logInfo(
        `foreman serve is not reachable; retrying in ${Duration.format(delay)}`,
      );
      yield* Effect.sleep(delay);
      delay = Duration.min(Duration.times(delay, 2), cap);
    }
  });

/**
 * One connection. Returns when it ends: true when it delivered a reading
 * first. The reading is a `SubscriptionRef` fed by the one upstream stream, so
 * every consumer shares it and the upstream failing is the drop signal.
 */
const connectOnce = <R>(
  url: string,
  use: (connection: Connection) => Effect.Effect<void, never, R | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(UiContract);
    const ready = yield* Deferred.make<FactoryView>();
    const latest = yield* SubscriptionRef.make<FactoryView | undefined>(undefined);
    const upstream = client
      .Factory()
      .pipe(
        Stream.runForEach((view) =>
          SubscriptionRef.set(latest, view).pipe(Effect.andThen(Deferred.succeed(ready, view))),
        ),
      );
    // The upstream ending, by failure or otherwise, is the connection dropping.
    const dropped = yield* Effect.forkScoped(Effect.exit(upstream));
    yield* Effect.raceFirst(Deferred.await(ready), Fiber.await(dropped));
    if (!(yield* Deferred.isDone(ready))) return false;
    const stream = SubscriptionRef.changes(latest).pipe(
      Stream.filter((view): view is FactoryView => view !== undefined),
    );
    // The service is provided in a scope that ends with the connection.
    yield* Effect.raceFirst(
      Effect.scoped(
        use({
          factory: stream,
          graph: client.TaskGraph({ projects: [] }).pipe(Stream.mapError((error) => error.message)),
          events: client.Events().pipe(Stream.mapError((error) => error.message)),
          policy: client.Readings().pipe(
            Stream.map((reading) => reading.policy),
            Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
            Stream.mapError((error) => (error instanceof Error ? error.message : String(error))),
          ),
          production: (query) =>
            client
              .Production(query)
              .pipe(
                Effect.mapError((error) =>
                  error instanceof Error ? error.message : String(error),
                ),
              ),
          fleet: {
            pause: client
              .PolicyPause({ project: Option.none() })
              .pipe(Effect.asVoid, Effect.mapError(failed)),
            resume: client
              .PolicyResume({ project: Option.none() })
              .pipe(Effect.asVoid, Effect.mapError(failed)),
            drain: client.PolicyDrain({}).pipe(Effect.asVoid, Effect.mapError(failed)),
            setSlots: (count) =>
              client.PolicySlots({ count }).pipe(Effect.asVoid, Effect.mapError(failed)),
          },
          actions: {
            run: (id, action) =>
              client
                .TaskAction({ id, action })
                .pipe(Effect.mapError((error) => new TaskActionFailed({ detail: error.message }))),
          },
        }).pipe(Effect.andThen(Effect.never)),
      ),
      Fiber.await(dropped),
    );
    return true;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerWebSocket(url)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
    // A socket that cannot open is a failed attempt like a drop.
    Effect.catchCause(() => Effect.succeed(false)),
  );

const failed = (error: { readonly message?: string }) =>
  new TaskActionFailed({ detail: error.message ?? JSON.stringify(error) });
