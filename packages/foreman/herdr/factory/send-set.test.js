import { describe, expect, test } from "bun:test";
import { confirmLines, offerOf, pickedAfter, picksIn, sendSetOf } from "./send-set.js";

const item = (id, waitsFor = [], extra = {}) => ({
  id,
  title: `title ${id}`,
  type: "task",
  status: "open",
  waitsFor,
  modes: [],
  ...extra,
});
const graph = (items, heldSteps = ["author"]) => ({
  project: "p",
  items,
  edges: [],
  steps: [],
  heldSteps,
});
const ids = (tasks) => tasks.map((task) => task.id);

describe("pickedAfter", () => {
  test("a click picks one task, replacing the others", () => {
    expect([...pickedAfter(new Set(["a", "b"]), "c", false)]).toEqual(["c"]);
  });
  test("a click on the only pick clears it", () => {
    expect(pickedAfter(new Set(["a"]), "a", false).size).toBe(0);
  });
  test("a click on one of several picks keeps only it", () => {
    expect([...pickedAfter(new Set(["a", "b"]), "a", false)]).toEqual(["a"]);
  });
  test("shift adds and removes", () => {
    expect([...pickedAfter(new Set(["a"]), "b", true)]).toEqual(["a", "b"]);
    expect([...pickedAfter(new Set(["a", "b"]), "a", true)]).toEqual(["b"]);
  });
});

describe("picksIn", () => {
  test("drops a pick that left the graph", () => {
    expect([...picksIn(new Set(["a", "gone"]), graph([item("a")]))]).toEqual(["a"]);
  });
});

describe("sendSetOf", () => {
  test("an unlocked pick is the whole set", () => {
    expect(ids(sendSetOf(new Set(["a"]), graph([item("a"), item("b")])))).toEqual(["a"]);
  });

  test("a locked pick brings every prerequisite, transitively, prerequisites first", () => {
    const g = graph([item("c", ["b"]), item("b", ["a"]), item("a"), item("z")]);
    expect(ids(sendSetOf(new Set(["c"]), g))).toEqual(["a", "b", "c"]);
  });

  test("a task reached twice is listed once", () => {
    const g = graph([item("d", ["b", "c"]), item("b", ["a"]), item("c", ["a"]), item("a")]);
    expect(ids(sendSetOf(new Set(["d", "b"]), g))).toEqual(["a", "b", "c", "d"]);
  });

  test("a prerequisite outside the graph is listed by id", () => {
    const tasks = sendSetOf(new Set(["a"]), graph([item("a", ["far"])]));
    expect(tasks).toEqual([
      { id: "far", title: null, outside: true },
      { id: "a", title: "title a", outside: false },
    ]);
  });

  test("a task whose scopes already run every held step is left out", () => {
    const g = graph([
      item("b", ["a"]),
      item("a", [], { modes: [{ step: "author", mode: "on", scope: "ep" }] }),
    ]);
    expect(ids(sendSetOf(new Set(["b"]), g))).toEqual(["b"]);
  });

  test("a task whose own mode is off is not left out, and neither is one whose scope narrows", () => {
    const g = graph([
      item("a", [], { modes: [{ step: "author", mode: "off", scope: "a" }] }),
      item("e", [], { modes: [{ step: "author", mode: "off", scope: "ep" }] }),
    ]);
    expect(ids(sendSetOf(new Set(["a", "e"]), g))).toEqual(["a", "e"]);
  });

  test("a cycle ends", () => {
    const g = graph([item("a", ["b"]), item("b", ["a"])]);
    expect(ids(sendSetOf(new Set(["a"]), g)).sort()).toEqual(["a", "b"]);
  });
});

describe("confirmLines", () => {
  test("a heading with the count, then id and title", () => {
    const tasks = sendSetOf(new Set(["b"]), graph([item("b", ["a"]), item("a")]));
    expect(confirmLines(tasks)).toEqual([
      "This sets the modes of 2 tasks:",
      "a title a",
      "b title b",
    ]);
  });
  test("one task is singular; an outside one says so", () => {
    expect(confirmLines([{ id: "far", title: null, outside: true }])).toEqual([
      "This sets the modes of 1 task:",
      "far (outside this view)",
    ]);
  });
});

describe("offerOf", () => {
  test("send is open for an unmarked pick", () => {
    expect(offerOf(graph([item("a")]), new Set(["a"]))).toEqual({ send: { why: null }, revoke: [] });
  });
  test("no held step left says why", () => {
    expect(offerOf(graph([item("a")], []), new Set(["a"])).send.why).toContain("already on");
  });
  test("no pick says how to pick", () => {
    expect(offerOf(graph([item("a")]), new Set()).send.why).toContain("Click");
  });
  test("a pick whose own scope holds a mode offers clear, and send stays open", () => {
    const g = graph([item("a", [], { modes: [{ step: "author", mode: "off", scope: "a" }] })]);
    expect(offerOf(g, new Set(["a"]))).toMatchObject({ revoke: ["a"], send: { why: null } });
  });
  test("a mode another scope set is not clearable from this card", () => {
    const g = graph([item("a", [], { modes: [{ step: "author", mode: "on", scope: "ep" }] })]);
    expect(offerOf(g, new Set(["a"])).revoke).toEqual([]);
  });
});
