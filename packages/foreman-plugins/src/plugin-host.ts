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
 * - A reload stages the new generation beside the running one. Its provisions
 *   and views wait in the staged entry; it replaces the running generation
 *   only once it activated, and a generation that fails to load leaves the
 *   running one untouched, with the error in `status`.
 *
 * Not here yet (own task): stale-module classification, last-good copies,
 * cycle reports, kv persistence, engine ranges.
 */
import {
  Cause,
  Effect,
  Exit,
  Option,
  Queue,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import type { PluginPhase, PluginStatus } from "foreman/plugin-status";
import { service, type Service } from "trellis";
import type { CanvasCommand } from "./contract.ts";
import type { Slot, ViewSpec } from "./views.ts";

/**
 * A service a plugin may provide and another may inject. It is trellis's, so
 * the plugins of this host and those of a trellis program name one key.
 */
export type PluginService<S> = Service<S>;
export const pluginService = service;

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
  /**
   * Offer a command, an action the operator may run by name (the command
   * palette lists them), until the calling scope closes. A reload of the
   * plugin replaces its commands at the commit, like its views.
   */
  readonly command: (spec: CommandSpec) => Effect.Effect<void, never, Scope.Scope>;
  /** Every command the active plugins offer, at once and at each change. */
  readonly commands: Stream.Stream<ReadonlyArray<RegisteredCommand>>;
}

/** A command a plugin offers: a name for its `id` within the plugin, a title to show, and what it does. */
export interface CommandSpec {
  readonly id: string;
  readonly title: string;
  /** What it does; it may answer a canvas Command for the client that ran it (fly to the terminal it opened). */
  readonly run: Effect.Effect<Option.Option<CanvasCommand>>;
}

/** One command an active plugin offers. */
export interface RegisteredCommand extends CommandSpec {
  readonly plugin: string;
}

/** One view a plugin shows. A client mounts it once per connection. */
export interface RegisteredView {
  readonly plugin: string;
  readonly generation: number;
  readonly name: string;
  readonly slot: Slot;
  readonly spec: ViewSpec;
}

export type { PluginPhase, PluginStatus };

export interface PluginHost {
  /**
   * Load a plugin. A new id waits for its services like any plugin. A loaded
   * id is a reload: the new generation activates beside the running one and
   * replaces it only once it did; on failure the running generation stays and
   * `status` carries the error. The dependents of a service the old generation
   * provided restart when the new one takes over.
   */
  readonly load: (definition: PluginDefinition<any>) => Effect.Effect<void>;
  /** Deactivate a plugin and forget it. */
  readonly unload: (id: string) => Effect.Effect<void>;
  /**
   * Record that a plugin's code could not be turned into a definition (it did
   * not import, or its export is not a plugin). A running generation stays.
   */
  readonly reportLoadFailure: (id: string, detail: string) => Effect.Effect<void>;
  /** The views of the plugins that are active, at once and at each change. */
  readonly views: SubscriptionRef.SubscriptionRef<ReadonlyArray<RegisteredView>>;
  /** The commands of the plugins that are active, at once and at each change. */
  readonly commands: SubscriptionRef.SubscriptionRef<ReadonlyArray<RegisteredCommand>>;
  readonly status: Effect.Effect<ReadonlyArray<PluginStatus>>;
}

