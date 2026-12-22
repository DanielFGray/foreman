import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import {
  arrivals,
  fold,
  queueOf,
  stateOf,
  urgencyOf,
  type Known,
  type Terminal,
} from "./attention.ts";

const term = (
  address: string,
  state: string | undefined,
  options: { turn?: number; seen?: number; at?: number; where?: string } = {},
): Terminal => ({
  address,
  labels: {
    ...(options.where === undefined ? {} : { where: options.where }),
    ...(options.seen === undefined ? {} : { "herdr.seen": String(options.seen) }),
  },
  turn: options.turn ?? 0,
  status: state === undefined ? null : { state },
  status_ms: options.at ?? 0,
});

const known = (...terminals: ReadonlyArray<Terminal>): Known =>
  new Map(terminals.map((t) => [t.address, t]));

const event = (type: string, terminal: string, data: object) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, data, seq: 1 } });

describe("what needs the operator", () => {
  test("blocked and error always do; a done does until its turn is seen", () => {
    expect(urgencyOf(term("t1", "blocked", { turn: 5, seen: 5 }))).toBe("blocked");
    expect(urgencyOf(term("t1", "error"))).toBe("blocked");
    expect(urgencyOf(term("t1", "done", { turn: 5, seen: 4 }))).toBe("done");
    expect(urgencyOf(term("t1", "done", { turn: 5, seen: 5 }))).toBeUndefined();
    expect(urgencyOf(term("t1", "done", { turn: 1 }))).toBe("done");
    expect(urgencyOf(term("t1", "working", { turn: 5 }))).toBeUndefined();
    expect(urgencyOf(term("t1", undefined))).toBeUndefined();
  });

  test("a done the operator has seen reads as idle; a plain string status works", () => {
    expect(stateOf(term("t1", "done", { turn: 2, seen: 2 }))).toBe("idle");
    expect(stateOf({ address: "t1", status: "blocked" })).toBe("blocked");
    expect(
      stateOf({ address: "t1", labels: { "herdr.seen": "x" }, turn: 1, status: { state: "done" } }),
    ).toBe("done");
  });

  test("the queue is oldest first, ties by address", () => {
    const queue = queueOf(
      known(
        term("t1", "blocked", { at: 300 }),
        term("t2", "done", { turn: 2, seen: 0, at: 100 }),
        term("t3", "blocked", { at: 200 }),
        term("t4", "working", { at: 1 }),
        term("t0", "blocked", { at: 200 }),
      ),
    );
    expect(queue.map((item) => item.address)).toEqual(["t2", "t0", "t3", "t1"]);
    expect(queue[0]).toMatchObject({ urgency: "done", since: 100 });
  });

  test("a blocked terminal's item carries its status message; a done's does not", () => {
    const asking = {
      ...term("t1", "blocked", { at: 1 }),
      status: { state: "blocked", msg: "answer: Q? (A · B)" },
    };
    const finished = {
      ...term("t2", "done", { turn: 2, at: 2 }),
      status: { state: "done", msg: "x" },
    };
    const [a, b] = queueOf(known(asking, finished));
    expect(a).toMatchObject({ address: "t1", question: "answer: Q? (A · B)" });
    expect(b).not.toHaveProperty("question");
  });

  test("a title is the herdr-app name, else hc's, else the address", () => {
    const [a, b, c] = queueOf(
      known(
        { ...term("t1", "blocked", { where: "proj / 2", at: 1 }), name: "x" },
        { ...term("t2", "blocked", { at: 2 }), name: "named" },
        term("t3", "blocked", { at: 3 }),
      ),
    );
    expect([a?.title, b?.title, c?.title]).toEqual(["proj / 2", "named", "t3"]);
  });
});

