import { DateTime, Effect } from "effect";
import type { RunRecord } from "tasks";
import { HOUR_MS, production, RANGE_MS, type DoneTask } from "./production.ts";
import type { ProductionQuery } from "./production-view.ts";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";

/**
 * Reads what the production fold needs, and folds it.
 *
 * The runs are those that closed since the range began, plus every run of the
 * tasks done in it: a landing is known only from its author run's outcome, and
 * that run closed before the review and merge, so it can predate the range.
 *
 * The store keeps run times in two layouts, so its comparison is exact only
 * away from the range's edge. An extra hour is read and the fold compares each
 * parsed close itself.
 */
export const productionView = (query: ProductionQuery) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const tracker = yield* Tracker;
    const now = (yield* DateTime.now).epochMilliseconds;
    const since = query.range === "all" ? 0 : now - RANGE_MS[query.range] - HOUR_MS;

    const closed = yield* records.closedSince(new Date(since));
    const items = yield* tracker.list({ status: "done", type: "task" });
    const done: ReadonlyArray<DoneTask> = items
      .filter((item) => item.lastActivityAt.getTime() >= since)
      .map(({ id, project, lastActivityAt }) => ({ id, project, lastActivityAt }));
    // From the start of time, the closed runs already hold every author run.
    const histories =
      query.range === "all" ? [] : yield* records.history(done.map((task) => task.id));

    const byId = new Map<number, RunRecord>();
    for (const run of [...closed, ...histories]) byId.set(run.id, run);
    return production([...byId.values()], done, query, now);
  });
