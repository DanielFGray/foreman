/**
 * Burn-down numbers for a checkup: tasks filed, closed (done or canceled) and
 * landed in the last day, the open count, and days to empty from the last 14
 * days' landing and filing rates.
 *
 * Reads the tracker and the run ledger only; `burndown` is the pure fold.
 */
import { DateTime, Effect, Option, Schema as S } from "effect";
import { AUTHOR_WORK, landedOf, type Item, type RunRecord } from "tasks";
import { HOUR_MS } from "./production.ts";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";

export const DAY_MS = 24 * HOUR_MS;
export const RATE_WINDOW_DAYS = 14;

/** Statuses counted as open work left to drain. */
const OPEN_STATUSES: ReadonlySet<Item["status"]> = new Set(["open", "in_progress", "blocked"]);

const isAuthorWork = (work: string) => (AUTHOR_WORK as ReadonlyArray<string>).includes(work);

export const BurndownDay = S.Struct({
  filed: S.Int,
  closed: S.Int,
  landed: S.Int,
});
export type BurndownDay = typeof BurndownDay.Type;

export const BurndownWindow = S.Struct({
  days: S.Int,
  filed: S.Int,
  landed: S.Int,
  /** Tasks filed per day over the window. */
  filingRate: S.Finite,
  /** Tasks landed per day over the window. */
  landingRate: S.Finite,
  /** `landingRate - filingRate`; positive when the backlog is draining. */
  netRate: S.Finite,
});
export type BurndownWindow = typeof BurndownWindow.Type;

export const Burndown = S.Struct({
  asOf: S.String,
  project: S.NullOr(S.String),
  lastDay: BurndownDay,
  open: S.Int,
  window: BurndownWindow,
  /** Days until `open` reaches 0 at the window's net rate; null when filing keeps up with or outruns landing. */
  daysToEmpty: S.NullOr(S.Finite),
});
export type Burndown = typeof Burndown.Type;

/**
 * Folds tasks and their runs into burn-down numbers as of `now` (epoch ms).
 *
 * A task landed when it is `done` and an author run of it has outcome
 * `committed` or `answered` — the same rule `production.ts` uses. It counts at
 * `lastActivityAt`, which for a done task is when it landed.
 */
export const burndown = (
  items: ReadonlyArray<Item>,
  runs: ReadonlyArray<RunRecord>,
  project: Option.Option<string>,
  now: number,
  windowDays: number = RATE_WINDOW_DAYS,
): Burndown => {
  const scoped = items.filter(
    (item) =>
      item.type === "task" &&
      Option.match(project, { onNone: () => true, onSome: (name) => item.project === name }),
  );
  const inLast = (ms: number) => {
    const start = now - ms;
    return (date: Date) => {
      const at = date.getTime();
      return at >= start && at <= now;
    };
  };
  const inLastDay = inLast(DAY_MS);
  const inWindow = inLast(windowDays * DAY_MS);

  const landedIds = new Set(
    runs.flatMap((run) => (isAuthorWork(run.work) && landedOf(run.outcome) ? [run.task] : [])),
  );
  const isClosed = (item: Item) => item.status === "done" || item.status === "canceled";
  const isLanded = (item: Item) => item.status === "done" && landedIds.has(item.id);

  const windowFiled = scoped.filter((item) => inWindow(item.createdAt)).length;
  const windowLanded = scoped.filter(
    (item) => isLanded(item) && inWindow(item.lastActivityAt),
  ).length;
  const filingRate = windowFiled / windowDays;
  const landingRate = windowLanded / windowDays;
  const netRate = landingRate - filingRate;
  const open = scoped.filter((item) => OPEN_STATUSES.has(item.status)).length;
  const daysToEmpty = open === 0 ? 0 : netRate <= 0 ? null : open / netRate;

  return {
    asOf: new Date(now).toISOString(),
    project: Option.getOrNull(project),
    lastDay: {
      filed: scoped.filter((item) => inLastDay(item.createdAt)).length,
      closed: scoped.filter((item) => isClosed(item) && inLastDay(item.lastActivityAt)).length,
      landed: scoped.filter((item) => isLanded(item) && inLastDay(item.lastActivityAt)).length,
    },
    open,
    window: {
      days: windowDays,
      filed: windowFiled,
      landed: windowLanded,
      filingRate,
      landingRate,
      netRate,
    },
    daysToEmpty,
  };
};

/** Lines `foreman burndown` prints for a human or checkup reader. */
export const burndownLines = (reading: Burndown): string[] => {
  const rate = (value: number) => value.toFixed(2);
  const drain = reading.daysToEmpty === null ? "never" : reading.daysToEmpty.toFixed(1);
  return [
    `last day: filed ${reading.lastDay.filed}, closed ${reading.lastDay.closed}, landed ${reading.lastDay.landed}`,
    `open: ${reading.open}`,
    `${reading.window.days}d rates: ${rate(reading.window.landingRate)} landed/day, ${rate(reading.window.filingRate)} filed/day (net ${reading.window.netRate >= 0 ? "+" : ""}${rate(reading.window.netRate)}/day)`,
    `days to empty: ${drain}`,
  ];
};

/**
 * Reads the tracker and the run ledger for burn-down numbers.
 *
 * A done task's author run may have closed before the 14-day window, so its
 * full run history is read for every task done within the window.
 */
export const burndownView = (
  project: Option.Option<string>,
  windowDays: number = RATE_WINDOW_DAYS,
) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const records = yield* Records;
    const now = (yield* DateTime.now).epochMilliseconds;
    const items = yield* tracker.list(
      Option.match(project, {
        onNone: () => ({ type: "task" as const }),
        onSome: (name) => ({ project: name, type: "task" as const }),
      }),
    );
    const windowStart = now - windowDays * DAY_MS;
    const doneIds = items
      .filter((item) => item.status === "done" && item.lastActivityAt.getTime() >= windowStart)
      .map((item) => item.id);
    const runs = doneIds.length === 0 ? [] : yield* records.history(doneIds);
    return burndown(items, runs, project, now, windowDays);
  });
