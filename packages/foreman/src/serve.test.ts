import { DEFAULT_PACE } from "./quota.ts";
import { ModelCatalog } from "./model-candidates.ts";
import { describe, expect, test, vi } from "@effect/vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Ref,
  Stream,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { Settings } from "./config.ts";
import { EMPTY_FLEET, type FleetState } from "./dispatcher/index.ts";
import { Fleet, type Worker } from "./fleet.ts";
import { FleetError, PageBuildError } from "./errors.ts";
import { Paths } from "./paths.ts";
import { lastPublished, publishedOf, writePublished } from "./published.ts";
import { type Published } from "./published-schema.ts";
import { Records } from "./records.ts";
import { Repository } from "./repository.ts";
import { scratchStore, seed } from "./scratch-store.ts";
import { isolateUiServer, supervise } from "./serve.ts";
import { holdLock, holdQuotaProbeLock, quotaProbeLockPath, ServeRunning } from "./serve-lock.ts";
import { ReadingsRef, uiServerOn } from "./ui-server.ts";
import { offlineHost } from "./offline-host.ts";
import { until as waitUntil } from "./test-wait.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "foreman-serve-"));

const reading: FleetState = { ...EMPTY_FLEET, observedAt: DateTime.makeUnsafe(0) };

/** A host whose run fails `failures` times, publishing one reading each life, then returns. */
const fakeHost = (failures: number, builds: Ref.Ref<number>) =>
  Effect.gen(function* () {
    const n = yield* Ref.updateAndGet(builds, (count) => count + 1);
    const state = yield* SubscriptionRef.make<FleetState>(EMPTY_FLEET);
    return {
      state,
      run: SubscriptionRef.set(state, reading).pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(n <= failures ? Effect.fail("tick failed") : Effect.void),
      ),
    };
  });

const emptyReadings = () => SubscriptionRef.make(publishedOf(EMPTY_FLEET, Option.none()));

describe("supervise", () => {
  test("publishes the failure, waits out the pause, and builds a new dispatcher", async () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    try {
      const builds = await Effect.runPromise(
        Effect.gen(function* () {
          const builds = yield* Ref.make(0);
          const readings = yield* emptyReadings();
          const fiber = yield* Effect.forkChild(supervise(fakeHost(1, builds), path, readings));
          // The file is written on real I/O, which the test clock does not drive.
          yield* until(() => failedOn(path));
          // Failed once, and not built again before the pause.
          expect(yield* Ref.get(builds)).toBe(1);
          const published = JSON.parse(readFileSync(path, "utf8"));
          expect(published.dispatcher).toEqual({
            state: "failed",
            detail: expect.stringContaining("tick failed"),
          });
          yield* TestClock.adjust(Duration.seconds(1));
          expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
          return yield* Ref.get(builds);
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), BunServices.layer, Paths.layer))),
      );
      expect(builds).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a subscriber to the readings receives the failure and later readings without resubscribing", async () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    try {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          const builds = yield* Ref.make(0);
          const readings = yield* emptyReadings();
          const seen = yield* Ref.make<Array<Published>>([]);
          // Attach before supervise so one subscription spans the restart.
          const attached = yield* Deferred.make<void>();
          yield* Effect.forkChild(
            SubscriptionRef.changes(readings).pipe(
              Stream.tap(() => Deferred.succeed(attached, void 0)),
              Stream.filter((published) => published.dispatcher !== null),
              Stream.runForEach((published) => Ref.update(seen, (xs) => [...xs, published])),
            ),
          );
          yield* Deferred.await(attached);

          const fiber = yield* Effect.forkChild(supervise(fakeHost(1, builds), path, readings));
          yield* until(() => failedOn(path));
          const afterFailure = JSON.parse(readFileSync(path, "utf8"));
          expect(afterFailure.dispatcher).toEqual({
            state: "failed",
            detail: expect.stringContaining("tick failed"),
          });

          yield* TestClock.adjust(Duration.seconds(1));
          // Wait for the restarted reading on the same subscription, then on disk.
          yield* untilEffect(
            Ref.get(seen).pipe(
              Effect.map((xs) => xs.some((p) => p.dispatcher?.state === "running")),
            ),
          );
          yield* until(() => {
            try {
              return JSON.parse(readFileSync(path, "utf8")).dispatcher.state === "running";
            } catch {
              return false;
            }
          });
          expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);

          const finalPublished = JSON.parse(readFileSync(path, "utf8"));
          expect(finalPublished.dispatcher).toEqual({ state: "running" });
          expect(finalPublished.observedAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(0)));

          return yield* Ref.get(seen);
        }).pipe(Effect.provide(Layer.mergeAll(TestClock.layer(), BunServices.layer, Paths.layer))),
      );

      const states = seen.map((published) => published.dispatcher?.state);
      const failedAt = states.indexOf("failed");
      expect(failedAt).toBeGreaterThanOrEqual(0);
      expect(states.slice(failedAt + 1)).toContain("running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("after a clean return, the ref and state.json hold the newest of many consecutive readings", async () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    const count = 20;
    try {
      const ref = await Effect.runPromise(
        Effect.gen(function* () {
          const readings = yield* emptyReadings();
          // Each reading is set and then yields, so the subscriber falls behind
          // the host and the final publish races its queued older readings.
          const build = Effect.gen(function* () {
            const state = yield* SubscriptionRef.make<FleetState>(EMPTY_FLEET);
            const run = Effect.forEach(
              Array.from({ length: count }, (_, i) => i + 1),
              (i) =>
                SubscriptionRef.set(state, {
                  ...EMPTY_FLEET,
                  observedAt: DateTime.makeUnsafe(i),
                }).pipe(Effect.andThen(Effect.yieldNow)),
            ).pipe(Effect.asVoid);
            return { state, run };
          });
          yield* supervise(build, path, readings);
          return yield* SubscriptionRef.get(readings);
        }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Paths.layer))),
      );
      const newest = DateTime.formatIso(DateTime.makeUnsafe(count));
      expect(ref.observedAt).toBe(newest);
      expect(JSON.parse(readFileSync(path, "utf8")).observedAt).toBe(newest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("holdLock", () => {
  test("a second holder is refused while the first holds, and admitted after", async () => {
    const dir = scratch();
    const lock = join(dir, "serve.lock");
    try {
      const second = await Effect.runPromise(
        Effect.scoped(holdLock(lock).pipe(Effect.andThen(Effect.scoped(holdLock(lock))))).pipe(
          Effect.flip,
        ),
      );
      expect(second).toEqual(new ServeRunning({ lock }));
      const after = await Effect.runPromise(Effect.scoped(holdLock(lock)).pipe(Effect.option));
      expect(Option.isSome(after)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serve waits for an in-flight one-shot quota probe to release its lock", async () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            holdLock(quotaProbeLockPath(path)).pipe(
              Effect.tap(() => Deferred.succeed(ready, void 0)),
              // fixed wait: hold the one-shot permit so serve must wait before it starts probing.
              Effect.andThen(Effect.sleep(Duration.millis(80))),
            ),
          ),
        );
        yield* Deferred.await(ready);
        yield* Effect.scoped(holdQuotaProbeLock(path));
        yield* Fiber.join(fiber);
      }),
    );
  });
});

