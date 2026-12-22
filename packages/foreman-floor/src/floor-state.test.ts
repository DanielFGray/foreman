import { describe, expect, test } from "@effect/vitest";
import { box, factory, pipeline, token } from "./fixture.ts";
import { floorOf, floorText } from "./floor-state.ts";
import { extentOf, liveCards, placeCards } from "./placement.ts";

const floorWith = (...tokens: Parameters<typeof box>[1]) => {
  const shop = box("shop", tokens);
  return floorOf(factory(shop), shop, pipeline("shop").drawing);
};

describe("the floor in words", () => {
  test("says what runs where, in which terminal, and why the line waits", () => {
    const floor = floorWith(
      token("q1", "queue"),
      token("a1", "author", "running", "t7"),
      token("b1", null, "blocked"),
    );
    const text = floorText({ _tag: "Shown", floor, projects: ["shop"] }, (iso) => iso);
    expect(text.split("\n")).toEqual([
      "project shop: 1 running, 1 waiting, 1 blocked",
      "slot 1: a1",
      "stage queue: working",
      "stage author: output full: waits on review",
      "stage review: no input",
      "stage proof: working",
      "stage landing: working",
      "block queue (source): 1 waiting",
      "  q1 waiting: Task q1",
      "block author (agent): 1 running",
      "  a1 running in terminal t7: Task a1",
    ]);
  });

  test("names ten tasks of a block, work under way first, and counts the rest", () => {
    const waiting = Array.from({ length: 14 }, (_, i) => token(`q${i}`, "queue"));
    const floor = floorWith(...waiting, token("late", "queue", "running"));
    const text = floorText({ _tag: "Shown", floor, projects: ["shop"] }, (iso) => iso);
    expect(text).toContain(
      "block queue (source): 1 running, 14 waiting\n  late running: Task late\n",
    );
    expect(text).toContain("\n  and 5 more");
  });
});

describe("cards", () => {
  const floor = floorWith(
    token("l1", "land", "running", "t3"),
    token("a1", "author", "running", "t1"),
    token("a2", "author", "running", "t2"),
    token("again", "author", "running", "t1"),
    token("done", null, "landed", "t9"),
  );
  const cards = placeCards(floor);

  test("one for each terminal of a task on the line, in the line's order, clear of it and of each other", () => {
    expect(cards.map(({ address }) => address)).toEqual(["t1", "t2", "t3"]);
    const bottom = floor.region.y + floor.region.h;
    expect(cards.every(({ rect }) => rect.y > bottom)).toBe(true);
    expect(cards.slice(1).every(({ rect }, i) => rect.x >= (cards[i]?.rect.x ?? 0) + rect.w)).toBe(
      true,
    );
    const extent = extentOf(floor, cards);
    expect(
      cards.every(({ rect }) => rect.x >= extent.x && rect.x + rect.w <= extent.x + extent.w),
    ).toBe(true);
  });

  test("a terminal runs in view and large enough, and one that runs stops later than it started", () => {
    const pane = { x: 4000, y: 4000 };
    const at = { x: 250, y: 200 };
    const live = (zoom: number, now: ReadonlyArray<string> = []) => [
      ...liveCards(cards, { at, zoom }, pane, new Set(now)),
    ];
    expect(live(1).toSorted()).toEqual(["t1", "t2", "t3"]);
    expect(live(0.3)).toEqual([]);
    expect(live(0.3, ["t2"])).toEqual(["t2"]);
    expect(live(0.24, ["t2"])).toEqual([]);
    expect([
      ...liveCards(cards, { at: { x: 9999, y: 0 }, zoom: 1 }, { x: 100, y: 100 }, new Set()),
    ]).toEqual([]);
  });
});
