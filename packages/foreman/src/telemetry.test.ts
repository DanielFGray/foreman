import { DEFAULT_PACE } from "./quota.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Settings } from "./config.ts";
import { telemetry } from "./telemetry.ts";
import { HANG_GUARD_MILLIS } from "./test-wait.ts";

/**
 * Port 1 is not listening, so every export is refused at once. That is the
 * cheap half of "unreachable"; the expensive half — a host that accepts and
 * never answers — cannot block a tick either, because the export never runs on
 * the fiber that asked for the span.
 */
const DEAD = "http://127.0.0.1:1";

const settingsWith = (otlpEndpoint: string) =>
  Layer.succeed(Settings, {
    otlpEndpoint,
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
  });

const withTelemetry = <A>(endpoint: string, work: Effect.Effect<A>) =>
  work.pipe(Effect.scoped, Effect.provide(telemetry.pipe(Layer.provide(settingsWith(endpoint)))));

describe("telemetry", () => {
  it.live("a collector that refuses every export neither fails nor delays the work under it", () =>
    Effect.gen(function* () {
      const elapsed = yield* withTelemetry(
        DEAD,
        Effect.gen(function* () {
          const started = yield* Effect.sync(() => Date.now());
          const result = yield* Effect.succeed(42).pipe(
            Effect.withSpan("dispatch", { attributes: { rung: "cheap" } }),
          );
          expect(result).toBe(42);
          return Date.now() - started;
        }),
      );

      // Timed inside the scope on purpose. A tick's cost is what it waits for
      // while running, and the export is not on this fiber — a regression that
      // put it there would wait on the exporter's connect and shutdown budget,
      // which is more than the hang guard.
      expect(elapsed).toBeLessThan(HANG_GUARD_MILLIS);
    }),
  );

  it.live("shutdown against a dead collector is bounded, not a hang", () =>
    Effect.gen(function* () {
      const started = Date.now();
      yield* withTelemetry(DEAD, Effect.void.pipe(Effect.withSpan("dispatch")));

      // Closing the scope flushes what is buffered, and against a refused
      // endpoint that flush spends the exporter's whole shutdown budget. So
      // quitting the dashboard costs a few seconds per signal — bounded, which is
      // the property that matters, but not free.
      expect(Date.now() - started).toBeLessThan(HANG_GUARD_MILLIS);
    }),
  );

  it.live(
    "the span is real, so the previous test is not passing on a layer that does nothing",
    () =>
      Effect.gen(function* () {
        const name = yield* withTelemetry(
          DEAD,
          Effect.currentSpan.pipe(
            Effect.map((span) => span.name),
            Effect.orElseSucceed(() => "no span"),
            Effect.withSpan("dispatch"),
          ),
        );

        expect(name).toBe("dispatch");
      }),
  );
});
