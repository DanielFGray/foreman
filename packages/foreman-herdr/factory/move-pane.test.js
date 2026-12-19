import { describe, expect, test } from "bun:test";
import { labelArgs, localId, machineOf, movableSpaces, pickTab } from "./move-pane.js";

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
      on: undefined,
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
