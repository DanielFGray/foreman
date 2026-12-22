import { DEFAULT_PACE } from "./quota.ts";
import { ModelCatalog } from "./model-candidates.ts";
import { DecisionJudge } from "./decision-judge.ts";
import { describe, expect, it, layer, vi } from "@effect/vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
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
import { cheapRungPlatform } from "./scratch-store.ts";
import { isolateUiServer, supervise } from "./serve.ts";
import { holdLock, holdQuotaProbeLock, quotaProbeLockPath, ServeRunning } from "./serve-lock.ts";
import { ReadingsRef, uiServerOn } from "./ui-server.ts";
import { offlineHost } from "./offline-host.ts";
import { waitFor, until } from "./test-wait.ts";

/** A temporary folder for one test, removed when the test ends. */
const scratch = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.makeTempDirectoryScoped({ prefix: "foreman-serve-" }),
);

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
  it.effect("publishes the failure, waits out the pause, and builds a new dispatcher", () =>
    Effect.gen(function* () {
      const path = join(yield* scratch, "state.json");
      const built = yield* Effect.gen(function* () {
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
      });
      expect(built).toBe(2);
    }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Paths.layer))),
  );

  it.effect(
    "a subscriber to the readings receives the failure and later readings without resubscribing",
    () =>
      Effect.gen(function* () {
        const path = join(yield* scratch, "state.json");
        const seen = yield* Effect.gen(function* () {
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
          yield* waitFor(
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
        });

        const states = seen.map((published) => published.dispatcher?.state);
        const failedAt = states.indexOf("failed");
        expect(failedAt).toBeGreaterThanOrEqual(0);
        expect(states.slice(failedAt + 1)).toContain("running");
      }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Paths.layer))),
  );

  it.live(
    "after a clean return, the ref and state.json hold the newest of many consecutive readings",
    () =>
      Effect.gen(function* () {
        const path = join(yield* scratch, "state.json");
        const count = 20;
        const ref = yield* Effect.gen(function* () {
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
        });
        const newest = DateTime.formatIso(DateTime.makeUnsafe(count));
        expect(ref.observedAt).toBe(newest);
        expect(JSON.parse(readFileSync(path, "utf8")).observedAt).toBe(newest);
      }).pipe(Effect.provide(Layer.mergeAll(BunServices.layer, Paths.layer))),
  );
});

describe("holdLock", () => {
  it.live("a second holder is refused while the first holds, and admitted after", () =>
    Effect.gen(function* () {
      const lock = join(yield* scratch, "serve.lock");
      const second = yield* Effect.scoped(
        holdLock(lock).pipe(Effect.andThen(Effect.scoped(holdLock(lock)))),
      ).pipe(Effect.flip);
      expect(second).toEqual(new ServeRunning({ lock }));
      const after = yield* Effect.scoped(holdLock(lock)).pipe(Effect.option);
      expect(Option.isSome(after)).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.live("serve waits for an in-flight one-shot quota probe to release its lock", () =>
    Effect.gen(function* () {
      const path = join(yield* scratch, "state.json");
      yield* Effect.gen(function* () {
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
      });
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

layer(BunServices.layer, { excludeTestServices: true })("lastPublished", (it) => {
  it.effect(
    "holds the reading a dispatcher last wrote, so a page opened before the first tick has one",
    () =>
      Effect.gen(function* () {
        const path = join(yield* scratch, "state.json");
        const written = publishedOf(
          { ...reading, observedAt: DateTime.makeUnsafe(1_000) },
          Option.some({ state: "running" }),
        );
        yield* writePublished(path, written);
        const seeded = yield* lastPublished(path);
        expect(seeded.dispatcher).toEqual({ state: "running" });
        expect(seeded.observedAt).toBe(DateTime.formatIso(DateTime.makeUnsafe(1_000)));
      }),
  );

  it.effect("is the empty reading where the file is absent or is another version's", () =>
    Effect.gen(function* () {
      const path = join(yield* scratch, "state.json");
      const empty = publishedOf(EMPTY_FLEET, Option.none());
      expect(yield* lastPublished(path)).toEqual(empty);
      writeFileSync(path, JSON.stringify({ version: 1, rows: [] }));
      expect(yield* lastPublished(path)).toEqual(empty);
      writeFileSync(path, "{ not json");
      expect(yield* lastPublished(path)).toEqual(empty);
    }),
  );
});

describe("UI server beside supervise", () => {
  it.live(
    "a page that does not build stops only the UI server; the dispatcher side still runs",
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch;
        const path = join(dir, "state.json");
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const prior = process.env["XDG_CONFIG_HOME"];
            process.env["XDG_CONFIG_HOME"] = dir;
            return prior;
          }),
          (prior) =>
            Effect.sync(() => {
              if (prior === undefined) delete process.env["XDG_CONFIG_HOME"];
              else process.env["XDG_CONFIG_HOME"] = prior;
            }),
        );
        // The page build is the external boundary that fails: Bun.build reports a
        // broken page. The dispatcher waits for that failure, so a reading that
        // reaches state.json proves the dispatcher ran after the UI server stopped.
        const order: Array<string> = [];
        const pageFailed = Promise.withResolvers<void>();
        const build = yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(Bun, "build").mockImplementation(async () => {
              order.push("page build failed");
              pageFailed.resolve();
              return {
                success: false,
                logs: [{ message: "Unexpected token" }],
                outputs: [],
              } as unknown as Awaited<ReturnType<typeof Bun.build>>;
            }),
          ),
          (build) => Effect.sync(() => build.mockRestore()),
        );
        const stopped: Array<unknown> = [];
        // A log call with a message and extra values carries an array as its message.
        const capture = Logger.make((options) => {
          const message = Array.isArray(options.message) ? options.message[0] : options.message;
          if (message === "foreman's UI server stopped") {
            stopped.push(Cause.squash(options.cause));
          }
        });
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
              wallHold: 24,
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
              checkup: () => Effect.succeed({ address: "checkup", started: true }),
              focus: () => Effect.void,
              stop: () => Effect.void,
              close: () => Effect.void,
              notify: () => Effect.void,
              callerRole: Effect.succeed("operator"),
              terminals: Effect.succeed([]),
            }),
          ),
          ModelCatalog.fixed([]),
          DecisionJudge.layer,
        ).pipe(Layer.provideMerge(cheapRungPlatform));

        const uiExit = yield* Effect.gen(function* () {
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
        );
        expect(Exit.isSuccess(uiExit)).toBe(true);
        expect(build).toHaveBeenCalledTimes(1);
        expect(order).toEqual(["page build failed", "dispatcher ran"]);
        expect(stopped).toHaveLength(1);
        expect(stopped[0]).toBeInstanceOf(PageBuildError);
        const published = JSON.parse(readFileSync(path, "utf8"));
        expect(published.dispatcher).toEqual({ state: "running" });
      }).pipe(Effect.provide(BunServices.layer)),
  );
});

const failedOn = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8")).dispatcher.state === "failed";
  } catch {
    return false;
  }
};

/** Waits in real time for a condition that real I/O makes true. */
