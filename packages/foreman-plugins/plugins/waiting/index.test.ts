import { expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { waitingOf } from "./index.ts";

const snapshot = (...terminals: ReadonlyArray<object>) => JSON.stringify({ terminals });
const status = (terminal: string, state: string, extra: object = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: { type: "status", terminal, data: { status: { state }, ...extra }, seq: 1 },
  });

it.effect("lists who waits after each line that changes it, oldest first", () =>
  Effect.gen(function* () {
    const readings = yield* waitingOf(
      Stream.make(
        snapshot(
          { address: "t1", turn: 0, status: { state: "blocked" }, status_ms: 50, labels: {} },
          { address: "t2", turn: 0, status: { state: "working" }, status_ms: 10, labels: {} },
        ),
        status("t2", "blocked", { status_ms: 20 }),
        status("t2", "blocked", { status_ms: 20 }),
        status("t1", "working", { status_ms: 60 }),
      ),
    ).pipe(Stream.runCollect);
    expect(readings.map((items) => items.map((item) => item.address))).toEqual([
      ["t1"],
      ["t2", "t1"],
      ["t2"],
    ]);
  }),
);
