import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber, SubscriptionRef } from "effect";
import { definePlugin, makePluginHost, pluginService, type PluginHost } from "./plugin-host.ts";
import { HANG_GUARD, until } from "foreman/test-wait";

const Thing = pluginService<{ open: boolean }>("test/Thing");
const Other = pluginService<string>("test/Other");

const waitFor = (ready: () => Effect.Effect<boolean>) =>
  Effect.promise(() => until(() => Effect.runPromise(ready()), "the host's state"));

/** Waits until each named plugin is in the phase given for it. */
const inPhases = (host: PluginHost, phases: Readonly<Record<string, string>>) =>
  waitFor(() =>
    host.status.pipe(
      Effect.map((rows) =>
        Object.entries(phases).every(
          ([id, phase]) => rows.find((r) => r.id === id)?.phase === phase,
        ),
      ),
    ),
  );

const run = <A>(body: (host: PluginHost) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(makePluginHost, body)).pipe(Effect.timeout(HANG_GUARD)),
  );

describe("plugin host", () => {
  test("a withdrawn service stops its dependent while the provider stays loaded, and a new one starts it again", async () => {
    const log: Array<string> = [];
    const thing = { open: true };
    const withdraw = await Effect.runPromise(Deferred.make<void>());
    const provideAgain = await Effect.runPromise(Deferred.make<void>());

    const provider = definePlugin({
      id: "provider",
      provide: [Thing],
      activate: (context) =>
        Effect.gen(function* () {
          // The value closes after its provision is released, so a dependent
          // that tears down inside the release still finds it open.
          yield* Effect.addFinalizer(() => Effect.sync(() => (thing.open = false)));
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* context.provide(Thing, thing);
                  yield* Deferred.await(withdraw);
                }),
              );
              log.push("provider: withdrew");
              thing.open = true;
              yield* Effect.scoped(
                Effect.gen(function* () {
                  yield* context.provide(Thing, thing);
                  yield* Deferred.await(provideAgain);
                }),
              );
            }),
          );
        }),
    });
    const dependent = definePlugin({
      id: "dependent",
      inject: { thing: Thing },
      activate: (_context, { thing }) =>
        Effect.gen(function* () {
          log.push("dependent: up");
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => log.push(`dependent: down (service open: ${thing.open})`)),
          );
        }),
    });

    await run((host) =>
      Effect.gen(function* () {
        yield* host.load(dependent);
        yield* host.load(provider);
        const phase = (id: string) =>
          host.status.pipe(Effect.map((all) => all.find((one) => one.id === id)?.phase));
        yield* waitFor(() => phase("dependent").pipe(Effect.map((p) => p === "active")));
        yield* Deferred.succeed(withdraw, undefined);
        yield* waitFor(() => Effect.sync(() => log.includes("provider: withdrew")));
        expect(yield* phase("provider")).toBe("active");
        expect(yield* phase("dependent")).toBe("waiting");
        yield* waitFor(() => phase("dependent").pipe(Effect.map((p) => p === "active")));
      }),
    );
    expect(log).toEqual([
      "dependent: up",
      "dependent: down (service open: true)",
      "provider: withdrew",
      "dependent: up",
      // The host closing deactivates the dependent too.
      "dependent: down (service open: true)",
    ]);
  });

  test("a plugin whose activation fails stays failed with its error, and its contributions are reverted", async () => {
    const failing = definePlugin({
      id: "failing",
      provide: [Other],
      activate: (context) => context.provide(Other, "x").pipe(Effect.andThen(Effect.fail("boom"))),
    });
    const waiting = definePlugin({
      id: "waiting",
      inject: { other: Other },
      activate: () => Effect.void,
    });
    const status = await run((host) =>
      Effect.gen(function* () {
        yield* host.load(waiting);
        yield* host.load(failing);
        yield* inPhases(host, { failing: "failed", waiting: "waiting" });
        return yield* host.status;
      }),
    );
    expect(status.find((one) => one.id === "failing")).toMatchObject({
      phase: "failed",
      error: "boom",
    });
    // The waiting row names the service and the plugin that declares it.
    expect(status.find((one) => one.id === "waiting")).toMatchObject({
      phase: "waiting",
      waitingFor: [{ service: "test/Other", provider: "failing" }],
    });
  });

  test("a waiting plugin names each service no loaded plugin declares, and an active one waits for none", async () => {
    const lonely = definePlugin({
      id: "lonely",
      inject: { thing: Thing, other: Other },
      activate: () => Effect.void,
    });
    const provider = definePlugin({
      id: "provider",
      provide: [Thing],
      activate: (context) => context.provide(Thing, { open: true }),
    });
    const status = await run((host) =>
      Effect.gen(function* () {
        yield* host.load(lonely);
        yield* host.load(provider);
        yield* inPhases(host, { lonely: "waiting", provider: "active" });
        return yield* host.status;
      }),
    );
    expect(status.find((one) => one.id === "lonely")).toMatchObject({
      phase: "waiting",
      waitingFor: [{ service: "test/Other", provider: null }],
    });
    expect(status.find((one) => one.id === "provider")?.waitingFor).toEqual([]);
  });

  test("providing a service the plugin did not declare is a defect that fails it", async () => {
    const sneaky = definePlugin({
      id: "sneaky",
      activate: (context) => context.provide(Other, "x"),
    });
    const status = await run((host) =>
      Effect.gen(function* () {
        yield* host.load(sneaky);
        yield* inPhases(host, { sneaky: "failed" });
        return yield* host.status;
      }),
    );
    expect(status[0]).toMatchObject({ phase: "failed" });
    expect(status[0]?.error).toContain("does not declare");
  });

  describe("reload", () => {
    const spec = (name: string) => ({
      name,
      slot: "hud.right" as const,
      title: name,
      mount: () => Effect.void,
    });
    /** A plugin whose generation `tag` shows one view and logs its life. */
    const generation = (
      log: Array<string>,
      tag: string,
      behaviour: { gate?: Deferred.Deferred<void>; fail?: string } = {},
    ) =>
      definePlugin({
        id: "reloaded",
        provide: [Other],
        activate: (context) =>
          Effect.gen(function* () {
            log.push(`${tag}: starting`);
            yield* Effect.addFinalizer(() => Effect.sync(() => log.push(`${tag}: down`)));
            yield* context.view(spec(tag));
            yield* context.provide(Other, tag);
            if (behaviour.gate !== undefined) yield* Deferred.await(behaviour.gate);
            if (behaviour.fail !== undefined) return yield* Effect.fail(behaviour.fail);
            log.push(`${tag}: up`);
          }),
      });
    const shown = (host: PluginHost) =>
      host.views.pipe(
        SubscriptionRef.get,
        Effect.map((all) => all.map((view) => view.name)),
      );
    const row = (host: PluginHost) => host.status.pipe(Effect.map((all) => all[0]));

    test("a new generation is staged beside the running one and replaces it once it activated", async () => {
      const log: Array<string> = [];
      await run((host) =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          yield* host.load(generation(log, "g0"));
          yield* waitFor(() => row(host).pipe(Effect.map((r) => r?.phase === "active")));
          const reloading = yield* Effect.forkChild(host.load(generation(log, "g1", { gate })));
          yield* waitFor(() => Effect.sync(() => log.includes("g1: starting")));
          // Staged: the old generation still runs, its view is the only one shown.
          expect(yield* shown(host)).toEqual(["g0"]);
          expect(log).not.toContain("g0: down");
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(reloading);
          expect(yield* shown(host)).toEqual(["g1"]);
          expect(log.indexOf("g1: up")).toBeLessThan(log.indexOf("g0: down"));
          expect(yield* row(host)).toMatchObject({
            generation: 1,
            phase: "active",
            error: null,
            loadError: null,
          });
        }),
      );
    });

    test("a generation that fails to load leaves the running one, and its error is in status", async () => {
      const log: Array<string> = [];
      await run((host) =>
        Effect.gen(function* () {
          yield* host.load(generation(log, "g0"));
          yield* waitFor(() => row(host).pipe(Effect.map((r) => r?.phase === "active")));
          yield* host.load(generation(log, "g1", { fail: "broken edit" }));
          expect(yield* shown(host)).toEqual(["g0"]);
          expect(log).not.toContain("g0: down");
          // What the failed generation made is gone again.
          expect(log).toContain("g1: down");
          expect(yield* row(host)).toMatchObject({
            generation: 0,
            phase: "active",
            loadError: "broken edit",
          });
          // The next good generation takes over and clears the error.
          yield* host.load(generation(log, "g2"));
          expect(yield* shown(host)).toEqual(["g2"]);
          expect(yield* row(host)).toMatchObject({ generation: 2, loadError: null });
        }),
      );
    });

    test("a plugin whose code never loaded has a status row with no generation", async () => {
      const status = await run((host) =>
        Effect.gen(function* () {
          yield* host.reportLoadFailure("typo", "SyntaxError");
          return yield* host.status;
        }),
      );
      expect(status).toEqual([
        {
          id: "typo",
          generation: null,
          phase: "failed",
          error: null,
          loadError: "SyntaxError",
          waitingFor: [],
        },
      ]);
    });

    test("unloading stops the plugin and removes its views and its row", async () => {
      const log: Array<string> = [];
      await run((host) =>
        Effect.gen(function* () {
          yield* host.load(generation(log, "g0"));
          yield* waitFor(() => row(host).pipe(Effect.map((r) => r?.phase === "active")));
          yield* host.unload("reloaded");
          expect(yield* shown(host)).toEqual([]);
          expect(yield* host.status).toEqual([]);
          expect(log).toContain("g0: down");
        }),
      );
    });
  });
});
