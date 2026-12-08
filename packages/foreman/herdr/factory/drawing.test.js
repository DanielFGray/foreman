import { test, expect, describe, mock } from "bun:test";

// gpui-kit and gpui-base exist only inside herdr-app; the pure functions under
// test never call them.
mock.module("gpui-kit", () => ({ div: () => ({}), PathBuilder: class {} }));
mock.module("gpui-base", () => ({ h_flex: () => ({}) }));
const { blockStatsOf } = await import("./drawing.js");

const block = (id, kind, extra = {}) => ({ id, kind, x: 0, y: 0, w: 100, h: 40, ...extra });
const token = (node, state, lane = "active") => ({ node, state, lane });
const stat = (node, perHour) => ({ project: "p", node, passed: 1, perHour });
const flags = (stats) => [...stats.values()].map((s) => s.bottleneck);

describe("blockStatsOf", () => {
  test("a composite sums the rates of the blocks it covers", () => {
    const drawing = {
      blocks: [block("c", "composite", { covers: ["c/a", "c/b"] }), block("x", "agent")],
    };
    const stats = blockStatsOf(
      drawing,
      [],
      [stat("c/a", 1), stat("c/b", 2), stat("c", 0.5), stat("x", 4)],
    );
    expect(stats.get("c").perHour).toBe(3.5);
    expect(stats.get("x").perHour).toBe(4);
  });

  test("only waiting tokens count as waiting, including those inside a composite", () => {
    const drawing = { blocks: [block("c", "composite", { covers: ["c/a"] })] };
    const tokens = [token("c/a", "waiting"), token("c", "running"), token("c", "waiting")];
    expect(blockStatsOf(drawing, tokens, []).get("c").waiting).toBe(2);
  });

  test("rate zero beats any finite load", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "check")] };
    const tokens = [token("a", "waiting"), token("a", "waiting"), token("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 0.1)]))).toEqual([false, true]);
  });

  test("larger queue per rate wins", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "agent")] };
    const tokens = [token("a", "waiting"), token("b", "waiting"), token("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 1), stat("b", 1)]))).toEqual([
      false,
      true,
    ]);
  });

  test("blocks that do no work through runs never win", () => {
    const drawing = {
      blocks: [block("g", "gate"), block("r", "router"), block("l", "land"), block("a", "agent")],
    };
    const tokens = [
      token("g", "waiting"),
      token("r", "waiting"),
      token("l", "waiting"),
      token("a", "waiting"),
    ];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 100)]))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  test("a tie goes to the earlier block", () => {
    const drawing = { blocks: [block("a", "agent"), block("b", "agent")] };
    const tokens = [token("a", "waiting"), token("b", "waiting")];
    expect(flags(blockStatsOf(drawing, tokens, [stat("a", 1), stat("b", 1)]))).toEqual([
      true,
      false,
    ]);
  });

  test("nothing waiting means no bottleneck", () => {
    const drawing = { blocks: [block("a", "agent")] };
    expect(flags(blockStatsOf(drawing, [token("a", "running")], [stat("a", 0)]))).toEqual([false]);
  });
});
