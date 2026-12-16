import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { type WaitStep, untilDone } from "./fleet.ts";

describe("untilDone", () => {
  it.effect("waits on each turn and each idle spell until the reading says done", () =>
    Effect.gen(function* () {
      const readings: Array<WaitStep> = ["turn", "idle", "turn", "done"];
      const waited: Array<string> = [];
      const step = Effect.sync(() => readings.shift() ?? "done");

      yield* untilDone(
        step,
        Effect.sync(() => void waited.push("turn")),
        Effect.sync(() => void waited.push("idle")),
      );

      expect(waited).toEqual(["turn", "idle", "turn"]);
      expect(readings).toEqual([]);
    }),
  );

  it.effect("does not wait when nothing is at work", () =>
    Effect.gen(function* () {
      const waited: Array<string> = [];
      yield* untilDone(
        Effect.succeed<WaitStep>("done"),
        Effect.sync(() => void waited.push("turn")),
        Effect.sync(() => void waited.push("idle")),
      );
      expect(waited).toEqual([]);
    }),
  );
});
