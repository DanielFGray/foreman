import { Match } from "effect";
import type { Item } from "../records.ts";
import type { DispatchState } from "./model.ts";

/** Why the policy does not let a task take a step on its own. */
export type Hold = { readonly _tag: "Paused"; readonly scope: "fleet" | "project" };

/**
 * Whether the policy holds a task's next step: the fleet or its project is
 * paused. Gates and steps need no permission of their own. A front end asks
 * the same question before a hand dispatch, to tell the operator what the
 * override overrides.
 */
export const holdOf = (current: Pick<DispatchState, "policy">, task: Item): Hold | undefined => {
  if (current.policy.paused) return { _tag: "Paused", scope: "fleet" };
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
  });
