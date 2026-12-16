import { describe, expect, test } from "@effect/vitest"
import { Effect } from "effect";
import { type WaitStep, untilDone } from "./fleet.ts";

describe("untilDone", () => {
  test("waits on each turn and each idle spell until the reading says done", async () => {
    const readings: Array<WaitStep> = ["turn", "idle", "turn", "done"];
    const waited: Array<string> = [];
    const step = Effect.sync(() => readings.shift() ?? "done");

    await Effect.runPromise(
      untilDone(
        step,
        Effect.sync(() => void waited.push("turn")),
        Effect.sync(() => void waited.push("idle")),
      ),
    );

    expect(waited).toEqual(["turn", "idle", "turn"]);
    expect(readings).toEqual([]);
  });

  test("does not wait when nothing is at work", async () => {
    const waited: Array<string> = [];
    await Effect.runPromise(
      untilDone(
        Effect.succeed<WaitStep>("done"),
        Effect.sync(() => void waited.push("turn")),
        Effect.sync(() => void waited.push("idle")),
      ),
    );
    expect(waited).toEqual([]);
  });
});
