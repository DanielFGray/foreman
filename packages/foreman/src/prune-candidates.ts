import { Effect } from "effect";
import type { Item, ListFilterInput } from "tasks";
import type { TrackerError } from "./errors.ts";

/** A task idle this many days or more is a prune candidate. */
export const PRUNE_IDLE_DAYS = 30;

/** Candidates in one batch, so a reviewer reads one short list a day. */
export const PRUNE_BATCH = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since the item's last activity, as of `now`. */
export const idleDaysOf = (item: Item, now: Date): number =>
  Math.floor((now.getTime() - item.lastActivityAt.getTime()) / DAY_MS);

/**
 * The unclaimed tasks idle for `PRUNE_IDLE_DAYS` or more at `now`, oldest
 * activity first, at most `PRUNE_BATCH` of them.
 *
 * Idle means `lastActivityAt` is that old: the later of the last update and
 * the newest log entry, so a fresh log keeps a task out. Open and blocked both
 * qualify. An adapter reports a task whose open blocker is outstanding as
 * blocked, where the local store reports it open; one rule keeps the answer the
 * same in every tracker. Proposals, drafts, claimed tasks and epics never
 * qualify. Pure: the caller reads the items and passes `now`.
 */
export const pruneCandidates = (items: ReadonlyArray<Item>, now: Date): ReadonlyArray<Item> => {
  const cutoff = now.getTime() - PRUNE_IDLE_DAYS * DAY_MS;
  return [...items]
    .filter(
      (item) =>
        item.type === "task" &&
        (item.status === "open" || item.status === "blocked") &&
        item.lastActivityAt.getTime() <= cutoff,
    )
    .sort((first, second) => first.lastActivityAt.getTime() - second.lastActivityAt.getTime())
    .slice(0, PRUNE_BATCH);
};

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
