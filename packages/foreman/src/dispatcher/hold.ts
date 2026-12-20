import { Match } from "effect";
import { modeOf } from "../policy.ts";
import type { Item } from "../records.ts";
import type { DispatchState } from "./model.ts";

/**
 * Why the policy does not let a task take a step on its own. A draining fleet
 * holds only new starts, so it holds a queued task and nothing under way.
 */
export type Hold =
  | { readonly _tag: "Paused"; readonly scope: "fleet" | "project" }
  | { readonly _tag: "Draining" };

/**
 * Whether the policy holds a task's next step: the fleet is paused or draining,
 * or its project is paused. Gates and steps need no permission of their own.
 * A front end asks the same question before a hand dispatch, to tell the
 * operator what the override overrides. A draining fleet holds a new start
 * (`start`, as a queued task is) and not a task under way.
 */
export const holdOf = (
  current: Pick<DispatchState, "policy">,
  task: Item,
  start = true,
): Hold | undefined => {
  const mode = modeOf(current.policy);
  if (mode === "paused") return { _tag: "Paused", scope: "fleet" };
  if (mode === "draining" && start) return { _tag: "Draining" };
  if (current.policy.projects[task.project]?.paused) return { _tag: "Paused", scope: "project" };
  return undefined;
};

/**
 * What the operator reads about a hold before a hand dispatch. A hand dispatch
 * is the operator's override: it does not obey the hold, so this is the
 * question's subject, not a refusal.
 */
export const holdNotice = (hold: Hold): string =>
  Match.valueTags(hold, {
    Paused: ({ scope }) => (scope === "fleet" ? "the fleet is paused" : "the project is paused"),
    Draining: () => "the fleet is draining",
  });