describe("alerts", () => {
  const waiting = queueOf(
    known(term("t1", "blocked", { at: 300 }), term("t2", "done", { turn: 2, seen: 0, at: 100 })),
  );

  test("the first reading is a baseline and raises nothing", () => {
    const first = arrivals(Option.none(), waiting);
    expect(first.raised).toEqual([]);
    expect(first.noted.size).toBe(2);
  });

  test("an unchanged reading raises nothing; a new wait raises once", () => {
    const base = arrivals(Option.none(), waiting).noted;
    expect(arrivals(Option.some(base), waiting).raised).toEqual([]);
    const more = [...waiting, ...queueOf(known(term("t4", "done", { turn: 1, seen: 0, at: 400 })))];
    expect(
      arrivals(Option.some(base), more).raised.map((item) => [item.address, item.urgency]),
    ).toEqual([["t4", "done"]]);
  });

  test("a block that began again raises again; a seen done leaves the noted set", () => {
    const base = arrivals(Option.none(), waiting).noted;
    const later = queueOf(
      known(term("t1", "blocked", { at: 301 }), term("t2", "done", { turn: 2, seen: 2, at: 100 })),
    );
    const result = arrivals(Option.some(base), later);
    expect(result.raised.map((item) => item.address)).toEqual(["t1"]);
    expect(result.noted.has("t2")).toBe(false);
  });

  test("a terminal that needed you, was answered and needs you again raises again", () => {
    const base = arrivals(Option.none(), waiting).noted;
    const answered = arrivals(
      Option.some(base),
      queueOf(known(term("t1", "working"), term("t2", "idle"))),
    );
    expect(answered.noted.size).toBe(0);
    expect(
      arrivals(Option.some(answered.noted), waiting)
        .raised.map((item) => item.address)
        .sort(),
    ).toEqual(["t1", "t2"]);
  });

  test("an error raises as blocked", () => {
    const base = arrivals(Option.none(), []).noted;
    expect(
      arrivals(Option.some(base), queueOf(known(term("t9", "error", { at: 5 })))).raised[0]
        ?.urgency,
    ).toBe("blocked");
  });
});

describe("following hc events", () => {
  test("a snapshot, then created, status, labels and finished events", () => {
    let state: Known = new Map();
    state = fold(state, JSON.stringify({ terminals: [{ address: "t1", turn: 0, labels: {} }] }));
    expect([...state.keys()]).toEqual(["t1"]);
    state = fold(state, event("status", "t1", { status: { state: "working" }, status_ms: 5 }));
    expect(stateOf(state.get("t1")!)).toBe("working");
    state = fold(
      state,
      event("status", "t1", { status: { state: "done" }, status_ms: 9, turn: 1 }),
    );
    expect(urgencyOf(state.get("t1")!)).toBe("done");
    state = fold(state, event("labels", "t1", { labels: { "herdr.seen": "1" } }));
    expect(urgencyOf(state.get("t1")!)).toBeUndefined();
    state = fold(state, event("created", "t2", { address: "t2", status: { state: "blocked" } }));
    expect(urgencyOf(state.get("t2")!)).toBe("blocked");
    state = fold(state, event("finished", "t2", {}));
    expect(state.has("t2")).toBe(false);
  });

  test("a line it cannot read, an event about an unknown terminal and a heartbeat change nothing", () => {
    const state = known(term("t1", "idle"));
    expect(fold(state, "not json")).toBe(state);
    expect(fold(state, event("status", "t9", { status: { state: "blocked" } }))).toBe(state);
    expect(fold(state, JSON.stringify({ method: "heartbeat" }))).toBe(state);
  });
});

test("a terminal with the checkup label is marked as the checkup", () => {
  const line = JSON.stringify({
    terminals: [
      { address: "t1", status: { state: "blocked" }, labels: { "fm.checkup": "2026-01-02" } },
      { address: "t2", status: { state: "blocked" }, labels: {} },
    ],
  });
  expect(queueOf(fold(new Map(), line)).map((item) => [item.address, item.checkup])).toEqual([
    ["t1", true],
    ["t2", undefined],
  ]);
});
