import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Stream, SubscriptionRef } from "effect";
import { until } from "foreman/test-wait";
import { said, type Offer, type OffersFor } from "../../src/offers.ts";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { CommandCard } from "./index.ts";

const task = (id: string): Selectable => ({ _tag: "Task", id, project: "demo" });
const demo: Selectable = { _tag: "Project", name: "demo" };

const offer = (label: string, over: Partial<Offer> = {}): Offer => ({
  key: label,
  label,
  confirm: false,
  needsNotes: false,
  disabled: false,
  run: () => Effect.succeed(said(`${label}: done`)),
  ...over,
});

/** The card on a page, with `selected` picked and each of `sources` offering from a plugin of its own. */
const mounted = (selected: Selectable | null, ...sources: ReadonlyArray<OffersFor>) =>
  Effect.gen(function* () {
    const selection = yield* SubscriptionRef.make(Option.fromNullOr(selected));
    const offers = Stream.make(
      sources.map((value, index) => ({ owner: { id: `plugin ${index}`, generation: 1 }, value })),
    );
    const card = yield* drawn(CommandCard({ selection, offers }));
    return {
      ...card,
      selection,
      select: (next: Selectable) => SubscriptionRef.set(selection, Option.some(next)),
    };
  });

describe("the command card", () => {
  it.live("shows nothing until something is selected; deselect clears it for every panel", () =>
    Effect.gen(function* () {
      const card = yield* mounted(null);
      expect(card.texts()).toEqual([]);
      yield* card.select(task("ts-1"));
      yield* card.click("deselect");
      yield* until(() => card.texts().length === 0);
      expect(yield* SubscriptionRef.get(card.selection)).toEqual(Option.none());
    }),
  );

  it.live(
    "asks each plugin only about what is selected, and drops the last selection's offers",
    () =>
      Effect.gen(function* () {
        const asked: Array<Selectable> = [];
        const card = yield* mounted(task("ts-1"), (selected) => {
          asked.push(selected);
          return Stream.make([offer(selected._tag === "Task" ? selected.id : selected.name)]);
        });
        yield* until(() => card.hasButton("ts-1"));
        yield* card.select(demo);
        yield* until(() => card.hasButton("demo"));
        expect(card.hasButton("ts-1")).toBe(false);
        expect(asked).toEqual([task("ts-1"), demo]);
      }),
  );

  it.live("a plugin that has not answered, or that broke, holds back no other's offers", () =>
    Effect.gen(function* () {
      const card = yield* mounted(
        demo,
        () => Stream.never,
        () => Stream.die("broken"),
        () => Stream.make([offer("open shell")]),
      );
      yield* until(() => card.hasButton("open shell"));
    }),
  );

  it.live("an offer that starts a terminal opens it on the page that asked", () =>
    Effect.gen(function* () {
      const open = offer("open shell", {
        run: () => Effect.succeed({ note: "opened", terminal: Option.some("t9") }),
      });
      const card = yield* mounted(demo, () => Stream.make([open]));
      yield* card.click("open shell");
      yield* until(() => card.texts().includes("opened"));
      expect(card.opened()).toEqual(["t9"]);
    }),
  );

  it.live("an offer that ends work runs at the second click, and says why it failed", () =>
    Effect.gen(function* () {
      let runs = 0;
      const kill = offer("kill", {
        confirm: true,
        run: () => Effect.sync(() => void runs++).pipe(Effect.andThen(Effect.fail("already gone"))),
      });
      const card = yield* mounted(task("ts-1"), () => Stream.make([kill]));
      yield* card.click("kill");
      yield* until(() => card.hasButton("kill?"));
      expect(runs).toBe(0);
      yield* card.click("kill?");
      yield* until(() => card.texts().includes("already gone"));
      expect(runs).toBe(1);
    }),
  );

  it.live("a greyed offer does nothing, and one that warns says so before its second click", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const running = (label: string, over: Partial<Offer>) =>
        offer(label, {
          run: () => Effect.sync(() => void ran.push(label)).pipe(Effect.as(said(label))),
          ...over,
        });
      const card = yield* mounted(task("ts-1"), () =>
        Stream.make([
          running("grey", { disabled: true }),
          running("held", { warn: Effect.succeed("the author step is off; go on?") }),
          running("clear", { warn: Effect.succeed(null) }),
        ]),
      );
      yield* card.click("grey");
      yield* card.click("held");
      yield* until(() => card.texts().includes("the author step is off; go on?"));
      expect(ran).toEqual([]);
      yield* card.click("held?");
      yield* until(() => ran.length === 1);
      yield* card.click("clear");
      yield* until(() => ran.length === 2);
      expect(ran).toEqual(["held", "clear"]);
    }),
  );

  it.live("an offer that takes notes refuses without them, then runs with them", () =>
    Effect.gen(function* () {
      const reject = offer("reject", {
        needsNotes: true,
        run: (notes) => Effect.succeed(said(`rejected: ${notes}`)),
      });
      const card = yield* mounted(task("ts-1"), () => Stream.make([reject]));
      yield* card.click("reject");
      yield* until(() => card.texts().includes("reject needs notes"));
      card.elements("input").forEach((field) => field.send("change", { value: "two defects" }));
      yield* card.click("reject");
      yield* until(() => card.texts().includes("rejected: two defects"));
    }),
  );
});
