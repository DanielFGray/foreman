/**
 * What the power plugin draws, as plain values. The rules that grade RAM (the
 * thresholds, the sizes' text, the ranking, the grid state) are the herdr
 * floor's own (`packages/foreman-herdr/factory/power.js`, imported through `foreman-herdr/power-rules`),
 * so the floor and the canvas never disagree; this file only maps their
 * answers to the canvas's colour roles, the meter's parts and shapes.
 */
import { seriesPoints } from "foreman-herdr/chart-rules";
import { levelName, meterOf, panelOf, powerBadges } from "foreman-herdr/power-rules";
import type { Power } from "foreman/power-view";
import type { Shape } from "../../src/vocabulary.ts";

/** The graph's size, in drawing units. */
export const GRAPH_W = 290;
export const GRAPH_H = 64;

/** The colour role of a tone (`toneOf`) and of a grid state (`gridState`). */
export const toneRole = (tone: string): string =>
  tone === "hot" ? "status_blocked" : tone === "warm" ? "status_idle" : "muted";
export const stateRole = (state: string): string =>
  state === "blackout" ? "status_blocked" : state === "brownout" ? "status_idle" : "muted";

/**
 * The machine meter, null while nothing says what is used: `line` (CPU, "no
 * power" while the machine is under memory pressure, load), the RAM meter's
 * fraction in use, figure and fill role, the grid state, and the tip lines.
 * The fill wears the grid state's role while the machine is under pressure;
 * while it is steady the plugin names none, and the canvas colours it by the
 * fraction in use.
 */
export const machineMeter = (power: Power | null, available: number | null) => {
  const meter = power === null ? null : meterOf(power.machine, available);
  if (meter === null) return null;
  const state = meter.state as string;
  return {
    line: [meter.cpu, state === "ok" ? "" : "no power", meter.load ?? ""]
      .filter((part) => part !== "")
      .join("  "),
    used: Math.min(1, Math.max(0, meter.share as number)),
    figure: meter.text as string,
    role: state === "blackout" ? "status_blocked" : state === "brownout" ? "status_working" : "",
    state,
    tip: (meter.tip as string).split("\n"),
  };
};

/** One card's figure: address, text, colour role and the hover text. */
export interface CardFigure {
  readonly address: string;
  readonly text: string;
  readonly role: string;
  readonly tip: string;
}

/** A figure for each terminal that holds RAM, in the order the reading lists them. */
export const cardFigures = (power: Power | null): ReadonlyArray<CardFigure> => {
  if (power === null) return [];
  const badges = powerBadges(power).terminals as Map<
    string,
    { text: string; tone: string; tip: string }
  >;
  return [...badges].map(([address, badge]) => ({
    address,
    text: badge.text,
    role: toneRole(badge.tone),
    tip: badge.tip,
  }));
};

/** The names of the history levels, in the reading's order. */
export const levelNames = (power: Power): ReadonlyArray<string> =>
  power.history.map((level) => levelName(level.stepMs));

/**
 * Used memory (scaled to the machine's RAM) and the `some` pressure (scaled to
 * 100%) over one history level, as two lines over a baseline.
 */
export const graphShapes = (power: Power, level: number): ReadonlyArray<Shape> => {
  const points = power.history[level]?.points ?? [];
  const line = (series: ReadonlyArray<number>, max: number, stroke: string): Shape => ({
    _tag: "Polyline",
    points: seriesPoints(series, GRAPH_W, GRAPH_H, max) as Array<[number, number]>,
    stroke,
    width: 1.5,
  });
  return [
    { _tag: "Rect", x: 0, y: GRAPH_H - 1, w: GRAPH_W, h: 1, fill: "border" },
    line(
      points.map((p) => p.used),
      power.machine.total,
      "cyan",
    ),
    line(
      points.map((p) => p.some),
      100,
      "status_blocked",
    ),
  ];
};

/** What the panel lists, capped to `ROWS` per section: the canvas has no scrolling container yet. */
export const ROWS = 8;

export const panelRows = (power: Power, now: number) => {
  const panel = panelOf(power, now);
  const cap = <T>(rows: ReadonlyArray<T>) => ({
    rows: rows.slice(0, ROWS),
    more: rows.length - ROWS,
  });
  return {
    leftovers: panel.leftovers as ReadonlyArray<Leftover>,
    hidden: panel.hidden as number,
    lines: cap(panel.lines as ReadonlyArray<Consumer>),
    tasks: cap(panel.tasks as ReadonlyArray<Consumer>),
    terminals: cap(panel.terminals as unknown as ReadonlyArray<Consumer>),
    kills: panel.kills as ReadonlyArray<{ line: string }> | null,
  };
};

export interface Consumer {
  readonly name: string;
  readonly text: string;
  readonly tone: string;
  readonly cpu: number | null;
  readonly task?: string | null;
  readonly project?: string | null;
}
export interface Process {
  readonly name: string;
  readonly text: string;
}
export interface Leftover {
  readonly pid: number;
  readonly name: string;
  readonly text: string;
  readonly where: string;
  readonly cwd: string;
  readonly age: string;
}

/** The text of a consumer row: its name, its RAM, and its CPU when it is busy. */
export const consumerLine = (row: Consumer, name: string = row.name) =>
  [name, row.text, row.cpu !== null && row.cpu >= 1 ? `${Math.round(row.cpu)}%` : ""]
    .filter((part) => part !== "")
    .join("  ");

/** A leftover's two lines of text: what it is, and where it runs. */
export const leftoverLines = (one: Leftover) => [
  `${one.name}  ${one.text}`,
  `${one.where}${one.age === "" ? "" : `, up ${one.age}`}, pid ${one.pid}`,
];
