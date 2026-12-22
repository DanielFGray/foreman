import { Effect, Option } from "effect";
import { rankWithScores } from "tasks";
import { authorFor, type Ladder } from "./ladder.ts";
import {
  countOf,
  failuresOf,
  fixesRedTarget,
  isOnboarding,
  needsYou,
  type EpicProgress,
  type Item,
  SIZE,
} from "./records.ts";

type RankedItem = Item & { readonly score: number };

/**
 * A work-queue entry resolved against the tracker: its id and item, absent
 * when the tracker confirms the item is gone, and `unreadable` when the
 * tracker could not be asked at all. An unreadable entry is still a grant:
 * it is kept in the policy and out of the drop-on-close write.
 */
export interface QueueEntry {
  readonly id: string;
  readonly item: Option.Option<Item>;
  readonly unreadable?: string;
}

/**
 * The policy's work-queue ids resolved to entries. A failed lookup is kept
 * as an unreadable entry rather than failing the reading: one tracker that
 * cannot answer for one id must not stop unrelated work or listing.
 */
export const queueEntriesOf = <E>(
  ids: ReadonlyArray<string>,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
): Effect.Effect<ReadonlyArray<QueueEntry>> =>
  Effect.forEach(ids, (id) =>
    lookup(id).pipe(
      Effect.map((item) => ({ id, item })),
      Effect.catch((error) =>
        Effect.succeed({ id, item: Option.none<Item>(), unreadable: String(error) }),
      ),
    ),
  );

/** Each task's parent epic ids, nearest first out to the root. */
export type EpicChains = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * The parent epics of every item, out to the root, with each epic asked of the
 * tracker once for the whole set.
 *
 * An epic may hold another epic, so a task under an inner epic is also under
 * the outer one. A parent the tracker cannot answer for ends that item's walk:
 * the grant is then known only as far as it was read, and an unreadable parent
 * does not fail the reading.
 */
export const epicChainsOf = <E>(
  items: ReadonlyArray<Pick<Item, "id" | "parent">>,
  lookup: (id: string) => Effect.Effect<Option.Option<Item>, E>,
  entries: ReadonlyArray<QueueEntry> = [],
): Effect.Effect<EpicChains> => {
  // An entry already resolved answers for its own id, so the tracker is not asked twice.
  const answered = new Map<string, Option.Option<Item>>(
    entries.map(({ id, item }) => [id, item] as const),
  );
  const once = (id: string) =>
    Effect.gen(function* () {
      const known = answered.get(id);
      if (known !== undefined) return known;
      const found = yield* lookup(id).pipe(Effect.catch(() => Effect.succeed(Option.none<Item>())));
      answered.set(id, found);
      return found;
    });
  const chainOf = (item: Pick<Item, "id" | "parent">) =>
    Effect.gen(function* () {
      const chain: Array<string> = [];
      const seen = new Set([item.id]);
      let parent = item.parent;
      while (Option.isSome(parent) && !seen.has(parent.value)) {
        const id = parent.value;
        seen.add(id);
        const found = yield* once(id);
        if (Option.isNone(found)) break;
        chain.push(found.value.id);
        parent = found.value.parent;
      }
      return chain;
    });
  return Effect.forEach(items, (item) =>
    Effect.map(chainOf(item), (chain) => [item.id, chain] as const),
  ).pipe(Effect.map((entries): EpicChains => new Map(entries)));
};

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
 *   tasks under it, directly or under an inner epic, in score order. Closed
 *   entries and entries whose task is not ready contribute nothing.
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
  /** Each ready task's parent epics out to the root, from `epicChainsOf`. */
  readonly chains: EpicChains;
  readonly now: Date;
}): {
  readonly queue: ReadonlyArray<RankedItem>;
  readonly taskList: ReadonlyArray<RankedItem>;
  readonly yours: ReadonlyArray<Item>;
} => {
  const parked = (task: Item) =>
    needsYou(task) ||
    authorFor(reading.ladder, failuresOf(task), countOf(task, SIZE))._tag === "Yours";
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
  // A fix for a red landing target is granted without an entry and leads the
  // queue: the red holds every landing in its project, so every other grant
  // waits on it (docs/design/queue.md).
  for (const task of taskList) if (fixesRedTarget(task)) include(task);
  for (const entry of reading.entries ?? []) {
    // A readable entry expands by its item. An unreadable one can still name
    // a ready task by its own id, which is the only part of the grant this
    // reading can honour; an unreadable epic leaves its children to fallback.
    if (entry.unreadable !== undefined) {
      include(byId.get(entry.id));
      continue;
    }
    if (Option.isNone(entry.item)) continue;
    const item = entry.item.value;
    if (item.status === "done" || item.status === "canceled") continue;
    if (item.type === "task") {
      include(byId.get(item.id));
      continue;
    }
    for (const task of taskList) {
      if (ancestorsOf(task, reading.chains).includes(item.id)) include(task);
    }
  }
  return {
    queue,
    taskList,
    yours: reading.ready.filter((task) => parked(task) && reading.projects.includes(task.project)),
  };
};

/**
 * The entries that still grant work: unreadable ones, whose id is the part
 * known, and open items. A done or canceled entry grants nothing.
 */
const liveEntries = (entries: ReadonlyArray<QueueEntry>): ReadonlyArray<QueueEntry> =>
  entries.filter(
    (entry) =>
      entry.unreadable !== undefined ||
      (Option.isSome(entry.item) &&
        entry.item.value.status !== "done" &&
        entry.item.value.status !== "canceled"),
  );

/**
 * The live entries that none of `tasks` answers for: a task entry names no
 * task of the list, an epic entry has none of its tasks in it. Work that no
 * entry-covered task stands for is blocked, parked, failed or onboarding.
 */
export const unansweredEntries = (
  entries: ReadonlyArray<QueueEntry>,
  tasks: ReadonlyArray<Item>,
  chains: EpicChains,
): ReadonlyArray<QueueEntry> =>
  liveEntries(entries).filter((entry) => !tasks.some(entryCoverage([entry], chains)));

/**
 * The task ids a work queue covers: a task entry itself, or any task under an
 * epic entry, directly or under an inner epic.
 */
export const coveredByQueue = (
  entries: ReadonlyArray<QueueEntry>,
  tasks: ReadonlyArray<Item>,
  chains: EpicChains,
): ReadonlySet<string> => {
  const covered = entryCoverage(entries, chains);
  return new Set(tasks.filter((task) => fixesRedTarget(task) || covered(task)).map(({ id }) => id));
};

/** The explicit grant of task and epic entries. */
const entryCoverage = (entries: ReadonlyArray<QueueEntry>, chains: EpicChains) => {
  const taskIds = new Set<string>();
  const epicIds = new Set<string>();
  for (const entry of entries) {
    // An unreadable entry's own id is the one part of the grant still known;
    // whether it is a task or an epic cannot be read from the tracker.
    if (entry.unreadable !== undefined) {
      taskIds.add(entry.id);
      continue;
    }
    if (Option.isNone(entry.item)) continue;
    const item = entry.item.value;
    if (item.type === "task") taskIds.add(item.id);
    else epicIds.add(item.id);
  }
  return (task: Item) =>
    taskIds.has(task.id) || ancestorsOf(task, chains).some((parent) => epicIds.has(parent));
};

/** A task's parent epics, nearest first, out to the root. */
const ancestorsOf = (task: Pick<Item, "id">, chains: EpicChains): ReadonlyArray<string> =>
  chains.get(task.id) ?? [];
