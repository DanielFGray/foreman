import { Console, Effect, Layer } from "effect";
import { newWorkspace } from "./dispatcher/index.ts";
import { Paths } from "./paths.ts";
import { routeTarget, routeWorkspace, type Pipeline } from "./pipeline.ts";
import { PipelineError } from "./errors.ts";
import { factsOf } from "./pipeline-facts.ts";
import { pretend } from "./pipeline-trace.ts";
import { Prompts } from "./prompt.ts";

/**
 * The prompt agent block `block` of `pipeline` would send. It goes through
 * `Prompts.agent`, as `foreman prompt` does for a real task; only the inputs
 * differ: a pretend task with no labels and no runs, on the workspace its
 * route opens, with example paths and an example verify script where a
 * dispatch reads the world. `where` names the pipeline or definition in the
 * refusal when the block is missing.
 */
export const agentPrompt = (project: string, pipeline: Pipeline, block: string, where: string) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    const node = pipeline.nodes.find((one) => one.id === block);
    if (node?.kind !== "agent")
      return yield* new PipelineError({ detail: `${where} has no agent block named ${block}` });
    const task = {
      ...pretend({ labels: [], size: undefined, priority: 2, parent: undefined }),
      project,
    };
    const workspace = routeWorkspace(pipeline, factsOf(task, pipeline));
    const repository = "<repository>";
    return yield* (yield* Prompts).agent(node, {
      task,
      worktree:
        newWorkspace(
          paths.checkouts,
          workspace,
          { name: project, directory: repository },
          task.id,
        ) ?? repository,
      repository,
      workspace,
      base: "<base>",
      trunk: routeTarget(pipeline, factsOf(task, pipeline)) ?? "<trunk>",
      verify: "./scripts/verify",
      pipeline,
    });
  }).pipe(Effect.provide(Layer.merge(Prompts.Default, Paths.layer)));

/** Prints what `agentPrompt` returns. */
export const printPrompt = (project: string, pipeline: Pipeline, block: string, where: string) =>
  agentPrompt(project, pipeline, block, where).pipe(Effect.flatMap((text) => Console.log(text)));
