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

/** Whether a batch can hold `item` at all: a task of a registered project. */
const isPrunable = (item: Item, registered: ReadonlyArray<string>): boolean =>
  item.type === "task" && registered.includes(item.project);

/**
 * Whether `item` is unclaimed and idle for `PRUNE_IDLE_DAYS` at `now`.
 *
 * Open and blocked both qualify, in every tracker: an adapter reports a task
 * whose open blocker is outstanding as blocked, where the local store reports
 * it open.
 */
const isStale = (item: Item, now: Date): boolean =>
  (item.status === "open" || item.status === "blocked") &&
  item.lastActivityAt.getTime() <= now.getTime() - PRUNE_IDLE_DAYS * DAY_MS;

/** The next batch of `items`: candidates, oldest activity first, at most `PRUNE_BATCH`. */
export const pruneCandidates = (
  items: ReadonlyArray<Item>,
  registered: ReadonlyArray<string>,
  now: Date,
): ReadonlyArray<Item> =>
  items
    .filter((item) => isPrunable(item, registered) && isStale(item, now))
    .sort((first, second) => first.lastActivityAt.getTime() - second.lastActivityAt.getTime())
    .slice(0, PRUNE_BATCH);

/**
 * The next prune batch over the registered projects.
 *
 * `list` with no project filter is the routed read: it joins every tracker and
 * leaves out a project whose read fails, with a warning, so one tracker that
 * does not answer does not stop the batch.
 */
export const readPruneBatch = (
  list: (filter: ListFilterInput) => Effect.Effect<ReadonlyArray<Item>, TrackerError>,
  registered: ReadonlyArray<string>,
  now: Date,
): Effect.Effect<ReadonlyArray<Item>, TrackerError> =>
  list({}).pipe(Effect.map((items) => pruneCandidates(items, registered, now)));

/**
 * Cancels a batch task through its tracker, then logs `reason` on it. A task
 * claimed, finished or touched since the batch was read is refused and nothing
 * is written.
 *
 * The cancel goes first because a log is activity: a reason logged before a
 * cancel that fails would make the task too fresh to cancel again. When the log
 * fails instead, the same call again finds the task canceled and adds the
 * reason. It does so for any canceled task of a registered project that lacks
 * it, since a canceled task no longer shows whether a batch held it.
 *
 * The check and the cancel are separate calls, so a claim that lands between
 * them is not caught.
 */
export const cancelPruneCandidate = (
  tracker: Pick<Tracker["Service"], "lookup" | "logs" | "log" | "cancel">,
  registered: ReadonlyArray<string>,
  id: string,
  reason: string,
  now: Date,
): Effect.Effect<void, TrackerError | Refused> =>
  Effect.gen(function* () {
    const refuse = (detail: string) => new Refused({ detail });
    if (reason.trim() === "") return yield* refuse("the reason is empty");
    const entry = `Canceled: ${reason.trim()}`;
    const found = yield* tracker.lookup(id);
    if (Option.isNone(found)) return yield* refuse(`no task ${id}`);
    const task = found.value;
    if (!isPrunable(task, registered)) {
      return yield* refuse(`${id} is not a task in a registered project`);
    }
    if (task.status === "canceled") {
      if ((yield* tracker.logs(id)).some((log) => log.message === entry)) {
        return yield* refuse(`${id} is already canceled with that reason`);
      }
    } else if (!isStale(task, now)) {
      return yield* refuse(
        `${id} is not a prune candidate now: it was claimed, finished, or touched in the last ${PRUNE_IDLE_DAYS} days`,
      );
    }
    // Run on a canceled task too: it finishes a cancel that failed partway.
    yield* tracker.cancel(id);
    yield* tracker.log(id, entry);
  });
