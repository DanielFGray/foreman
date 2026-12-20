import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Scope, Stream } from "effect";
import { makeOfferBoard, said, type Offer } from "./offers.ts";
import { quiet } from "foreman/test-wait";

const offer = (key: string): Offer => ({
  key,
  label: key,
  target: { _tag: "Project", name: "demo" },
  confirm: false,
  needsNotes: false,
  disabled: false,
  run: () => Effect.succeed(said(key)),
});

describe("the offer board", () => {
  it.live("lists every source's latest offers, and drops a source when its scope closes", () =>
    Effect.gen(function* () {
      const seen = yield* Effect.scoped(
        Effect.gen(function* () {
          const { board, all } = yield* makeOfferBoard;
          const keys: Array<ReadonlyArray<string>> = [];
          yield* all.pipe(
            Stream.runForEach((offers) => Effect.sync(() => keys.push(offers.map((o) => o.key)))),
            Effect.forkScoped,
          );
          const first = yield* Scope.make();
          yield* board
            .offer(Stream.make([offer("a")], [offer("a"), offer("b")]))
            .pipe(Scope.provide(first));
          yield* board.offer(Stream.make([offer("c")]));
          yield* quiet();
          yield* Scope.close(first, Exit.void);
          yield* quiet();
          return [...keys];
        }),
      );
      expect(seen.at(-2)).toEqual(["a", "b", "c"]);
      expect(seen.at(-1)).toEqual(["c"]);
    }),
  );
});
