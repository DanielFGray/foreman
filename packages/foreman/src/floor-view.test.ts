import { describe, expect, test } from "@effect/vitest";
import type { FactoryBox, FactoryToken } from "./factory-view.ts";
import { FLOOR_PAD, projectFloor, stallText } from "./floor-view.ts";
import type { DrawingView } from "./pipeline-view.ts";

const block = (id: string, x: number, y: number) => ({
  id,
  kind: "agent",
  icon: "",
  summary: "",
  facing: "right",
  x,
  y,
  w: 100,
  h: 40,
});

const drawing = (blocks: ReadonlyArray<ReturnType<typeof block>>) =>
  ({ flow: "across", width: 0, height: 0, blocks, wires: [] }) as unknown as DrawingView;

const token = (key: string, node: string | null, state = "running") =>
  ({
    key,
    label: key,
    project: "amux",
    parent: null,
    lane: "working",
    state,
    node,
  }) as unknown as FactoryToken;

const box = (tokens: ReadonlyArray<FactoryToken>) =>
  ({ project: "amux", tokens }) as unknown as FactoryBox;

describe("projectFloor", () => {
  test("the region is the blocks' bounds, padded by the floor pad", () => {
    const floor = projectFloor(box([]), drawing([block("a", 0, 0), block("b", 200, 100)]));
    expect(floor.region).toEqual({
      x: -FLOOR_PAD,
      y: -FLOOR_PAD,
      w: 300 + FLOOR_PAD * 2,
      h: 140 + FLOOR_PAD * 2,
    });
  });

  test("a block keeps the drawing's rectangle", () => {
    const floor = projectFloor(box([]), drawing([block("a", 10, 20)]));
    expect(floor.blocks).toEqual([
      { id: "a", kind: "agent", rect: { x: 10, y: 20, w: 100, h: 40 } },
    ]);
  });

  test("a token stands at the centre of the block it names", () => {
    const floor = projectFloor(
      box([token("t1", "b")]),
      drawing([block("a", 0, 0), block("b", 200, 100)]),
    );
    expect(floor.tokens[0]).toMatchObject({ key: "t1", at: { x: 250, y: 120 } });
  });

  test("a token with no block (blocked or landed) has no position", () => {
    const floor = projectFloor(box([token("t2", null, "blocked")]), drawing([block("a", 0, 0)]));
    expect(floor.tokens[0]).toMatchObject({ key: "t2", at: null });
  });

  test("a token naming a block the drawing lacks has no position", () => {
    const floor = projectFloor(box([token("t3", "gone")]), drawing([block("a", 0, 0)]));
    expect(floor.tokens[0]?.at).toBeNull();
  });

  test("a project with no drawn blocks gets an empty region, padded", () => {
    const floor = projectFloor(box([]), drawing([]));
    expect(floor.region).toEqual({
      x: -FLOOR_PAD,
      y: -FLOOR_PAD,
      w: FLOOR_PAD * 2,
      h: FLOOR_PAD * 2,
    });
  });
});

describe("stallText", () => {
  const clock = (iso: string) => `at ${iso}`;
  test("says each stall in one line", () => {
    expect(stallText({ _tag: "working" }, clock)).toBe("working");
    expect(stallText({ _tag: "no-input", waiting: 0, why: null }, clock)).toBe("no input");
    expect(stallText({ _tag: "no-input", waiting: 2, why: "no free slot" }, clock)).toBe(
      "no input: 2 held, no free slot",
    );
    expect(stallText({ _tag: "output-full", waitsOn: "landing" }, clock)).toBe(
      "output full: waits on landing",
    );
    expect(stallText({ _tag: "no-power", accounts: ["a", "b"], freeAt: null }, clock)).toBe(
      "no power: a, b, return unknown",
    );
    expect(
      stallText({ _tag: "no-power", accounts: ["a"], freeAt: "2026-12-19T03:00:00.000Z" }, clock),
    ).toBe("no power: a, back at 2026-12-19T03:00:00.000Z");
  });
});
