import type { Item } from "../records.ts";
import type { Worker } from "../fleet.ts";
import type { FleetState } from "./model.ts";

/**
 * What a project still has under way: its claimed or reviewing tasks, and the
 * workers standing in its registered checkout.
 *
 * A removal waits on this, and the tick drops the registration of a draining
 * project only when it is empty. A worker is matched by its checkout, not by
 * its task, because a worker whose task was deleted still runs in the checkout.
 */
export const underWay = (
  state: Pick<FleetState, "working" | "review" | "decisions" | "workers" | "policy">,
  project: string,
): { readonly tasks: ReadonlyArray<Item>; readonly workers: ReadonlyArray<Worker> } => {
  const checkout = state.policy.projects[project]?.checkout;
  return {
    tasks: [...state.working, ...state.review, ...state.decisions]
      .map((active) => active.task)
      .filter((task) => task.project === project),
    workers: state.workers.filter(
      (worker) => checkout !== undefined && worker.repository === checkout,
    ),
  };
};

/**
 * The draining projects whose work is done, so their registration can drop.
 *
 * A project this reading could not answer for (its tracker is unreachable)
 * is not drained: an empty reading of an unanswered tracker says nothing. A
 * project whose checkout is missing has nothing in it to wait for.
 */
export const drainedOf = (
  state: Pick<
    FleetState,
    "working" | "review" | "decisions" | "workers" | "policy" | "projects" | "held"
  >,
): ReadonlyArray<string> =>
  Object.entries(state.policy.projects).flatMap(([name, entry]) => {
    if (entry.removing !== true || entry.checkout === undefined) return [];
    const answered =
      state.projects.some((project) => project.name === name) ||
      state.held.some((held) => held.project === name && held.reason === "missing");
    if (!answered) return [];
    const { tasks, workers } = underWay(state, name);
    return tasks.length === 0 && workers.length === 0 ? [name] : [];
  });
