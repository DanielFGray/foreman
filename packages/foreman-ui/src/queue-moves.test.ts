import { describe, expect, it } from "vitest";
import { queueMoveTargets } from "./queue-moves.ts";

describe("queueMoveTargets", () => {
  // The policy queue is [ts-a, ts-b (another project), ts-c]: the page shows places 1 and 3.
  it("steps past the visible neighbour, over a hidden entry", () => {
    expect(queueMoveTargets([1, 3], 1)).toEqual({ up: null, down: 3 });
    expect(queueMoveTargets([1, 3], 3)).toEqual({ up: 1, down: null });
  });

  it("finds the nearest visible neighbour on each side", () => {
    expect(queueMoveTargets([1, 2, 5, 7], 5)).toEqual({ up: 2, down: 7 });
  });

  it("has no move for an only entry", () => {
    expect(queueMoveTargets([4], 4)).toEqual({ up: null, down: null });
  });
});
