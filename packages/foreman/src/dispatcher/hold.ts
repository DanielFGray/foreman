import { Match } from "effect";
import { place } from "../pipeline.ts";
import { factsOf } from "../pipeline-facts.ts";
import { chainFor, modeForTask, type Step } from "../policy.ts";
import type { Item } from "../records.ts";
import type { DispatchState } from "./model.ts";
import { runningPipeline } from "./placement.ts";

/** Why the policy does not let a task's next step run on its own. */
export type Hold =
  | { readonly _tag: "Paused"; readonly scope: "fleet" | "project" }
  | { readonly _tag: "Off"; readonly step: Step; readonly scope: string | undefined }
  | { readonly _tag: "Ask"; readonly step: Step };

/**
 * The gate on the route to a waiting task's next block that holds it, read as
 * the tick's plan reads it (`planFrom`), or nothing when every gate permits it
 * or the task stands at no waiting block. A front end asks the same
 * question before a hand dispatch, to tell the operator what the override overrides.
 */
export const holdOf = (
  current: Pick<DispatchState, "policy" | "scopeChains" | "pipelines">,
  task: Item,
): Hold | undefined => {
  const pipeline = runningPipeline(current.pipelines, task.project);
  if (pipeline === undefined) return undefined;
  const placement = place(pipeline, factsOf(task, pipeline));
  if (placement._tag !== "At" || placement.state !== "waiting") return undefined;
  if (current.policy.paused) return { _tag: "Paused", scope: "fleet" };
  if (current.policy.projects[task.project]?.paused) return { _tag: "Paused", scope: "project" };
  const gates = placement.gates.map(({ step }) => ({
    step,
    given: modeForTask(current.policy, chainFor(current.scopeChains, task.id), task, step),
  }));
  const off = gates.find(({ given }) => given.mode === "off");
  if (off !== undefined) return { _tag: "Off", step: off.step, scope: off.given.scope };
  const ask = gates.find(({ given }) => given.mode === "ask");
  return ask === undefined ? undefined : { _tag: "Ask", step: ask.step };
};

/**
 * What the operator reads about a hold before a hand dispatch. A hand dispatch
 * is the operator's override: it does not obey the hold, so this is the
 * question's subject, not a refusal.
 */
export const holdNotice = (hold: Hold): string =>
  Match.valueTags(hold, {
    Paused: ({ scope }) => (scope === "fleet" ? "the fleet is paused" : "the project is paused"),
    Off: ({ step }) => `the ${step} step is off for this task`,
    Ask: ({ step }) => `the ${step} step is ask for this task`,
  });
