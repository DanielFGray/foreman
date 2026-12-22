import { expect, test } from "@effect/vitest";
import { drawing, layout, height } from "./layout.ts";
import { sample } from "./sample.ts";
import { NO_FILTER, choicesOf, rowsOf, scopeOf } from "./state.ts";

const filter = NO_FILTER;
const studio = ["Studio"];
test("filtering reflows visible dependencies and keeps the fleet ranks", () => {
  for (const priority of [false, true]) {
    const tree = layout(sample, studio, filter, priority);
    expect(tree.ready.map((t) => t.id)).toEqual(["a", "f", "b"]);
    const draw = drawing(tree, 900, { x: 0, y: 0 }, priority);
    const ready = draw.shapes.flatMap((s) =>
      s._tag === "Rect" && s.tip?.endsWith("ready") ? [s] : [],
    );
    expect(ready.length).toBe(3);
    for (const axis of ["x", "y"] as const) {
      const positions = ready.map((r) => r[axis] + (axis === "x" ? r.w : r.h) / 2);
      expect(Math.min(...positions) + Math.max(...positions)).toBe(axis === "x" ? 900 : height);
    }
    expect(draw.shapes.some((s) => s._tag === "Text" && s.text.startsWith("#1 "))).toBe(true);
    expect(tree.nodes.has("i")).toBe(false);
    expect(layout(sample, studio, { ...filter, done: false }, priority).nodes.has("e")).toBe(false);
    for (const scope of [[], ["Hosting", "Studio"]]) {
      const wide = layout(sample, scope, filter, priority);
      expect(wide.links.some((l) => l.from.task.id === "g" && l.to.task.id === "i")).toBe(true);
    }
    const search = layout(sample, studio, { ...filter, query: "FOCUS" }, priority);
    expect([...search.nodes.keys()]).toEqual(["d"]);
    expect(search.nodes.get("d")).toMatchObject({ x: 0, y: 28 });
    expect(tree.nodes.get("d")).not.toMatchObject({ x: 0, y: 28 });
    expect([
      ...layout(
        sample,
        studio,
        { ...filter, label: "design", epic: "ep1", status: "ready", priority: "2" },
        priority,
      ).nodes.keys(),
    ]).toEqual(["b"]);
  }
  expect(
    drawing(layout(sample, studio, filter, false), 900, { x: 0, y: 0 }, false).shapes.some(
      (s) => s._tag === "Rect" && s.tip?.includes("2 open · 1 in_progress · 1 blocked · 1 done"),
    ),
  ).toBe(true);
});

test("the list and the graph read one filter: the same tasks, the epics aside", () => {
  const narrow = { ...filter, label: "design", status: "ready" };
  const rows = rowsOf(sample, studio, narrow).map((task) => task.id);
  const nodes = [...layout(sample, studio, narrow, false).nodes.keys()];
  expect(rows).toEqual(["a", "f", "b"]);
  // The list orders by the dispatch queue; the graph orders by lane.
  expect(nodes.toSorted()).toEqual(rows.toSorted());
  // An epic is a node of the graph and a filter of the list, never a row.
  const all = rowsOf(sample, studio, filter).map((task) => task.id);
  expect(all).not.toContain("ep1");
  expect([...layout(sample, studio, filter, false).nodes.keys()]).toContain("ep1");
});

test("the panel shows the camera's project and the pinned ones, only when they are known", () => {
  const known = ["Studio", "Hosting", "Other"];
  expect(scopeOf(null, [], known)).toEqual([]);
  expect(scopeOf("Studio", [], known)).toEqual(["Studio"]);
  expect(scopeOf("Studio", ["Hosting", "Studio"], known)).toEqual(["Studio", "Hosting"]);
  expect(scopeOf("Elsewhere", ["Hosting"], known)).toEqual(["Hosting"]);
  expect(scopeOf("Elsewhere", [], known)).toEqual([]);
});

test("each select offers what the tasks in scope hold", () => {
  const choices = choicesOf(sample, studio);
  expect(choices.status).toEqual(["blocked", "done", "draft", "in_progress", "open", "ready"]);
  expect(choices.label).toEqual(["design"]);
  expect(choices.epic.map((epic) => epic.id)).toEqual(["ep1", "ep2"]);
  expect(choicesOf(sample, []).label).toEqual(["design", "infra"]);
});