describe("lastPublished", () => {
  const read = (path: string) =>
    Effect.runPromise(lastPublished(path).pipe(Effect.provide(BunServices.layer)));

  test("holds the reading a dispatcher last wrote, so a page opened before the first tick has one", async () => {
    const dir = scratch();
    try {
      const path = join(dir, "state.json");
      const written = publishedOf(
        { ...reading, observedAt: DateTime.makeUnsafe(1_000) },
        Option.some({ state: "running" }),
      );
      await Effect.runPromise(
        writePublished(path, written).pipe(Effect.provide(BunServices.layer)),
      );
      const seeded = await read(path);
      expect(seeded.dispatcher).toEqual({ state: "running" });
      expect(seeded.observedAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(1_000)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is the empty reading where the file is absent or is another version's", async () => {
    const dir = scratch();
    try {
      const path = join(dir, "state.json");
      const empty = publishedOf(EMPTY_FLEET, Option.none());
      expect(await read(path)).toEqual(empty);
      writeFileSync(path, JSON.stringify({ version: 1, rows: [] }));
      expect(await read(path)).toEqual(empty);
      writeFileSync(path, "{ not json");
      expect(await read(path)).toEqual(empty);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("UI server beside supervise", () => {
  test("a page that does not build stops only the UI server; the dispatcher side still runs", async () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    const store = scratchStore();
    const priorConfig = process.env["XDG_CONFIG_HOME"];
    process.env["XDG_CONFIG_HOME"] = dir;
    // The page build is the external boundary that fails: Bun.build reports a
    // broken page. The dispatcher waits for that failure, so a reading that
    // reaches state.json proves the dispatcher ran after the UI server stopped.
    const order: Array<string> = [];
    const pageFailed = Promise.withResolvers<void>();
    const build = vi.spyOn(Bun, "build").mockImplementation(async () => {
      order.push("page build failed");
      pageFailed.resolve();
      return {
        success: false,
        logs: [{ message: "Unexpected token" }],
        outputs: [],
      } as unknown as Awaited<ReturnType<typeof Bun.build>>;
    });
    const stopped: Array<unknown> = [];
    // A log call with a message and extra values carries an array as its message.
    const capture = Logger.make((options) => {
      const message = Array.isArray(options.message) ? options.message[0] : options.message;
      if (message === "foreman's UI server stopped") {
        stopped.push(Cause.squash(options.cause));
      }
    });
    try {
      await Effect.runPromise(
        seed(`
          INSERT INTO pools (pool, harness, provider_default) VALUES ('Pool', 'pi', 'prov');
          INSERT INTO models (model, provider, pool, harness, limit_scope) VALUES ('m1', 'prov', 'Pool', 'pi', 'pool');
          INSERT INTO ladder (rank, level, rung, model) VALUES (1, 1, 'cheap', 'm1');
        `).pipe(Effect.provide(store.layer)),
      );
      const handlers = Layer.mergeAll(
        offlineHost,
        Records.layer,
        Layer.succeed(
          Settings,
          Settings.of({
            otlpEndpoint: "http://localhost:4318",
            pollInterval: 60,
            debounce: 200,
            minGap: 1000,
            staleAfter: 24,
            stallGrace: 5,
            idleGrace: 10,
            landedWindow: 7,
            attemptsPerLevel: 2,
            paceOf: () => DEFAULT_PACE,
          }),
        ),
        Repository.Default,
        Layer.succeed(
          Fleet,
          Fleet.of({
            open: () => Effect.fail(new FleetError({ operation: "open", detail: "unused" })),
            attach: () => Effect.fail(new FleetError({ operation: "attach", detail: "unused" })),
            spawn: () => Effect.fail(new FleetError({ operation: "spawn", detail: "unused" })),
            roster: Effect.succeed([] as ReadonlyArray<Worker>),
            awaitTurn: () => Effect.void,
            sessionOf: () => Effect.succeedNone,
            say: () => Effect.void,
            screen: () => Effect.succeedNone,
            preview: () => Effect.succeed("preview"),
            intake: () => Effect.succeed({ address: "intake", started: true }),
            focus: () => Effect.void,
            stop: () => Effect.void,
            close: () => Effect.void,
            notify: () => Effect.void,
            inWorker: Effect.succeed(false),
            terminals: Effect.succeed([]),
          }),
        ),
        ModelCatalog.fixed([]),
      ).pipe(
        Layer.provideMerge(Paths.layer),
        Layer.provideMerge(BunServices.layer),
        Layer.provideMerge(store.registry),
      );

      const uiExit = await Effect.runPromise(
        Effect.gen(function* () {
          const readings = yield* emptyReadings();
          // Same composition serve uses: the UI Layer forked beside supervise,
          // wrapped in isolateUiServer.
          const ui = yield* Effect.forkChild(
            isolateUiServer(
              Layer.launch(
                uiServerOn(17345).pipe(
                  Layer.provide(Layer.mergeAll(Layer.succeed(ReadingsRef, readings), handlers)),
                ),
              ),
            ),
          );
          const dispatcher = Effect.gen(function* () {
            const state = yield* SubscriptionRef.make<FleetState>(EMPTY_FLEET);
            return {
              state,
              run: Effect.promise(() => pageFailed.promise).pipe(
                Effect.andThen(Effect.sync(() => order.push("dispatcher ran"))),
                Effect.andThen(SubscriptionRef.set(state, reading)),
              ),
            };
          });
          yield* supervise(dispatcher, path, readings);
          return yield* Fiber.await(ui);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              BunServices.layer,
              Paths.layer,
              Logger.layer([capture], { mergeWithExisting: false }),
            ),
          ),
        ),
      );
      expect(Exit.isSuccess(uiExit)).toBe(true);
      expect(build).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["page build failed", "dispatcher ran"]);
      expect(stopped).toHaveLength(1);
      expect(stopped[0]).toBeInstanceOf(PageBuildError);
      const published = JSON.parse(readFileSync(path, "utf8"));
      expect(published.dispatcher).toEqual({ state: "running" });
    } finally {
      build.mockRestore();
      if (priorConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = priorConfig;
      store.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const failedOn = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8")).dispatcher.state === "failed";
  } catch {
    return false;
  }
};

/** Waits in real time for a condition that real I/O makes true. */
const until = (done: () => boolean): Effect.Effect<void> => Effect.promise(() => waitUntil(done));

/** Waits in real time for an effectful condition. */
const untilEffect = (done: Effect.Effect<boolean>): Effect.Effect<void> =>
  Effect.promise(() => waitUntil(() => Effect.runPromise(done)));
