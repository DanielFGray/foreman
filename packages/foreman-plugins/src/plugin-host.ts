/**
 * The plugin host core: loads plugins, gives each one a scope, and keeps the
 * service graph honest (`packages/foreman/docs/design/plugins.md`). It follows
 * amux's plugin host (`packages/amux/src/plugin/host.ts`) and the Cordis model:
 *
 * - A contribution (a provided service, a view) is a finalizer in the plugin's
 *   scope, so closing the scope reverts it.
 * - A plugin activates when every service it injects has a provider, and
 *   deactivates when one is withdrawn, even while its provider stays loaded.
 * - A dependent tears down before the service it holds goes away, so it
 *   finishes while that service is still readable.
 * - Failure is a state: a plugin whose activation fails stays failed with its
 *   error until it is loaded again.
 *
 * Not here yet (own task): reload staged beside the running generation, cycle
 * reports, kv persistence, engine ranges.
 */
import { Cause, Effect, Exit, Option, Queue, Scope, SubscriptionRef } from "effect";
import type { Slot, ViewSpec } from "./views.ts";

/** A service a plugin may provide and another may inject. `S` is its value. */
export interface PluginService<S> {
  readonly key: string;
  readonly _service?: (_: never) => S;
}

export const pluginService = <S>(key: string): PluginService<S> => ({ key });

type Injects = Readonly<Record<string, PluginService<any>>>;
type Injected<I extends Injects> = { readonly [K in keyof I]: ServiceOf<I[K]> };
type ServiceOf<T> = T extends PluginService<infer S> ? S : never;

/** What a plugin hands the host: its declarations, and how it activates. */
export interface PluginDefinition<I extends Injects = Injects> {
  readonly id: string;
  /** Services it needs, by the name `activate` reads them under. */
  readonly inject?: I;
  /** Services it may provide. Providing one not declared here is a defect. */
  readonly provide?: ReadonlyArray<PluginService<any>>;
  /**
   * Runs in the plugin's scope, so every finalizer it adds runs when the
   * plugin deactivates. It returns once the plugin is set up; long-running
   * work goes in a fiber forked into that scope.
   */
  readonly activate: (
    context: PluginContext,
    injected: Injected<I>,
  ) => Effect.Effect<void, unknown, Scope.Scope>;
}

/** Keeps the type of `inject` flowing into `activate`. */
export const definePlugin = <const I extends Injects = {}>(
  definition: PluginDefinition<I>,
): PluginDefinition<any> => definition;

export interface PluginContext {
  readonly id: string;
  /**
   * Provide a service until the calling scope closes. Run it in a scope of
   * its own to withdraw the service while the plugin stays loaded.
   */
  readonly provide: <S>(key: PluginService<S>, value: S) => Effect.Effect<void, never, Scope.Scope>;
  /** Show a view in a slot until the calling scope closes. */
  readonly view: (spec: ViewSpec) => Effect.Effect<void, never, Scope.Scope>;
}

/** One view a plugin shows. A client mounts it once per connection. */
export interface RegisteredView {
  readonly plugin: string;
  readonly generation: number;
  readonly name: string;
  readonly slot: Slot;
  readonly spec: ViewSpec;
}

export type PluginPhase = "waiting" | "starting" | "active" | "failed";

export interface PluginStatus {
  readonly id: string;
  readonly generation: number;
  readonly phase: PluginPhase;
  /** The activation error of a failed plugin. */
  readonly error: string | undefined;
}

export interface PluginHost {
  /** Add a plugin, replacing no one: a second load of an id is a defect. */
  readonly load: (definition: PluginDefinition<any>) => Effect.Effect<void>;
  /** The views of the plugins that are active, at once and at each change. */
  readonly views: SubscriptionRef.SubscriptionRef<ReadonlyArray<RegisteredView>>;
  readonly status: Effect.Effect<ReadonlyArray<PluginStatus>>;
}

interface Entry {
  readonly definition: PluginDefinition<any>;
  readonly generation: number;
  phase: PluginPhase;
  scope: Scope.Closeable | undefined;
  /** The service keys this run read: what it depends on while it is active. */
  bound: ReadonlySet<string>;
  error: string | undefined;
}

interface Slotted {
  readonly owner: string;
  readonly value: unknown;
}

/**
 * Start a host. Plugins deactivate, dependents first, when the host's scope
 * closes.
 */
