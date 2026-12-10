/**
 * What the production plugin draws, as plain values. The rules (which rows
 * the lists hold, their numbers, the graph's scale and series, the colour a row
 * keeps, the detail lines) are the herdr floor's own (`packages/foreman-herdr/factory/chart.js`,
 * imported through `foreman-herdr/chart-rules`), so the floor and the canvas show
 * the same figures. This file maps their answers to the canvas's colour roles
 * and to shapes.
 */
import {
  colorName,
  consumptionRows,
  coverageText,
  detailLines,
  formatMinutes,
  formatRate,
  graphLines,
  productionRows,
  seriesPoints,
  timeLabel,
} from "foreman-herdr/chart-rules";
import type { ProductionView } from "foreman/production-view";
import type { Shape } from "../../src/vocabulary.ts";

// The floor's lists (`chart.js`) are the same as the contract's; a test holds them together.
export { LAUNCHERS, RANGES } from "foreman/production-view";
export const MEASURES = ["cost", "tokens", "minutes"] as const;

export const GRAPH_W = 640;
export const GRAPH_H = 160;
export const SPARK_W = 90;
export const SPARK_H = 18;
/** Rows past this many are counted, not listed: the canvas has no scrolling container yet. */
export const LIST_ROWS = 12;

const ANSI_ROLES = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "bright_black",
  "bright_red",
  "bright_green",
  "bright_yellow",
  "bright_blue",
  "bright_magenta",
  "bright_cyan",
  "bright_white",
] as const;

/** The canvas colour role of a row key: the floor's hue index, named by the canvas's ANSI roles. */
export const rowRole = (key: string): string =>
  ANSI_ROLES[Number((colorName(key) as string).slice("ansi".length))] ?? "text";

export interface Row {
  readonly key: string;
  readonly side: "production" | "consumption";
  readonly name: string;
  readonly total: string;
  readonly second: string;
  readonly series: ReadonlyArray<number>;
  readonly coverage: { covered: number; of: number; noun: string } | null;
}

/** Both lists' rows, production first. */
export const rowsOf = (view: ProductionView | null, measure: string) => ({
  production: productionRows(view) as ReadonlyArray<Row>,
  consumption: consumptionRows(view, measure) as ReadonlyArray<Row>,
});

/** A row's line of text, with the coverage when some runs did not report. */
export const rowText = (row: Row, picked: boolean): string => {
  const short = coverageText(row.coverage) as string | null;
  return [picked ? "[x]" : "[ ]", row.name, row.total, row.second, short ?? ""]
    .filter((part) => part !== "")
    .join("  ");
};

/** A row's small graph over its own series. */
export const sparkShapes = (row: Row): ReadonlyArray<Shape> => [
  {
    _tag: "Polyline",
    points: seriesPoints(row.series, SPARK_W, SPARK_H, Math.max(0, ...row.series)) as Array<
      [number, number]
    >,
    stroke: rowRole(row.key),
  },
];

export const TOP = 16;
export const BOTTOM = 16;

/**
 * The picked rows' lines over the range, one colour per row: a legend above,
 * the y max at the graph's top left, and the range's ends underneath.
 */
export const graphShapes = (
  view: ProductionView,
  rows: ReadonlyArray<Row>,
  picked: ReadonlySet<string>,
  measure: string,
  range: string,
): ReadonlyArray<Shape> => {
  const { lines, labels } = graphLines(rows, picked, measure, GRAPH_W, GRAPH_H) as {
    lines: ReadonlyArray<{ key: string; name: string; points: Array<[number, number]> }>;
    labels: ReadonlyArray<string>;
  };
  const shapes: Array<Shape> = [];
  let x = 0;
  for (const line of lines) {
    const role = rowRole(line.key);
    shapes.push({ _tag: "Rect", x, y: 4, w: 8, h: 8, fill: role });
    shapes.push({ _tag: "Text", x: x + 12, y: 1, text: line.name, fill: "muted", size: 11 });
    x += 24 + line.name.length * 7;
  }
  shapes.push(
    { _tag: "Rect", x: 0, y: TOP, w: 1, h: GRAPH_H, fill: "border" },
    { _tag: "Rect", x: 0, y: TOP + GRAPH_H, w: GRAPH_W, h: 1, fill: "border" },
  );
  for (const line of lines)
    shapes.push({
      _tag: "Polyline",
      points: line.points.map(([px, py]): [number, number] => [px, py + TOP]),
      stroke: rowRole(line.key),
      width: 1.5,
    });
  shapes.push(
    {
      _tag: "Text",
      x: 4,
      y: TOP + 2,
      text: labels.length === 0 ? "nothing picked" : `max ${labels.join(" · ")}`,
      fill: "muted",
      size: 11,
    },
    {
      _tag: "Text",
      x: 0,
      y: TOP + GRAPH_H + 3,
      text: timeLabel(view.from, range) as string,
      fill: "muted",
      size: 11,
    },
    {
      _tag: "Text",
      x: GRAPH_W,
      y: TOP + GRAPH_H + 3,
      text: timeLabel(view.to, range) as string,
      fill: "muted",
      size: 11,
      align: "right",
    },
  );
  return shapes;
};

/** What each picked step and the waste row add below the lists. */
export const detail = (view: ProductionView | null, picked: ReadonlySet<string>) =>
  detailLines(view, picked) as ReadonlyArray<string>;

/** The busiest blocks of every project's drawing over the range: where the work passes, how fast, how long. */
export const blockLines = (view: ProductionView | null): ReadonlyArray<string> =>
  view === null
    ? []
    : [...view.blocks]
        .sort((a, b) => b.passed - a.passed)
        .map((block) =>
          [
            `${block.project}  ${block.node}`,
            `${block.passed} passed`,
            formatRate(block.perHour) as string,
            block.time === null ? "" : `p50 ${formatMinutes(block.time.p50) as string}`,
          ]
            .filter((part) => part !== "")
            .join("  "),
        );
