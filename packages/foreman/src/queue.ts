import { rankWithScores } from "tasks";
import { authorFor, type Ladder } from "./ladder.ts";
import { failuresOf, isOnboarding, needsYou, type EpicProgress, type Item } from "./records.ts";

type RankedItem = Item & { readonly score: number };

/**
 * The global queue: the configured projects' ready work, in the order the task
 * store ranks it (aged priority, then rotation between projects).
 */
export const interleave = (
  tasks: ReadonlyArray<Item>,
  projects: ReadonlyArray<string>,
  now = new Date(),
  epicFractionOf: (task: Item) => number = () => 0,
  chosen: ReadonlyArray<string> = [],
): ReadonlyArray<RankedItem> => {
  const configured = new Set(projects);
  return rankWithScores(
    tasks.filter((task) => configured.has(task.project)),
    now,
    epicFractionOf,
    (task) => {
      const place = chosen.indexOf(task.id);
      return place < 0 ? undefined : place;
    },
  ).map(({ item, score }) => ({ ...item, score }));
};

/**
 * Ready work split the way the fleet reads it: the queue it may start by
 * itself, in dispatch order, and the tasks parked at the operator.
 *
 * The dispatcher's tick and `foreman queue` both call this, so the order a client
 * shows and the order the fleet dispatches cannot disagree.
 *
 * - Parked: the task has a park, or every configured rung has failed
 *   it. Whether a rung has room is not asked: a spent account makes a task
 *   wait in the queue, never park.
 * - Onboarding: a salvage run stands in a directory a person is using, so it
 *   starts when that person asks and never because a slot came free.
 * - Failed: tasks whose dispatch failed twice the same way. That tally lives
 *   only in the dispatcher's process, so a one-shot reader passes none.
 */
export const queueFrom = (reading: {
  readonly ready: ReadonlyArray<Item>;
  readonly ladder: Ladder;
  /** The projects that take new work. */
  readonly projects: ReadonlyArray<string>;
  readonly epics: ReadonlyArray<EpicProgress>;
  readonly failed: ReadonlySet<string>;
  /** The operator's own order (`policy.next`): these go first, in this order. */
  readonly next?: ReadonlyArray<string>;
  readonly now: Date;
}): { readonly queue: ReadonlyArray<RankedItem>; readonly yours: ReadonlyArray<Item> } => {
  const parked = (task: Item) =>
    needsYou(task) || authorFor(reading.ladder, failuresOf(task))._tag === "Yours";
  const fractions = new Map(
    reading.epics.flatMap(({ children }) => {
      const fraction = children.filter((child) => child.status === "done").length / children.length;
      return children.map((child) => [child.id, fraction] as const);
    }),
  );
  return {
    queue: interleave(
      reading.ready.filter(
        (task) => !parked(task) && !isOnboarding(task) && !reading.failed.has(task.id),
      ),
      reading.projects,
      reading.now,
      (task) => fractions.get(task.id) ?? 0,
      reading.next ?? [],
    ),
    yours: reading.ready.filter((task) => parked(task) && reading.projects.includes(task.project)),
  };
};
