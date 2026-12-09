import { describe, expect, test } from "bun:test";
import { cardMoves, cardPropsOf } from "./card-props.js";

const box = { project: "p", directory: "/p", tokens: [{ key: "t1", terminal: "term-1" }] };
const chips = [
  { terminal: "term-2", since: 1000 },
  { terminal: "term-3", since: null },
];
const facts = {
  box,
  data: { project: "p" },
  chips,
  spaceIds: ["s1"],
  isLit: null,
  mark: null,
  lineBadge: null,
  badges: new Map([["term-2", { text: "1 GB" }]]),
  glance: (terminal) => (terminal === "term-3" ? "screen" : ""),
  now: 61_000,
  menu: null,
  zoom: 1,
  themed: 0,
};

describe("cardPropsOf", () => {
  test("is plain data that survives a JSON round trip", () => {
    const props = cardPropsOf(facts);
    expect(JSON.parse(JSON.stringify(props))).toEqual(props);
  });

  test("keeps only the badges and previews of its own terminals", () => {
    const props = cardPropsOf(facts);
    expect(props.badges).toEqual({ "term-2": { text: "1 GB" } });
    expect(props.previews).toEqual({ "term-3": "screen" });
  });

  test("ages change as time passes, so a due redraw reaches the card", () => {
    const first = cardPropsOf(facts);
    const later = cardPropsOf({ ...facts, now: 3_700_000 });
    expect(first.ages["term-2"]).not.toBe(later.ages["term-2"]);
  });

  test("with no filter nothing is dimmed", () => {
    const props = cardPropsOf(facts);
    expect(props.dim).toBe(false);
    expect(props.dimmed).toEqual([]);
  });

  test("a filter lighting one terminal dims the other chips; one lighting none dims the card", () => {
    const only = (id) => (...ids) => ids.includes(id);
    const some = cardPropsOf({ ...facts, isLit: only("term-2") });
    expect(some.dim).toBe(false);
    expect(some.dimmed).toEqual(["term-3"]);
    const none = cardPropsOf({ ...facts, isLit: only("elsewhere") });
    expect(none.dim).toBe(true);
    expect(none.dimmed).toEqual(["term-2", "term-3"]);
  });
});

describe("cardMoves", () => {
  const wanted = new Map([
    ["a", { n: 1 }],
    ["b", { n: 2 }],
  ]);

  test("creates the cards it has not got", () => {
    const moves = cardMoves(new Map(), wanted);
    expect(moves.create).toEqual(["a", "b"]);
    expect(moves.update).toEqual([]);
    expect(moves.release).toEqual([]);
  });

  test("leaves a card whose props did not change alone", () => {
    const known = new Map(cardMoves(new Map(), wanted).stamps);
    expect(cardMoves(known, wanted)).toMatchObject({ create: [], update: [], release: [] });
  });

  test("updates a changed card and releases one that left", () => {
    const known = new Map([...cardMoves(new Map(), wanted).stamps, ["gone", "{}"]]);
    const next = new Map([
      ["a", { n: 1 }],
      ["b", { n: 3 }],
    ]);
    const moves = cardMoves(known, next);
    expect(moves.update).toEqual(["b"]);
    expect(moves.release).toEqual(["gone"]);
  });
});
