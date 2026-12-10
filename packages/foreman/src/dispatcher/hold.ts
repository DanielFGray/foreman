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
 * or the task stands at no waiting block. A hand dispatch asks the same
 * question, so it cannot start what the plan would pass over.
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

/** What the operator reads when a hold stops a dispatch. */
export const heldReason = (hold: Hold, id: string): string =>
  Match.valueTags(hold, {
    Paused: ({ scope }) =>
      scope === "fleet"
        ? "the fleet is paused: foreman policy resume"
        : "the project is paused: foreman policy resume --project <name>",
    Off: ({ step, scope }) =>
      `the ${step} step is off${scope === undefined ? "" : ` on ${scope}`}: set it with foreman policy, then dispatch again`,
    Ask: ({ step }) => `the ${step} step asks first: foreman approve ${id}`,
  });
