import { describe, expect, test } from "bun:test";
import { Deferred, Effect } from "effect";
import { definePlugin, makePluginHost, pluginService, type PluginHost } from "./plugin-host.ts";

const Thing = pluginService<{ open: boolean }>("test/Thing");
const Other = pluginService<string>("test/Other");

const waitFor = (ready: () => Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400; i++) {
      if (yield* ready()) return;
      yield* Effect.sleep("5 millis");
    }
    return yield* Effect.die(new Error("condition never held"));
  });

const run = <A>(body: (host: PluginHost) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(makePluginHost, body)).pipe(Effect.timeout("10 seconds")),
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
      activate: (context) =>
        context.provide(Other, "x").pipe(Effect.andThen(Effect.fail(new Error("boom")))),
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
        yield* Effect.sleep("100 millis");
        return yield* host.status;
      }),
    );
    expect(status.find((one) => one.id === "failing")).toMatchObject({
      phase: "failed",
      error: "boom",
    });
    expect(status.find((one) => one.id === "waiting")?.phase).toBe("waiting");
  });

  test("providing a service the plugin did not declare is a defect that fails it", async () => {
    const sneaky = definePlugin({
      id: "sneaky",
      activate: (context) => context.provide(Other, "x"),
    });
    const status = await run((host) =>
      Effect.gen(function* () {
        yield* host.load(sneaky);
        yield* Effect.sleep("50 millis");
        return yield* host.status;
      }),
    );
    expect(status[0]).toMatchObject({ phase: "failed" });
    expect(status[0]?.error).toContain("does not declare");
  });
});
