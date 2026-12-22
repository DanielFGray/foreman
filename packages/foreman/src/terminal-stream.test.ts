import { describe, expect, test } from "@effect/vitest";
import { gridOf } from "./terminal-stream.ts";

const snapshot = (terminals: ReadonlyArray<object>) =>
  `${JSON.stringify({ channel: null, seq: 1, terminals })}\n{"seq":2}\n`;

describe("gridOf", () => {
  test("reads the grid of the named terminal from the snapshot's first line", () => {
    const text = snapshot([
      { address: "t1", cols: 80, rows: 24 },
      { address: "t318", cols: 82, rows: 43 },
    ]);
    expect(gridOf(text, "t318")).toEqual({ cols: 82, rows: 43 });
  });

  test("names no grid for a terminal the snapshot does not hold", () => {
    expect(gridOf(snapshot([{ address: "t1", cols: 80, rows: 24 }]), "t2")).toBeUndefined();
  });

  test("names no grid when the first line is not a snapshot", () => {
    expect(gridOf("not json\n", "t1")).toBeUndefined();
  });
});
