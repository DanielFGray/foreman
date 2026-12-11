// The production tab's pure logic: which rows are picked, their colours and
// numbers, and a series scaled to a path. No gpui here, so `bun test` runs it.

export const RANGES = ["1h", "6h", "24h", "7d", "30d", "all"];
export const LAUNCHERS = ["all", "foreman", "hand"];
export const MEASURES = ["cost", "tokens", "minutes"];

// Row keys. A model row with no model counts under "none".
export const stepKey = (step) => `step:${step.item}`;
export const WASTE_KEY = "waste";
export const modelKey = (row) => `model:${row.model ?? "none"}`;
export const modelName = (row) => row.model ?? "no model";

/** `landed` is the row picked before anyone chooses. */
export const INITIAL_PICKS = ["step:landed"];

export const toggled = (picked, key) => {
  const next = new Set(picked);
  if (!next.delete(key)) next.add(key);
  return next;
};

/**
 * The colour names a row can take: ansi1..6 and ansi9..14, skipping black,
 * white and grey so a line shows on either theme.
 */
const HUES = [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14].map((n) => `ansi${n}`);

// Stable per key: the same row keeps its colour across refetches and filters.
export const colorName = (key) => {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return HUES[hash % HUES.length];
};

/** The production side's list rows: each step item, then waste. */
export const productionRows = (view) =>
  view === null
    ? []
    : [
        ...view.steps.map((step) => ({
          key: stepKey(step),
          side: "production",
          name: step.item,
          total: String(step.total),
          second: formatRate(step.perHour),
          series: step.series,
          coverage: step.time === null ? null : { ...step.time.coverage, noun: "timed" },
        })),
        {
          key: WASTE_KEY,
          side: "production",
          name: "waste",
          total: String(view.waste.total),
          second: formatRate(view.waste.perHour),
          series: view.waste.series,
          coverage: null,
        },
      ];

/** The consumption side's list rows: one per model, in the chosen measure. */
export const consumptionRows = (view, measure) =>
  view === null
    ? []
    : view.models.map((row) => {
        const m = measureOf(row, measure);
        return {
          key: modelKey(row),
          side: "consumption",
          name: modelName(row),
          total: `${row.runs} run${row.runs === 1 ? "" : "s"}`,
          second: formatMeasure(measure, m.total),
          series: m.series,
          coverage: { ...m.coverage, noun: "report" },
        };
      });

export const measureOf = (row, measure) =>
  measure === "cost" ? row.costUsd : measure === "tokens" ? row.tokens : row.minutes;

/** "31/40 report" when some runs did not report, otherwise null. */
export const coverageText = (coverage) =>
  coverage === null || coverage.covered >= coverage.of
    ? null
    : `${coverage.covered}/${coverage.of} ${coverage.noun}`;

/**
 * The lines of the big graph, points in a `w`×`h` box with y down. Counts and
 * money do not share a scale, so each side has its own y max; `labels` names
 * the max of each side that has a pick.
 */
export const graphLines = (rows, picked, measure, w, h) => {
  const chosen = rows.filter((row) => picked.has(row.key));
  const lines = [];
  const labels = [];
  for (const side of ["production", "consumption"]) {
    const mine = chosen.filter((row) => row.side === side);
    if (mine.length === 0) continue;
    const max = niceCeil(Math.max(0, ...mine.flatMap((row) => row.series)));
    labels.push(side === "production" ? `${formatCount(max)}/bucket` : formatMeasure(measure, max));
    for (const row of mine)
      lines.push({ key: row.key, name: row.name, points: seriesPoints(row.series, w, h, max) });
  }
  return { lines, labels };
};

/** A series as points in a `w`×`h` box: x across the buckets, y down from `max` at the top. */
export const seriesPoints = (series, w, h, max) => {
  if (series.length === 0) return [];
  const span = series.length === 1 ? 1 : series.length - 1;
  return series.map((value, i) => [
    (i / span) * w,
    h - (max > 0 ? Math.min(1, Math.max(0, value / max)) : 0) * h,
  ]);
};

/** The smallest 1, 2, 2.5, 5 or 10 times a power of ten that holds `max`; 1 for nothing. */
export const niceCeil = (max) => {
  if (!(max > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= max * (1 - 1e-9)) return step * power;
  return 10 * power;
};

export const formatMeasure = (measure, value) =>
  measure === "cost"
    ? formatCost(value)
    : measure === "tokens"
      ? formatTokens(value)
      : formatMinutes(value);

export const formatCost = (usd) => `$${usd.toFixed(2)}`;

export const formatTokens = (n) => {
  if (n >= 1e9) return `${trim(n / 1e9)}B`;
  if (n >= 1e6) return `${trim(n / 1e6)}M`;
  if (n >= 1e3) return `${trim(n / 1e3)}k`;
  return String(Math.round(n));
};

/** `3h 05m`, or `45m` under an hour. */
export const formatMinutes = (minutes) => {
  const whole = Math.round(minutes);
  if (whole < 60) return `${whole}m`;
  return `${Math.floor(whole / 60)}h ${String(whole % 60).padStart(2, "0")}m`;
};

export const formatRate = (perHour) => `${trim(perHour)}/h`;

/** A count that may be fractional (a y max of 2.5): whole when it is whole. */
export const formatCount = (n) => trim(n);

const trim = (n) => (n >= 100 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1));

/**
 * The range's start or end for the graph's x axis: a clock for a range shorter
 * than a day, with the date from a day up, where the two ends share a clock.
 */
export const timeLabel = (ms, range) => {
  const date = new Date(ms);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return range === "1h" || range === "6h"
    ? clock
    : `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock}`;
};

/** What each picked step or waste row adds below the lists, as lines of text. */
export const detailLines = (view, picked) => {
  if (view === null) return [];
  const lines = [];
  for (const step of view.steps) {
    if (!picked.has(stepKey(step))) continue;
    const bits = step.parts.map((part) => `${part.name} ${part.total}`);
    if (step.time !== null)
      bits.push(
        `run p50 ${formatMinutes(step.time.p50)} · p90 ${formatMinutes(step.time.p90)} · total ${formatMinutes(step.time.total)}`,
      );
    if (bits.length > 0) lines.push(`${step.item}: ${bits.join(" · ")}`);
  }
  if (picked.has(WASTE_KEY))
    lines.push(
      view.waste.byRung.length === 0
        ? "waste: none"
        : `waste: ${view.waste.byRung.map((r) => `${r.rung}: ${r.failed} of ${r.ended}`).join(" · ")}`,
    );
  return lines;
};
