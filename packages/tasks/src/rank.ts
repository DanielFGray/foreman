/**
 * The order ready work should start in.
 *
 * One continuous score: priority, minus a bounded credit for waiting, minus a
 * fixed credit for the `bug` label, minus a credit that grows with the square of
 * how much of the task's epic is done, minus a larger credit for the one task
 * that makes a red landing target green again. Every credit is derived from the
 * aging cap, so none is tuned against nothing. The defect credit exceeds the
 * cap: a backlog states priority in three coarse bands, so age alone would
 * otherwise decide nearly everything, and age is only the order work was filed
 * in.
 *
 * A task the operator chose scores below every other, by its place in their
 * list: the operator's order is a term of the score, not a second sort.
 *
 * Tasks whose scores lie within half a band of the best remaining one are taken
 * round-robin by project, so one project with a long backlog does not starve the
 * others.
 */
const AGING_PER_DAY = 0.25;
const AGING_CAP_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROTATION_WINDOW = 0.5;
/**
 * One day more than any task can gain by waiting. At exactly the cap a fully
 * aged feature would tie a fresh defect, and a tie is decided by the order the
 * store returned, which is the thing this credit exists to stop deciding.
 */
const DEFECT_CREDIT = AGING_PER_DAY * (AGING_CAP_DAYS + 1);
/** The same ceiling as a defect, so no second constant has to be justified. */
const EPIC_CLOSE_CREDIT = DEFECT_CREDIT;

/**
 * Beyond any score the other terms can reach, so an operator's choice leads.
 * Consecutive choices differ by more than `ROTATION_WINDOW`, so each is its own
 * rotation window and the operator's order holds across projects.
 */
const CHOSEN_CREDIT = 1000;

/**
 * The label foreman puts on the one task it files to make a red landing target
 * green again. It is also the score's key: such a task holds its project's
 * whole landing queue, so fixing it outranks every other non-chosen term.
 */
export const RED_TARGET_LABEL = "target:red";

/**
 * A red landing target holds every landing in its project, so the task that
 * fixes it is the one task that unblocks them. Its credit clears the lowest
 * score any other non-chosen task can reach — a priority-1, fully aged defect
 * closing its epic — with room for a rotation window: four defect credits put
 * even a default-priority fix at the head of the queue.
 */
const RED_TARGET_CREDIT = 4 * DEFECT_CREDIT;

export interface Rankable {
  readonly priority: number;
  readonly project: string;
  readonly labels: ReadonlyArray<string>;
  readonly createdAt: Date;
}

/**
 * Ranks `items`, best first. `epicDone` is the fraction of each item's epic that
 * is done, 0 for an item under no epic. `chosenAt` is an item's place in the
 * operator's own order, 0 first, or undefined when the operator did not choose
 * it; chosen items go first, in that order. The sort is stable, so the caller's
 * order decides exact ties.
 */
export const rank = <A extends Rankable>(
  items: ReadonlyArray<A>,
  now: Date,
  epicDone: (item: A) => number = () => 0,
  chosenAt: (item: A) => number | undefined = () => undefined,
): ReadonlyArray<A> => rankWithScores(items, now, epicDone, chosenAt).map(({ item }) => item);

/** Keep the score paired with the item through project rotation for queue displays. */
export const rankWithScores = <A extends Rankable>(
  items: ReadonlyArray<A>,
  now: Date,
  epicDone: (item: A) => number,
  chosenAt: (item: A) => number | undefined,
) => {
  const scored = items
    .map((item) => ({ item, score: scoreOf(item, now, epicDone(item), chosenAt(item)) }))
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
export const scoreOf = (item: Rankable, now: Date, epicDone: number, chosenAt?: number): number => {
  if (chosenAt !== undefined) return chosenAt - CHOSEN_CREDIT;
  const ageDays = Math.max(0, now.getTime() - item.createdAt.getTime()) / DAY_MS;
  return (
    item.priority -
    AGING_PER_DAY * Math.min(ageDays, AGING_CAP_DAYS) -
    (item.labels.includes("bug") ? DEFECT_CREDIT : 0) -
    (item.labels.includes(RED_TARGET_LABEL) ? RED_TARGET_CREDIT : 0) -
    EPIC_CLOSE_CREDIT * epicDone * epicDone
  );
};
