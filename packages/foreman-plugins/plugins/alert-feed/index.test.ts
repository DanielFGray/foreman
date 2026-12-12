import { describe, expect, test } from "bun:test";
import { Effect, Exit, Scope, Stream } from "effect";
import type { FleetEvent } from "foreman/fleet-events";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { AlertFeed, FEED_LENGTH, withEvent } from "./index.ts";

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

  test("a row names the event, and a click flies to its task", async () => {
    const commands: Array<unknown> = [];
    const ops: Array<Op> = [];
    const wire = makeWireHost((sent) => ops.push(...sent));
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(
      viewOf(
        "alert-feed",
        "hud.right",
        AlertFeed(Stream.make(event(1, { kind: "dispatched", text: "author sonnet" }), event(2))),
      )
        .mount(wire, { ...NO_CANVAS, command: (c) => Effect.sync(() => void commands.push(c)) })
        .pipe(Effect.provideService(Scope.Scope, scope)),
    );
    await Effect.runPromise(Effect.sleep("30 millis"));
    const texts = ops.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? [op.text] : [],
    );
    expect(texts.some((text) => text.endsWith("dispatched ts-1: author sonnet"))).toBe(true);
    expect(texts.some((text) => text.endsWith("landed ts-2: landed 2"))).toBe(true);
    const buttons = ops.flatMap((op) =>
      op._tag === "Create" && op.tag === "button" ? [op.id] : [],
    );
    expect(buttons).toHaveLength(2);
    wire.event(buttons[0]!, "click", {});
    await Effect.runPromise(Effect.sleep("30 millis"));
    expect(commands).toEqual([{ _tag: "PanToTask", project: "demo", id: "ts-2" }]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
