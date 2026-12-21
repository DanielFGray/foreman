import type { Item } from "tasks";

/** A task idle this many days or more is a prune candidate. */
export const PRUNE_IDLE_DAYS = 30;

/** Candidates in one batch, so a reviewer reads one short list a day. */
export const PRUNE_BATCH = 20;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since the item's last activity, as of `now`. */
export const idleDaysOf = (item: Item, now: Date): number =>
  Math.floor((now.getTime() - item.lastActivityAt.getTime()) / DAY_MS);

/**
 * The open tasks idle for `idleDays` or more at `now`, oldest activity first,
 * at most `limit` of them.
 *
 * Idle means the item's `lastActivityAt` is that old: it is the later of its
 * last update and its newest log entry, so a fresh log keeps a task out. Only
 * open tasks qualify; a proposal, a draft, a claimed task and an epic are
 * never pruned. Pure: the caller reads the items and passes `now`.
 */
export const pruneCandidates = (
  items: ReadonlyArray<Item>,
  now: Date,
  idleDays: number = PRUNE_IDLE_DAYS,
  limit: number = PRUNE_BATCH,
): ReadonlyArray<Item> => {
  const cutoff = now.getTime() - idleDays * DAY_MS;
  return [...items]
    .filter(
      (item) =>
        item.type === "task" && item.status === "open" && item.lastActivityAt.getTime() <= cutoff,
    )
    .sort((first, second) => first.lastActivityAt.getTime() - second.lastActivityAt.getTime())
    .slice(0, limit);
};
