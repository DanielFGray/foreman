import { Effect, Option } from "effect";
import type { Item, ListFilterInput } from "tasks";
import type { TrackerError } from "./errors.ts";
import { Refused } from "./errors.ts";
import type { Tracker } from "./tracker.ts";

export const PRUNE_IDLE_DAYS = 30;
export const PRUNE_BATCH = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

export const idleDaysOf = (item: Item, now: Date): number =>
  Math.floor((now.getTime() - item.lastActivityAt.getTime()) / DAY_MS);

/**
 * Whether `item` is an unclaimed task idle for `PRUNE_IDLE_DAYS` at `now`.
 *
 * Open and blocked both qualify, in every tracker: an adapter reports a task
 * whose open blocker is outstanding as blocked, where the local store reports
 * it open.
 */
const isPruneCandidate = (item: Item, now: Date): boolean =>
  item.type === "task" &&
  (item.status === "open" || item.status === "blocked") &&
  item.lastActivityAt.getTime() <= now.getTime() - PRUNE_IDLE_DAYS * DAY_MS;

/** The next batch of `items`: candidates, oldest activity first, at most `PRUNE_BATCH`. */
export const pruneCandidates = (items: ReadonlyArray<Item>, now: Date): ReadonlyArray<Item> =>
  [...items]
    .filter((item) => isPruneCandidate(item, now))
    .sort((first, second) => first.lastActivityAt.getTime() - second.lastActivityAt.getTime())
    .slice(0, PRUNE_BATCH);

/**
 * The next prune batch over the registered projects.
 *
 * `list` with no project filter is the routed read: it joins every tracker and
 * leaves out a project whose read fails, with a warning, so one tracker that
 * does not answer does not stop the batch. The routed read also returns the
 * local store's rows for projects no tracker is registered for, which
 * `registered` filters out.
 */
export const readPruneBatch = (
  list: (filter: ListFilterInput) => Effect.Effect<ReadonlyArray<Item>, TrackerError>,
  registered: ReadonlyArray<string>,
  now: Date,
): Effect.Effect<ReadonlyArray<Item>, TrackerError> =>
  list({}).pipe(
    Effect.map((items) =>
      pruneCandidates(
        items.filter((item) => registered.includes(item.project)),
        now,
      ),
    ),
  );

/**
 * Logs `reason` on a batch task, then cancels it through its tracker, as long
 * as the task is still a candidate at `now`. A task claimed, finished or
 * touched since the batch was read is refused and nothing is written.
 *
 * The check and the two writes are separate calls, so a claim that lands
 * between the check and the cancel is not caught.
 */
export const cancelPruneCandidate = (
  tracker: Pick<Tracker["Service"], "lookup" | "log" | "cancel">,
  id: string,
  reason: string,
  now: Date,
): Effect.Effect<void, TrackerError | Refused> =>
  Effect.gen(function* () {
    const found = yield* tracker.lookup(id);
    if (Option.isNone(found) || !isPruneCandidate(found.value, now)) {
      return yield* new Refused({
        detail: `${id} is not a prune candidate now: it was claimed, finished, or touched in the last ${PRUNE_IDLE_DAYS} days`,
      });
    }
    yield* tracker.log(id, reason);
    yield* tracker.cancel(id);
  });
