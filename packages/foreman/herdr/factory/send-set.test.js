import { describe, expect, test } from "bun:test";
import { confirmLines, grantSetOf, offerOf, pickedAfter, picksIn } from "./grant-set.js";

const item = (id, waitsFor = [], extra = {}) => ({
  id,
  title: `title ${id}`,
  type: "task",
  status: "open",
  waitsFor,
  grant: null,
  ...extra,
});
const graph = (items, grantSteps = ["author"]) => ({ project: "p", items, edges: [], steps: [], grantSteps });
const granted = { scope: "x", steps: ["author"], left: null };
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

describe("grantSetOf", () => {
  test("an unlocked pick is the whole set", () => {
    expect(ids(grantSetOf(new Set(["a"]), graph([item("a"), item("b")])))).toEqual(["a"]);
  });

  test("a locked pick brings every prerequisite, transitively, prerequisites first", () => {
    const g = graph([item("c", ["b"]), item("b", ["a"]), item("a"), item("z")]);
    expect(ids(grantSetOf(new Set(["c"]), g))).toEqual(["a", "b", "c"]);
  });

  test("a task reached twice is listed once", () => {
    const g = graph([item("d", ["b", "c"]), item("b", ["a"]), item("c", ["a"]), item("a")]);
    expect(ids(grantSetOf(new Set(["d", "b"]), g))).toEqual(["a", "b", "c", "d"]);
  });

  test("a prerequisite outside the graph is listed by id", () => {
    const tasks = grantSetOf(new Set(["a"]), graph([item("a", ["far"])]));
    expect(tasks).toEqual([
      { id: "far", title: null, outside: true },
      { id: "a", title: "title a", outside: false },
    ]);
  });

  test("a task that is already granted is left out", () => {
    const g = graph([item("b", ["a"]), item("a", [], { grant: granted })]);
    expect(ids(grantSetOf(new Set(["b"]), g))).toEqual(["b"]);
  });

  test("a cycle ends", () => {
    const g = graph([item("a", ["b"]), item("b", ["a"])]);
    expect(ids(grantSetOf(new Set(["a"]), g)).sort()).toEqual(["a", "b"]);
  });
});

describe("confirmLines", () => {
  test("a heading with the count, then id and title", () => {
    const tasks = grantSetOf(new Set(["b"]), graph([item("b", ["a"]), item("a")]));
    expect(confirmLines(tasks)).toEqual(["This grants 2 tasks:", "a title a", "b title b"]);
  });
  test("one task is singular; an outside one says so", () => {
    expect(confirmLines([{ id: "far", title: null, outside: true }])).toEqual([
      "This grants 1 task:",
      "far (outside this view)",
    ]);
  });
});

describe("offerOf", () => {
  test("grant is open for an ungranted pick", () => {
    expect(offerOf(graph([item("a")]), new Set(["a"]))).toEqual({ grant: { why: null }, revoke: [] });
  });
  test("no gated step left to grant says why", () => {
    expect(offerOf(graph([item("a")], []), new Set(["a"])).grant.why).toContain("already on");
  });
  test("no pick says how to pick", () => {
    expect(offerOf(graph([item("a")]), new Set()).grant.why).toContain("Click");
  });
  test("a granted pick offers revoke and nothing to grant", () => {
    const g = graph([item("a", [], { grant: granted })]);
    expect(offerOf(g, new Set(["a"]))).toMatchObject({ revoke: ["a"] });
    expect(offerOf(g, new Set(["a"])).grant.why).toContain("already granted");
  });
});
