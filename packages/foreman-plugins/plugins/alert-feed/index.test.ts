import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Scope, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import type { FleetEvent } from "foreman/fleet-events";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { AlertFeed, FEED_LENGTH, clock, keptTitles, withEvent } from "./index.ts";
import { quiet } from "foreman/test-wait";

const event = (id: number, over: Partial<FleetEvent> = {}): FleetEvent => ({
  id,
  at: "2026-12-12T10:05:00Z",
  kind: "landed",
  subject: { task: `ts-${id}`, project: "demo", terminal: null },
  text: `landed ${id}`,
  ...over,
});

describe("the alert feed", () => {
  test("keeps the newest events first, once each, up to its length", () => {
    let events: ReadonlyArray<FleetEvent> = [];
    for (let id = 1; id <= FEED_LENGTH + 5; id++) events = withEvent(events, event(id));
    events = withEvent(events, event(FEED_LENGTH + 5));
    expect(events).toHaveLength(FEED_LENGTH);
    expect(events[0]?.id).toBe(FEED_LENGTH + 5);
    expect(events.at(-1)?.id).toBe(6);
  });

  it.live(
    "a row is one line: time, kind in its colour, title once, id apart; a click flies to its task",
    () =>
      Effect.gen(function* () {
        const commands: Array<unknown> = [];
        const ops: Array<Op> = [];
        const wire = makeWireHost((sent) => ops.push(...sent));
        const scope = Scope.makeUnsafe();
        const reading = {
          boxes: [{ tokens: [{ key: "ts-2", label: "Proving lock on break" }] }],
        } as unknown as FactoryView;
        yield* viewOf(
          "alert-feed",
          "hud.right",
          "Alert feed",
          AlertFeed(
            Stream.make(
              event(1, { kind: "dispatched", text: "to sonnet at author" }),
              event(2, { text: "its work is in its target" }),
            ),
            Stream.make(reading),
          ),
        )
          .mount(wire, { ...NO_CANVAS, command: (c) => Effect.sync(() => void commands.push(c)) })
          .pipe(Effect.provideService(Scope.Scope, scope));
        yield* quiet();
        const lines = ops.flatMap((op) =>
          op._tag === "Create" && op.tag === "line" ? [op.id] : [],
        );
        const prop = (id: number, name: string) => {
          const found = ops.findLast(
            (op) => op._tag === "Prop" && op.id === id && op.name === name,
          );
          return found?._tag === "Prop" ? found.value : undefined;
        };
        expect(lines).toHaveLength(2);
        const [landed, dispatched] = lines as [number, number];
        expect(prop(landed, "lead")).toBe(clock("2026-12-12T10:05:00Z"));
        expect(prop(landed, "word")).toBe("landed");
        expect(prop(landed, "role")).toBe("token_landed");
        expect(prop(landed, "text")).toBe("its work is in its target · Proving lock on break");
        expect(prop(landed, "detail")).toBe("ts-2");
        // A task the reading does not name shows what happened alone.
        expect(prop(dispatched, "text")).toBe("to sonnet at author");
        expect(prop(dispatched, "role")).toBe("");
        expect(ops.some((op) => op._tag === "Create" && op.tag === "button")).toBe(false);
        wire.event(landed, "click", {});
        yield* quiet();
        expect(commands).toEqual([{ _tag: "PanToTask", project: "demo", id: "ts-2" }]);
        yield* Scope.close(scope, Exit.void);
      }),
  );

  test("a title stays while its task's events show, after the task leaves the floor", () => {
    const shown = [event(5)];
    expect(
      keptTitles({ "ts-5": "gone from the floor", "ts-9": "old" }, { "ts-6": "new" }, shown),
    ).toEqual({
      "ts-5": "gone from the floor",
      "ts-6": "new",
    });
  });
});
