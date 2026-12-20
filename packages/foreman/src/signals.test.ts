import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformError } from "effect";
import { Clock, Duration, Effect, Fiber, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { hcSignals, storeSignalsAt } from "./signals.ts";
import { HANG_GUARD_MILLIS } from "./test-wait.ts";

describe("storeSignals", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "foreman-signals-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Counts the signals while `act` runs, once at the start and again every
   * 150 ms for up to `seconds`, because a watch takes a moment to install and
   * a write before that is not seen. A run that expects no signal passes a
   * short `seconds`: it can only miss a late one, never fail for being slow.
   */
  const countedDuring = (act: () => void, seconds = HANG_GUARD_MILLIS / 1000) =>
    Effect.gen(function* () {
      let count = 0;
      const watching = yield* Effect.forkChild(
        Stream.runForEach(storeSignalsAt(join(dir, "tasks.db")), () =>
          Effect.sync(() => void (count += 1)),
        ),
      );
      for (let waited = 0; waited < seconds * 1000 && count === 0; waited += 150) {
        // fixed wait: the watch has no ready signal, so the write is retried every 150 ms until one is seen.
        yield* Effect.promise(() => Bun.sleep(150));
        act();
      }
      // fixed wait: a signal already sent has a moment to arrive before the count is read.
      yield* Effect.promise(() => Bun.sleep(150));
      yield* Fiber.interrupt(watching);
      return count;
    }).pipe(Effect.provide(BunServices.layer));

  it.live("a write to the database or its write-ahead log signals", () =>
    Effect.gen(function* () {
      let n = 0;
      expect(
        yield* countedDuring(() => writeFileSync(join(dir, "tasks.db"), `${n++}`)),
      ).toBeGreaterThan(0);
      expect(
        yield* countedDuring(() => writeFileSync(join(dir, "tasks.db-wal"), `${n++}`)),
      ).toBeGreaterThan(0);
    }),
  );

  it.live("a write to another file in the directory does not", () =>
    Effect.gen(function* () {
      expect(yield* countedDuring(() => writeFileSync(join(dir, "tasks.db-shm"), "a"), 1)).toBe(0);
    }),
  );

  it.live("a directory that is missing ends the stream without failing", () =>
    Effect.gen(function* () {
      const signals = yield* Stream.runCollect(
        storeSignalsAt(join(dir, "absent", "tasks.db")),
      ).pipe(Effect.provide(BunServices.layer));
      expect(signals).toEqual([]);
    }),
  );
});

describe("hcSignals", () => {
  const handle = (stdout: Stream.Stream<Uint8Array>) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      stdin: undefined as never,
      stdout,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => undefined as never,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  const snapshot = new TextEncoder().encode(`${JSON.stringify({ seq: 1, terminals: [] })}\n`);

  it.effect("starts hc again a second after it exits, and its snapshot wakes each time", () =>
    Effect.gen(function* () {
      const starts: number[] = [];
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
          return handle(Stream.make(snapshot));
        }),
      );
      const woken = yield* Effect.gen(function* () {
        let count = 0;
        const watching = yield* Effect.forkChild(
          hcSignals.pipe(
            Stream.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Stream.runForEach(() => Effect.sync(() => void (count += 1))),
          ),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Fiber.interrupt(watching);
        return count;
      });
      // A session that produced a line resets the wait.
      expect(starts).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((second) => second * 1000));
      expect(woken).toBe(starts.length);
    }),
  );

  it.effect(
    "a spawn that fails is logged and retried with a doubling wait, never failing the stream",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.sync(() => void (attempts += 1)).pipe(
            Effect.andThen(
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  description: "no hc",
                }),
              ),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const watching = yield* Effect.forkChild(
            hcSignals.pipe(
              Stream.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Stream.runDrain,
            ),
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.seconds(5));
          expect(watching.pollUnsafe()).toBeUndefined();
          yield* Fiber.interrupt(watching);
        });
        // Attempts at 0 s, 1 s and 3 s; the next is due at 7 s.
        expect(attempts).toBe(3);
      }),
  );
});
