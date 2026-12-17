import { describe, expect, test } from "@effect/vitest";
import { Schema } from "effect";
import {
  LAUNCHERS as FLOOR_LAUNCHERS,
  MEASURES as FLOOR_MEASURES,
  RANGES as FLOOR_RANGES,
} from "foreman-herdr/chart-rules";
import { PRODUCTION } from "foreman-herdr/production-fixture";
import { ProductionView } from "foreman/production-view";
import {
  GRAPH_H,
  GRAPH_W,
  LAUNCHERS,
  MEASURES,
  RANGES,
  TOP,
  blockLines,
  graphShapes,
  rowRole,
  rowsOf,
} from "./state.ts";

const view = Schema.decodeUnknownSync(ProductionView)(PRODUCTION);

describe("the filters", () => {
  test("are the floor's own lists", () => {
    expect(String(RANGES)).toBe(String(FLOOR_RANGES));
    expect(String(LAUNCHERS)).toBe(String(FLOOR_LAUNCHERS));
    expect(String(MEASURES)).toBe(String(FLOOR_MEASURES));
  });
});

describe("rowRole", () => {
  test("is stable per key and names a canvas colour role", () => {
    expect(rowRole("step:landed")).toBe(rowRole("step:landed"));
    expect(rowRole("step:landed")).toMatch(/^(bright_)?(red|green|yellow|blue|magenta|cyan)$/);
  });
});

describe("graphShapes", () => {
  const { production, consumption } = rowsOf(view, "cost");
  const picked = new Set(["step:landed", consumption[0]?.key ?? ""]);
  const shapes = graphShapes(view, [...production, ...consumption], picked, "cost", "24h");

  test("draws one line per picked row, inside the graph's box", () => {
    const lines = shapes.flatMap((shape) => (shape._tag === "Polyline" ? [shape] : []));
    expect(lines).toHaveLength(2);
    for (const line of lines)
      for (const [x, y] of line.points) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(GRAPH_W);
        expect(y).toBeGreaterThanOrEqual(TOP);
        expect(y).toBeLessThanOrEqual(TOP + GRAPH_H);
      }
  });

  test("labels each side's scale and the range's ends", () => {
    const words = shapes.flatMap((shape) => (shape._tag === "Text" ? [shape.text] : []));
    expect(words.some((text) => text.startsWith("max "))).toBe(true);
    expect(words.length).toBeGreaterThanOrEqual(4);
  });

  test("says when nothing is picked", () => {
    const none = graphShapes(view, [...production, ...consumption], new Set(), "cost", "24h");
    expect(none.some((shape) => shape._tag === "Text" && shape.text === "nothing picked")).toBe(
      true,
    );
  });
});

describe("blockLines", () => {
  test("lists the busiest block first, and nothing without a reading", () => {
    expect(blockLines(null)).toEqual([]);
    const lines = blockLines(view);
    expect(lines).toHaveLength(view.blocks.length);
    const busiest = [...view.blocks].sort((a, b) => b.passed - a.passed)[0];
    expect(lines[0]).toContain(`${busiest?.passed} passed`);
  });
});
