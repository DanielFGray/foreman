import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Equal, Option, Stream, SubscriptionRef } from "effect";
import type { FleetEvent } from "foreman/fleet-events";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { boxOf, reading, token } from "../dashboard/fixtures.ts";
import { AlertFeed, FEED_LENGTH, clock, keptTitles, withEvent } from "./index.ts";
import { until, waitFor } from "foreman/test-wait";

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

  it.live("a row is one line, newest first, and a click selects its task", () =>
    Effect.gen(function* () {
      const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
      const feed = yield* drawn(
        AlertFeed(
          Stream.make(
            event(1, { kind: "dispatched", text: "to sonnet at author" }),
            event(2, { text: "its work is in its target" }),
          ),
          Stream.make(
            reading([boxOf("demo", [token({ key: "ts-2", label: "Proving lock on break" })])]),
          ),
          selection,
        ),
      );
      const rows = () => feed.elements("line").map(({ props }) => props);
      yield* until(() => String(rows()[0]?.["text"]).endsWith("Proving lock on break"));
      expect(rows()).toMatchObject([
        {
          lead: clock("2026-12-12T10:05:00Z"),
          word: "landed",
          role: "ok",
          text: "its work is in its target · Proving lock on break",
          detail: "ts-2",
        },
        // A task the reading does not name shows what happened alone.
        { word: "dispatched", role: "", text: "to sonnet at author", detail: "ts-1" },
      ]);
      feed.elements("line")[0]?.send("click", {});
      const task = Option.some({ _tag: "Task", project: "demo", id: "ts-2" });
      yield* waitFor(Effect.map(SubscriptionRef.get(selection), (now) => Equal.equals(now, task)));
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