interface Entry {
  readonly definition: PluginDefinition<any>;
  readonly generation: number;
  phase: PluginPhase;
  scope: Scope.Closeable | undefined;
  /**
   * A staged generation runs beside the committed one: what it provides and
   * shows waits here until it commits.
   */
  staged: boolean;
  readonly heldServices: Map<string, unknown>;
  readonly heldViews: Array<RegisteredView>;
  readonly heldCommands: Array<RegisteredCommand>;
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
  /** The committed generation of each plugin. */
  const entries = new Map<string, Entry>();
  /** A generation being staged beside the committed one, by plugin id. */
  const staging = new Map<string, Entry>();
  const loadErrors = new Map<string, string>();
  const services = new Map<string, Slotted>();
  const generations = new Map<string, number>();
  const views = yield* SubscriptionRef.make<ReadonlyArray<RegisteredView>>([]);
  const commands = yield* SubscriptionRef.make<ReadonlyArray<RegisteredCommand>>([]);
  // One pending wake is enough: reconciling reads everything again.
  const wake = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);
  // Loads, reloads and unloads run one at a time, so a plugin has one stage.
  const loading = yield* Semaphore.make(1);

  const running = () => [...entries.values(), ...staging.values()];

  const dependentsOf = (key: string) =>
    running().filter(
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
      // A staged generation has published nothing: no service of it is held yet.
      const provided = entry.staged ? [] : providedBy(entry.definition.id);
      return Effect.forEach(provided, (key) => release(key), { discard: true }).pipe(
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
        // The committed generation of this plugin may hold the key a staged one provides.
        if (held !== undefined && !(entry.staged && held.owner === id))
          return Effect.die(
            new Error(`plugin '${id}' provided '${service.key}', which '${held.owner}' holds`),
          );
        if (entry.staged)
          return Effect.acquireRelease(
            Effect.sync(() => void entry.heldServices.set(service.key, value)),
            () =>
              entry.staged
                ? Effect.sync(() => void entry.heldServices.delete(service.key))
                : services.get(service.key)?.owner === id
                  ? release(service.key)
                  : Effect.void,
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
          entry.staged
            ? Effect.sync(() => void entry.heldViews.push(view))
            : SubscriptionRef.update(views, (all) => [...all, view]),
          () =>
            entry.staged
              ? Effect.sync(() => {
                  const at = entry.heldViews.indexOf(view);
                  if (at >= 0) entry.heldViews.splice(at, 1);
                })
              : SubscriptionRef.update(views, (all) => all.filter((one) => one !== view)),
        );
      },
      command: (spec) => {
        const command: RegisteredCommand = { plugin: id, ...spec };
        return Effect.acquireRelease(
          entry.staged
            ? Effect.sync(() => void entry.heldCommands.push(command))
            : SubscriptionRef.update(commands, (all) => [...all, command]),
          () =>
            entry.staged
              ? Effect.sync(() => {
                  const at = entry.heldCommands.indexOf(command);
                  if (at >= 0) entry.heldCommands.splice(at, 1);
                })
              : SubscriptionRef.update(commands, (all) => all.filter((one) => one !== command)),
        );
      },
      commands: SubscriptionRef.changes(commands),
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
        (entry) => entry.phase === "waiting" && canActivate(entry.definition),
      );
      if (ready.length === 0) return;
      for (const entry of ready) yield* activate(entry);
    }
  });

  yield* Effect.forkScoped(Effect.forever(Queue.take(wake).pipe(Effect.andThen(reconcile))));

  yield* Effect.addFinalizer(() => Effect.forEach(running(), deactivate, { discard: true }));

  const makeEntry = (definition: PluginDefinition<any>, staged: boolean): Entry => {
    const generation = (generations.get(definition.id) ?? -1) + 1;
    generations.set(definition.id, generation);
    return {
      definition,
      generation,
      phase: "waiting",
      scope: undefined,
      staged,
      heldServices: new Map(),
      heldViews: [],
      heldCommands: [],
      bound: new Set(),
      error: undefined,
    };
  };

  /** The services `definition` injects that have no holder, each with the loaded plugin that declares it. */
  function missingServices(definition: PluginDefinition<any>) {
    return Object.values<PluginService<any>>(definition.inject ?? {})
      .filter((service) => !services.has(service.key))
      .map((service) => ({
        service: service.key,
        provider:
          [...entries.values()].find((entry) =>
            (entry.definition.provide ?? []).some((provided) => provided.key === service.key),
          )?.definition.id ?? null,
      }));
  }

  function canActivate(definition: PluginDefinition<any>) {
    return Object.values<PluginService<any>>(definition.inject ?? {}).every((service) =>
      services.has(service.key),
    );
  }

  /**
   * Make a staged generation the committed one. Its views replace the old
   * generation's in one update, so a client never sees neither or both. The
   * entry is swapped before the old one stops, so reconcile never revives the
   * old generation, and the staged provisions are published after it stops, so
   * a service never has two holders.
   */
  const commit = (old: Entry, next: Entry) =>
    Effect.gen(function* () {
      const { id } = next.definition;
      yield* SubscriptionRef.update(views, (all) => [
        ...all.filter((view) => view.plugin !== id),
        ...next.heldViews,
      ]);
      yield* SubscriptionRef.update(commands, (all) => [
        ...all.filter((command) => command.plugin !== id),
        ...next.heldCommands,
      ]);
      entries.set(id, next);
      next.staged = false;
      yield* deactivate(old);
      for (const [key, value] of next.heldServices) services.set(key, { owner: id, value });
      next.heldServices.clear();
      next.heldViews.length = 0;
      next.heldCommands.length = 0;
      loadErrors.delete(id);
      yield* signal;
    });

  /** Run a new generation beside the committed one; commit it only if it activated. */
  const reload = (old: Entry, definition: PluginDefinition<any>) =>
    Effect.gen(function* () {
      const { id } = definition;
      if (!canActivate(definition)) {
        // Nothing to stage against: it must wait for its services like a fresh
        // load, so it replaces the old generation now.
        const next = makeEntry(definition, false);
        entries.set(id, next);
        loadErrors.delete(id);
        yield* deactivate(old);
        return yield* signal;
      }
      const next = makeEntry(definition, true);
      staging.set(id, next);
      yield* activate(next);
      staging.delete(id);
      if (next.phase === "active") return yield* commit(old, next);
      const detail =
        next.error ?? "a service it needs was withdrawn while it loaded, so it did not take";
      loadErrors.set(id, detail);
      yield* Effect.logError(
        `plugin '${id}' did not replace generation ${old.generation}: ${detail}`,
      );
    });

  const host: PluginHost = {
    views,
    commands,
    load: (definition) =>
      loading.withPermits(1)(
        Effect.suspend(() => {
          const old = entries.get(definition.id);
          if (old === undefined) {
            entries.set(definition.id, makeEntry(definition, false));
            loadErrors.delete(definition.id);
            return signal;
          }
          return reload(old, definition);
        }),
      ),
    unload: (id) =>
      loading.withPermits(1)(
        Effect.suspend(() => {
          const old = entries.get(id);
          entries.delete(id);
          loadErrors.delete(id);
          return old === undefined ? Effect.void : deactivate(old);
        }),
      ),
    reportLoadFailure: (id, detail) =>
      Effect.sync(() => void loadErrors.set(id, detail)).pipe(
        Effect.andThen(Effect.logError(`plugin '${id}' did not load: ${detail}`)),
      ),
    status: Effect.sync(() => {
      const rows: Array<PluginStatus> = [...entries.values()].map((entry) => ({
        id: entry.definition.id,
        generation: entry.generation,
        phase: entry.phase,
        error: entry.error ?? null,
        loadError: loadErrors.get(entry.definition.id) ?? null,
        waitingFor: entry.phase === "waiting" ? missingServices(entry.definition) : [],
      }));
      for (const [id, loadError] of loadErrors)
        if (!entries.has(id))
          rows.push({
            id,
            generation: null,
            phase: "failed",
            error: null,
            loadError,
            waitingFor: [],
          });
      return rows;
    }),
  };
  return host;
});

/** What a plugin module's default export must be; the module's own checks stop here. */
export const PluginDefinitionSchema = Schema.declare(
  (input: unknown): input is PluginDefinition<any> =>
    typeof input === "object" &&
    input !== null &&
    "id" in input &&
    typeof input.id === "string" &&
    "activate" in input &&
    typeof input.activate === "function",
);

const describe = (cause: Cause.Cause<unknown>): string => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause)) ?? Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

/** A plugin module: what `import()` of its entry file must give. */
export const PluginModule = Schema.Struct({ default: PluginDefinitionSchema });