export const makePluginHost = Effect.gen(function* () {
  const entries = new Map<string, Entry>();
  const services = new Map<string, Slotted>();
  const views = yield* SubscriptionRef.make<ReadonlyArray<RegisteredView>>([]);
  // One pending wake is enough: reconciling reads everything again.
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

  const dependentsOf = (key: string) =>
    [...entries.values()].filter(
      (entry) => (entry.phase === "starting" || entry.phase === "active") && entry.bound.has(key),
    );

  const providedBy = (id: string) =>
    [...services].filter(([, slot]) => slot.owner === id).map(([key]) => key);

  /**
   * Stop a plugin and everything that holds a service of it, dependents first.
   * The phase flips before anything awaits, so a second call finds it stopped.
   */
  const deactivate = (entry: Entry): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (entry.phase !== "starting" && entry.phase !== "active") return Effect.void;
      entry.phase = "waiting";
      const scope = entry.scope;
      entry.scope = undefined;
      return Effect.forEach(providedBy(entry.definition.id), (key) => release(key), {
        discard: true,
      }).pipe(
        Effect.andThen(scope === undefined ? Effect.void : Scope.close(scope, Exit.void)),
        Effect.andThen(signal),
      );
    });

  /** A service goes away: its dependents stop first, then the slot clears. */
  const release = (key: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(dependentsOf(key), deactivate, { discard: true }).pipe(
        Effect.andThen(Effect.sync(() => services.delete(key))),
        Effect.andThen(signal),
      ),
    );

  const contextFor = (entry: Entry): PluginContext => {
    const { id } = entry.definition;
    const declared = new Set((entry.definition.provide ?? []).map((service) => service.key));
    return {
      id,
      provide: (service, value) => {
        if (!declared.has(service.key))
          return Effect.die(
            new Error(`plugin '${id}' provided '${service.key}', which it does not declare`),
          );
        const held = services.get(service.key);
        if (held !== undefined)
          return Effect.die(
            new Error(`plugin '${id}' provided '${service.key}', which '${held.owner}' holds`),
          );
        return Effect.acquireRelease(
          Effect.sync(() => services.set(service.key, { owner: id, value })).pipe(
            Effect.andThen(signal),
          ),
          () => (services.get(service.key)?.owner === id ? release(service.key) : Effect.void),
        );
      },
      view: (spec) => {
        const view: RegisteredView = {
          plugin: id,
          generation: entry.generation,
          name: spec.name,
          slot: spec.slot,
          spec,
        };
        return Effect.acquireRelease(
          SubscriptionRef.update(views, (all) => [...all, view]),
          () => SubscriptionRef.update(views, (all) => all.filter((one) => one !== view)),
        );
      },
    };
  };

  const activate = (entry: Entry) =>
    Effect.gen(function* () {
      const { definition } = entry;
      const inject = Object.entries<PluginService<any>>(definition.inject ?? {});
      const scope = Scope.makeUnsafe();
      entry.scope = scope;
      entry.phase = "starting";
      entry.bound = new Set(inject.map(([, service]) => service.key));
      const injected = Object.fromEntries(
        inject.map(([name, service]) => [name, services.get(service.key)?.value]),
      );
      const exit = yield* definition
        .activate(contextFor(entry), injected)
        .pipe(Effect.provideService(Scope.Scope, scope), Effect.exit);
      if (Exit.isFailure(exit)) {
        yield* Scope.close(scope, Exit.void);
        // A provider that left during activation already stopped this run.
        if (entry.scope === scope) {
          entry.scope = undefined;
          entry.phase = "failed";
          entry.error = describe(exit.cause);
          yield* Effect.logError(`plugin '${definition.id}' failed to activate: ${entry.error}`);
        }
        return;
      }
      if (entry.scope !== scope) {
        // Stopped while it started: the stopper closed nothing it had not made yet.
        yield* Scope.close(scope, Exit.void);
        return;
      }
      entry.phase = "active";
    });

  /** Activate every waiting plugin whose services all have a provider. */
  const reconcile = Effect.gen(function* () {
    for (;;) {
      const ready = [...entries.values()].filter(
        (entry) =>
          entry.phase === "waiting" &&
          Object.values<PluginService<any>>(entry.definition.inject ?? {}).every((service) =>
            services.has(service.key),
          ),
      );
      if (ready.length === 0) return;
      for (const entry of ready) yield* activate(entry);
    }
  });

  yield* Effect.forkScoped(Effect.forever(Queue.take(wake).pipe(Effect.andThen(reconcile))));

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...entries.values()], deactivate, { discard: true }),
  );

  const generations = new Map<string, number>();

  const host: PluginHost = {
    views,
    load: (definition) =>
      Effect.suspend(() => {
        if (entries.has(definition.id))
          return Effect.die(new Error(`plugin '${definition.id}' is already loaded`));
        const generation = (generations.get(definition.id) ?? -1) + 1;
        generations.set(definition.id, generation);
        entries.set(definition.id, {
          definition,
          generation,
          phase: "waiting",
          scope: undefined,
          bound: new Set(),
          error: undefined,
        });
        return signal;
      }),
    status: Effect.sync(() =>
      [...entries.values()].map((entry) => ({
        id: entry.definition.id,
        generation: entry.generation,
        phase: entry.phase,
        error: entry.error,
      })),
    ),
  };
  return host;
});

const describe = (cause: Cause.Cause<unknown>): string => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause)) ?? Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};
