// What a pipeline must pass before it runs, shared by every command that
// writes one: `foreman pipeline` for a project, and `foreman composite` for a
// definition every project's pipeline reaches. Both read the same ladder,
// reviewers and instructions, so a save of either cannot pass what the other
// refuses.
import { Effect } from "effect";
import { expand } from "./composite.ts";
import {
  type Composites,
  type Drawing,
  instructionNames,
  instructionProblems,
  offersOf,
  type Pipeline,
  problemsOf,
  warningsOf,
} from "./pipeline.ts";
import { Paths } from "./paths.ts";
import { readPipelines } from "./pipeline-file.ts";
import { readPlugins } from "./plugins-file.ts";
import { PipelineError } from "./errors.ts";
import { Prompts } from "./prompt.ts";
import { readLadder, readReviewers } from "./registry.ts";

/** The pipelines file as stored. A file that does not decode stops every project. */
export const pipelinesNow = Effect.gen(function* () {
  const paths = yield* Paths;
  const read = yield* readPipelines(paths.pipelines);
  if (read.error !== undefined) return yield* new PipelineError({ detail: read.error });
  return read.value;
});

/** The plugins as stored, with the built-in `check` filling the gap. */
export const pluginsNow = Effect.gen(function* () {
  const paths = yield* Paths;
  const read = yield* readPlugins(paths.plugins);
  return read.value.plugins;
});

/**
 * The problems that stop `pipeline` running: against the ladder and the
 * reviewers, and in the instructions files its agent blocks read. Warnings
 * ride beside them, but never stop it.
 */
export const problemsAgainstLadder = (pipeline: Pipeline) =>
  Effect.gen(function* () {
    const offers = yield* offersNow;
    const plugins = yield* pluginsNow;
    const texts = yield* (yield* Prompts).instructions(instructionNames(pipeline));
    return {
      problems: [...problemsOf(pipeline, offers, plugins), ...instructionProblems(pipeline, texts)],
      warnings: warningsOf(pipeline, plugins),
    };
  }).pipe(Effect.provide(Prompts.Default));

/** What the ladder and the reviewers offer an agent block to name, as the registry holds them now. */
export const offersNow = Effect.gen(function* () {
  return offersOf({ ladder: yield* readLadder, reviewers: yield* readReviewers });
});

/** The problems and warnings that stop `drawing` running with these definitions: the expansion's, else the ladder's. */
export const problemsOfDrawing = (drawing: Drawing, composites: Composites) =>
  Effect.gen(function* () {
    const expanded = expand(drawing, composites);
    if (expanded._tag === "Failed") return { problems: [...expanded.problems], warnings: [] };
    return yield* problemsAgainstLadder(expanded.pipeline);
  });
