import { describe, expect, test } from "bun:test";
import { colorsFor, labelArgs, localId, machineOf, moveTarget, movableSpaces, pickTab } from "./move-pane.js";

const space = (over = {}) => ({
  id: "s1",
  name: "foreman",
  machine: null,
  tabs: [{ id: "t1", name: "main", active: true }],
  ...over,
});

describe("machineOf and localId", () => {
  test("a remote address names its machine, a local one has none", () => {
    expect(machineOf("box/t8")).toBe("box");
    expect(machineOf("t8")).toBeNull();
  });

  test("labels take the terminal's own local id on its machine", () => {
    expect(localId("box/t8", "box")).toBe("t8");
    expect(localId("t8", null)).toBe("t8");
  });
});

describe("labelArgs", () => {
  test("a local terminal is labelled by hc here", () => {
    expect(labelArgs(null, "t8", "s2", "t3")).toEqual({
      on: null,
      args: ["label", "t8", "herdr.space=s2", "herdr.tab=t3"],
    });
  });

  test("a remote terminal is labelled by hc on its machine, with local ids", () => {
    expect(labelArgs("box", "box/t8", "box/s2", "box/t3")).toEqual({
      on: "box",
      args: ["label", "t8", "herdr.space=s2", "herdr.tab=t3"],
    });
  });
});

describe("movableSpaces", () => {
  const spaces = [
    space({ id: "s1", name: "foreman" }),
    space({ id: "s2", name: "Foreman docs" }),
    space({ id: "s3", name: "scratch" }),
    space({ id: "s4", name: "foreman remote", machine: "box" }),
  ];

  test("lists the other spaces on the terminal's machine", () => {
    expect(movableSpaces(spaces, { machine: null, sourceSpaceId: "s1", filter: "" }).map((s) => s.id)).toEqual([
      "s2",
      "s3",
    ]);
  });

  test("a filter matches names without case", () => {
    expect(movableSpaces(spaces, { machine: null, sourceSpaceId: "s1", filter: "docs" }).map((s) => s.id)).toEqual([
      "s2",
    ]);
  });
});

describe("pickTab", () => {
  const target = space({
    tabs: [
      { id: "t1", name: "one", active: false },
      { id: "t2", name: "two", active: true },
    ],
  });

  test("a named tab is picked by id, else the active tab, else the first", () => {
    expect(pickTab(target, "t1").id).toBe("t1");
    expect(pickTab(target, undefined).id).toBe("t2");
    expect(pickTab(space({ tabs: [{ id: "t9", name: "x" }] }), undefined).id).toBe("t9");
  });

  test("an unknown tab id gives null", () => {
    expect(pickTab(target, "t404")).toBeNull();
  });
});

describe("colorsFor", () => {
  const spaces = [space({ id: "s1" }), space({ id: "s2" }), space({ id: "~", name: "~" })];

  test("a space without a color takes the theme color fewest spaces use, once", () => {
    const { colors, changed } = colorsFor(spaces, { s1: "ansi6" });
    expect(colors).toEqual({ s1: "ansi6", s2: "ansi3" });
    expect(changed).toBe(true);
    expect(colorsFor(spaces, colors)).toEqual({ colors, changed: false });
  });

  test("a saved color of a space that is gone is dropped", () => {
    const { colors } = colorsFor([space({ id: "s2" })], { s1: "ansi6", s2: "#112233" });
    expect(colors).toEqual({ s2: "#112233" });
  });
});

describe("moveTarget", () => {
  const panes = [
    { pane: "p1", terminal: "t1", tab: "tab1" },
    { pane: "p2", terminal: null, tab: "tab1" },
  ];

  test("an explicit pane moves with its own terminal", () => {
    expect(moveTarget({ pane: "p1" }, panes, "t9")).toEqual({ terminal: "t1", pane: "p1" });
  });

  test("a mod pane (no terminal) is never moved as the focused terminal", () => {
    expect(moveTarget({ pane: "p2" }, panes, "t9")).toEqual({ error: "That pane has no terminal to move." });
  });

  test("without props, the focused terminal and its pane are the target", () => {
    expect(moveTarget({}, panes, "t1")).toEqual({ terminal: "t1", pane: "p1" });
    expect(moveTarget({}, panes, null)).toEqual({ error: "No terminal is focused." });
  });
});
