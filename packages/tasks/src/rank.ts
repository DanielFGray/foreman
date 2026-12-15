/**
 * The order ready work should start in.
 *
 * One continuous score: priority, minus a bounded credit for waiting, minus a
 * fixed credit for the `bug` label, minus a credit that grows with the square of
 * how much of the task's epic is done. Priority leads: the three credits
 * together stay below one priority band, and below the rotation window, so a
 * fresh p1 always outranks a week-old p2 bug. The defect credit exceeds the
 * aging cap so a same-priority bug still beats a task that has waited its full
 * cap. The one exception is the task that makes a red landing target green
 * again: it leads every other task whatever its priority.
 *
 * Tasks whose scores lie within half a band of the best remaining one are taken
 * round-robin by project, so one project with a long backlog does not starve the
 * others.
 */
const AGING_PER_DAY = 0.02;
const AGING_CAP_DAYS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROTATION_WINDOW = 0.5;
/** One day more than any task can gain by waiting, so a fresh bug beats a fully aged feature. */
const DEFECT_CREDIT = AGING_PER_DAY * (AGING_CAP_DAYS + 1);
/** The same ceiling as the aging cap, so all three credits together stay under one band. */
const EPIC_CLOSE_CREDIT = AGING_PER_DAY * AGING_CAP_DAYS;
/** Priorities run 1 (highest) to 3 (lowest). */
const LOWEST_PRIORITY = 3;

/**
 * The label foreman puts on the one task it files to make a red landing target
 * green again. It is also the score's key: such a task holds its project's
 * whole landing queue, so fixing it outranks every other task.
 */
export const RED_TARGET_LABEL = "target:red";

/**
 * A red landing target holds every landing in its project, so the task that
 * fixes it is the one task that unblocks them. Its credit is the whole priority
 * range: even a lowest-priority fix scores at or below zero, while any other
 * task scores above `1 - (all three credits)`, which is more than a rotation
 * window higher.
 */
const RED_TARGET_CREDIT = LOWEST_PRIORITY;

export interface Rankable {
  readonly priority: number;
  readonly project: string;
  readonly labels: ReadonlyArray<string>;
  readonly createdAt: Date;
}

/**
 * Ranks `items`, best first. `epicDone` is the fraction of each item's epic that
 * is done, 0 for an item under no epic. The sort is stable, so the caller's
 * order decides exact ties.
 */
export const rank = <A extends Rankable>(
  items: ReadonlyArray<A>,
  now: Date,
  epicDone: (item: A) => number = () => 0,
): ReadonlyArray<A> => rankWithScores(items, now, epicDone).map(({ item }) => item);

/** Keep the score paired with the item through project rotation for queue displays. */
export const rankWithScores = <A extends Rankable>(
  items: ReadonlyArray<A>,
  now: Date,
  epicDone: (item: A) => number,
) => {
  const scored = items
    .map((item) => ({ item, score: scoreOf(item, now, epicDone(item)) }))
    .sort((left, right) => left.score - right.score);
  const picked: typeof scored = [];
  for (let start = 0; start < scored.length;) {
    const bound = scored[start]!.score + ROTATION_WINDOW;
    let end = start;
    while (end < scored.length && scored[end]!.score <= bound) end++;
    const byProject = Map.groupBy(scored.slice(start, end), ({ item }) => item.project);
    const queues = [...byProject.values()];
    while (queues.some((queue) => queue.length > 0)) {
      for (const queue of queues) {
        const next = queue.shift();
        if (next !== undefined) picked.push(next);
      }
    }
    start = end;
  }
  return picked;
};

/**
 * A task's score; lower starts sooner.
 *
 * Age counts from filing, never from the last activity: a note on a task is
 * someone thinking about it, and an agent's own attempt, release and log all
 * count as activity, so aging from activity would send the best-understood
 * work to the back and never age a task the fleet keeps picking up.
 *
 * The epic credit grows with the square of the fraction done: a 50% epic earns
 * a quarter of the ceiling, a 90% epic nine tenths. Linear growth would let a
 * half-finished epic outrank unrelated priority-1 work.
 */
export const scoreOf = (item: Rankable, now: Date, epicDone: number): number => {
  const ageDays = Math.max(0, now.getTime() - item.createdAt.getTime()) / DAY_MS;
  return (
    item.priority -
    AGING_PER_DAY * Math.min(ageDays, AGING_CAP_DAYS) -
    (item.labels.includes("bug") ? DEFECT_CREDIT : 0) -
    (item.labels.includes(RED_TARGET_LABEL) ? RED_TARGET_CREDIT : 0) -
    EPIC_CLOSE_CREDIT * epicDone * epicDone
  );
};
