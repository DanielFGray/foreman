import { describe, expect, test } from "bun:test";
import { PRODUCTION } from "./production-fixture.js";
import {
  colorName,
  consumptionRows,
  coverageText,
  detailLines,
  formatCost,
  formatMinutes,
  formatRate,
  formatTokens,
  graphLines,
  niceCeil,
  productionRows,
  seriesPoints,
  toggled,
  timeLabel,
} from "./chart.js";

describe("niceCeil", () => {
  test("rounds up to 1, 2, 2.5, 5 or 10 times a power of ten", () => {
    expect([0, 1, 1.1, 2.2, 3, 7, 12, 260].map(niceCeil)).toEqual([1, 1, 2, 2.5, 5, 10, 20, 500]);
  });
});

describe("seriesPoints", () => {
  test("spreads buckets across the width and puts max at the top", () => {
    expect(seriesPoints([0, 5, 10], 100, 50, 10)).toEqual([
      [0, 50],
      [50, 25],
      [100, 0],
    ]);
  });
  test("a zero max draws a flat line at the bottom", () => {
    expect(seriesPoints([0, 0], 10, 10, 0)).toEqual([
      [0, 10],
      [10, 10],
    ]);
  });
});

describe("formats", () => {
  test("cost, tokens, minutes, rate", () => {
    expect(formatCost(21.4)).toBe("$21.40");
    expect(formatTokens(12_400_000)).toBe("12.4M");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(3200)).toBe("3.2k");
    expect(formatMinutes(185)).toBe("3h 05m");
    expect(formatMinutes(45)).toBe("45m");
    expect(formatRate(2.1)).toBe("2.1/h");
    expect(formatRate(3)).toBe("3/h");
  });
});

describe("colorName", () => {
  test("is stable per key and an ansi colour", () => {
    expect(colorName("step:landed")).toBe(colorName("step:landed"));
    expect(colorName("waste")).toMatch(/^ansi\d+$/);
  });
});

describe("toggled", () => {
  test("adds, removes, and leaves the original", () => {
    const a = new Set(["x"]);
    expect([...toggled(a, "y")]).toEqual(["x", "y"]);
    expect([...toggled(a, "x")]).toEqual([]);
    expect([...a]).toEqual(["x"]);
  });
});

describe("rows over the fixture", () => {
  test("production rows are the steps then waste", () => {
    expect(productionRows(PRODUCTION).map((r) => r.key)).toEqual([
      "step:authored",
      "step:reviewed",
      "step:checked",
      "step:landed",
      "waste",
    ]);
  });
  test("consumption rows follow the measure", () => {
    const row = PRODUCTION.models[0];
    expect(consumptionRows(PRODUCTION, "tokens")[0].series).toEqual(row.tokens.series);
    expect(consumptionRows(PRODUCTION, "cost")[0].second).toBe(formatCost(row.costUsd.total));
  });
  test("coverage shows only when short", () => {
    expect(coverageText({ covered: 31, of: 40, noun: "report" })).toBe("31/40 report");
    expect(coverageText({ covered: 40, of: 40, noun: "report" })).toBeNull();
    expect(coverageText(null)).toBeNull();
  });
  test("the graph scales each side on its own and labels both", () => {
    const rows = [...productionRows(PRODUCTION), ...consumptionRows(PRODUCTION, "cost")];
    const last = rows.at(-1).key;
    const { lines, labels } = graphLines(rows, new Set(["step:landed", last]), "cost", 100, 50);
    expect(lines.map((l) => l.key)).toEqual(["step:landed", last]);
    expect(labels).toHaveLength(2);
    for (const line of lines) expect(line.points).toHaveLength(60);
  });
  test("details name parts, run time and the waste split", () => {
    const lines = detailLines(PRODUCTION, new Set(["step:reviewed", "waste"]));
    expect(lines[0]).toContain("approved 50");
    expect(lines[0]).toContain("p50");
    expect(lines[0]).toContain("total 5h 10m");
    expect(lines[1].startsWith("waste:")).toBe(true);
  });
});

describe("timeLabel", () => {
  test("the two ends of a 24h range read differently", () => {
    const to = Date.UTC(2026, 11, 8, 15, 3);
    expect(timeLabel(to - 24 * 3600 * 1000, "24h")).not.toBe(timeLabel(to, "24h"));
  });
});
