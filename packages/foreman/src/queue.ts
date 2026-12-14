import { Option } from "effect";
import { rankWithScores } from "tasks";
import { authorFor, type Ladder } from "./ladder.ts";
import { failuresOf, isOnboarding, needsYou, type EpicProgress, type Item } from "./records.ts";

type RankedItem = Item & { readonly score: number };

/** A work-queue entry resolved against the tracker: its id and item, absent when gone. */
export interface QueueEntry {
  readonly id: string;
  readonly item: Option.Option<Item>;
}

/**
 * One score for the task list: the configured projects' ready work, in the
 * order the task store ranks it (priority, then age, bug and epic credits,
 * then rotation between projects).
 */
export const interleave = (
  tasks: ReadonlyArray<Item>,
  projects: ReadonlyArray<string>,
  now = new Date(),
  epicFractionOf: (task: Item) => number = () => 0,
): ReadonlyArray<RankedItem> => {
  const configured = new Set(projects);
  return rankWithScores(
    tasks.filter((task) => configured.has(task.project)),
    now,
    epicFractionOf,
  ).map(({ item, score }) => ({ ...item, score }));
};

/**
 * Ready work split the way the fleet reads it.
 *
 * - `taskList`: every eligible ready task across the configured projects, in
 *   score order. It grants nothing: fallback reads its top.
 * - `queue`: the operator's work queue expanded to ready tasks, in the
 *   operator's order. A task entry is that task; an epic entry is its ready
 *   tasks in score order. Closed entries and entries whose task is not ready
 *   contribute nothing.
 * - `yours`: parked tasks at the operator.
 *
 * Parked (a park, or every rung failed it), onboarding and twice-failed tasks
 * stay out of both lists. Whether a rung has room is not asked: a spent
 * account makes a task wait, never park.
 */
export const queueFrom = (reading: {
  readonly ready: ReadonlyArray<Item>;
  readonly ladder: Ladder;
  /** The projects that take new work. */
  readonly projects: ReadonlyArray<string>;
  readonly epics: ReadonlyArray<EpicProgress>;
  readonly failed: ReadonlySet<string>;
  /** The policy's work queue, resolved to tracker items. */
  readonly entries?: ReadonlyArray<QueueEntry>;
  readonly now: Date;
}): {
  readonly queue: ReadonlyArray<RankedItem>;
  readonly taskList: ReadonlyArray<RankedItem>;
  readonly yours: ReadonlyArray<Item>;
} => {
  const parked = (task: Item) =>
    needsYou(task) || authorFor(reading.ladder, failuresOf(task))._tag === "Yours";
  const fractions = new Map(
    reading.epics.flatMap(({ children }) => {
      const fraction = children.filter((child) => child.status === "done").length / children.length;
      return children.map((child) => [child.id, fraction] as const);
    }),
  );
  const eligible = reading.ready.filter(
    (task) =>
      reading.projects.includes(task.project) &&
      !parked(task) &&
      !isOnboarding(task) &&
      !reading.failed.has(task.id),
  );
  const taskList = interleave(
    eligible,
    reading.projects,
    reading.now,
    (task) => fractions.get(task.id) ?? 0,
  );
  const byId = new Map(taskList.map((task) => [task.id, task] as const));
  const added = new Set<string>();
  const queue: Array<RankedItem> = [];
  const include = (task: RankedItem | undefined) => {
    if (task === undefined || added.has(task.id)) return;
    added.add(task.id);
    queue.push(task);
  };
  for (const entry of reading.entries ?? []) {
    if (Option.isNone(entry.item)) continue;
    const item = entry.item.value;
    if (item.status === "done" || item.status === "canceled") continue;
    if (item.type === "task") {
      include(byId.get(item.id));
      continue;
    }
    for (const task of taskList) {
      if (Option.contains(task.parent, item.id)) include(task);
    }
  }
  return {
    queue,
    taskList,
    yours: reading.ready.filter((task) => parked(task) && reading.projects.includes(task.project)),
  };
};

/** The task ids a work queue covers: a task entry itself, or any task under an epic entry. */
export const coveredByQueue = (
  entries: ReadonlyArray<QueueEntry>,
  tasks: ReadonlyArray<Item>,
): ReadonlySet<string> => {
  const taskIds = new Set<string>();
  const epicIds = new Set<string>();
  for (const entry of entries) {
    if (Option.isNone(entry.item)) continue;
    const item = entry.item.value;
    if (item.type === "task") taskIds.add(item.id);
    else epicIds.add(item.id);
  }
  return new Set(
    tasks
      .filter(
        (task) =>
          taskIds.has(task.id) || Option.exists(task.parent, (parent) => epicIds.has(parent)),
      )
      .map((task) => task.id),
  );
};
