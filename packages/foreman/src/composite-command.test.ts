import { afterAll, beforeEach, expect, layer, vi } from "@effect/vitest";

import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compositeCommand } from "./composite-command.ts";
import { pipelineCommand as pipelineCommandWith } from "./pipeline-command.ts";

import { Dispatcher } from "./dispatcher/index.ts";
import { cheapRungPlatform } from "./scratch-store.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-composite-command-"));
const path = join(folder, "pipelines.json");
process.env["FOREMAN_PIPELINES"] = path;
process.env["XDG_CONFIG_HOME"] = folder;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const drafts = join(folder, "pipelines.draft.json");
beforeEach(() => {
  rmSync(path, { force: true });
  rmSync(drafts, { force: true });
});

const pipelineCommand = pipelineCommandWith(
  Layer.effect(Dispatcher, Effect.die("these tests do not run pipeline place")),
);

const runComposite = (...args: ReadonlyArray<string>) =>
  Command.runWith(compositeCommand, { version: "test" })(args);

const refuseComposite = (...args: ReadonlyArray<string>) =>
  Command.runWith(compositeCommand, { version: "test" })(args).pipe(
    Effect.flip,
    Effect.map((error) => ("detail" in error ? String(error.detail) : String(error))),
  );

const runPipeline = (...args: ReadonlyArray<string>) =>
  Command.runWith(pipelineCommand, { version: "test" })(args);

const refusePipeline = (...args: ReadonlyArray<string>) =>
  Command.runWith(pipelineCommand, { version: "test" })(args).pipe(
    Effect.flip,
    Effect.map((error) => ("detail" in error ? String(error.detail) : String(error))),
  );

const change = (value: unknown) => JSON.stringify(value);

/** What a run of the composite command prints. */
const printedComposite = (...args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => vi.spyOn(console, "log").mockImplementation(() => {})),
    (log) =>
      runComposite(...args).pipe(
        Effect.map(() => log.mock.calls.map((call) => call.join(" ")).join("\n")),
      ),
    (log) => Effect.sync(() => log.mockRestore()),
  );

const reviewLoop = {
  entries: [{ id: "entry-review-gate", name: "review-gate", block: "review-gate" }],
  exits: [
    { id: "exit-landable", name: "landable" },
    { id: "exit-rework", name: "rework" },
  ],
  params: [] as Array<unknown>,
  blocks: [
    { kind: "gate", id: "review-gate", step: "review", next: "review" },
    {
      kind: "agent",
      id: "review",
      role: "review",
      model: "reviewers",
      exits: [
        { id: "approved", name: "approved", to: "out:exit-landable" },
        { id: "returned", name: "returned", to: "out:exit-rework", fails: "author" },
      ],
    },
  ],
};

const pipelineWithReviewLoop = (of = "review-loop") => {
  const nodes = EXAMPLE_PIPELINES.checkout.nodes
    .filter((node) => node.id !== "review-gate" && node.id !== "review")
    .map((node) =>
      node.kind === "agent" && node.id === "author"
        ? {
            ...node,
            exits: node.exits.map((exit) =>
              exit.to === "review-gate" ? { ...exit, to: "checks" } : exit,
            ),
          }
        : node,
    );
  return {
    nodes: [
      ...nodes,
      {
        kind: "composite",
        id: "checks",
        of,
        prefix: "checks.",
        set: {},
        exits: [
          { id: "exit-landable", to: "land-gate" },
          { id: "exit-rework", to: "climb" },
        ],
      },
    ],
  };
};

const writeReviewLoopProject = (project = "amux") => {
  writeFileSync(
    path,
    JSON.stringify({
      pipelines: { [project]: pipelineWithReviewLoop() },
      composites: { "review-loop": reviewLoop },
    }),
  );
};

layer(cheapRungPlatform, { excludeTestServices: true })("foreman composite", (it) => {
  it.effect("edit, show, save and discard round-trip a definition draft", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "ok" }),
      );
      const draft = JSON.parse(readFileSync(drafts, "utf8")).composites["review-loop"];
      expect(
        draft.definition.exits.find((exit: { id: string }) => exit.id === "exit-landable").name,
      ).toBe("ok");
      expect(JSON.parse(readFileSync(path, "utf8")).composites["review-loop"]).toEqual(reviewLoop);

      yield* runComposite("show", "review-loop", "--json");
      yield* runComposite("save", "review-loop");
      expect(
        JSON.parse(readFileSync(path, "utf8")).composites["review-loop"].exits.find(
          (exit: { id: string }) => exit.id === "exit-landable",
        ).name,
      ).toBe("ok");
      expect(JSON.parse(readFileSync(drafts, "utf8")).composites).toEqual({});

      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "landable" }),
      );
      yield* runComposite("discard", "review-loop");
      expect(JSON.parse(readFileSync(drafts, "utf8")).composites).toEqual({});
      expect(
        JSON.parse(readFileSync(path, "utf8")).composites["review-loop"].exits.find(
          (exit: { id: string }) => exit.id === "exit-landable",
        ).name,
      ).toBe("ok");
    }),
  );

  it.effect(
    "a definition save that would break one project's pipeline is refused and names it",
    () =>
      Effect.gen(function* () {
        writeReviewLoopProject("amux");
        // Drop the review agent the entry gate hands off to, so amux's expansion cannot resolve that wire.
        yield* runComposite("edit", "review-loop", change({ _tag: "Remove", id: "review" }));
        const refused = yield* refuseComposite("save", "review-loop");
        expect(refused).toMatch(/amux/);
        expect(refused).toMatch(/review-gate|entry|unknown|missing|reaches/i);
        expect(JSON.parse(readFileSync(path, "utf8")).composites["review-loop"]).toEqual(
          reviewLoop,
        );
        expect(JSON.parse(readFileSync(drafts, "utf8")).composites["review-loop"]).toBeDefined();
      }),
  );

  it.effect("removing a definition's entry block is refused, and the draft keeps the entry", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      const refused = yield* refuseComposite(
        "edit",
        "review-loop",
        change({ _tag: "Remove", id: "review-gate" }),
      );
      expect(refused).toMatch(/review-gate/);
      expect(refused).toMatch(/entry/);
      expect(existsSync(drafts)).toBe(false);
    }),
  );

  it.effect("removing the last entry is refused", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      const refused = yield* refuseComposite(
        "edit",
        "review-loop",
        change({ _tag: "RemoveEntry", id: "entry-review-gate" }),
      );
      expect(refused).toMatch(/last entry/);
    }),
  );

  it.effect("a save with no entry is refused when no project uses the definition", () =>
    Effect.gen(function* () {
      writeFileSync(
        path,
        JSON.stringify({ pipelines: {}, composites: { "review-loop": reviewLoop } }),
      );
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "ok" }),
      );
      const draftFile = JSON.parse(readFileSync(drafts, "utf8"));
      draftFile.composites["review-loop"].definition.entries = [];
      writeFileSync(drafts, JSON.stringify(draftFile));
      const refused = yield* refuseComposite("save", "review-loop");
      expect(refused).toMatch(/no entry/);
      expect(JSON.parse(readFileSync(path, "utf8")).composites["review-loop"]).toEqual(reviewLoop);
    }),
  );

  it.effect("a save with a dangling entry is refused when no project uses the definition", () =>
    Effect.gen(function* () {
      writeFileSync(
        path,
        JSON.stringify({ pipelines: {}, composites: { "review-loop": reviewLoop } }),
      );
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "ok" }),
      );
      const draftFile = JSON.parse(readFileSync(drafts, "utf8"));
      draftFile.composites["review-loop"].definition.entries[0].block = "nowhere";
      writeFileSync(drafts, JSON.stringify(draftFile));
      const refused = yield* refuseComposite("save", "review-loop");
      expect(refused).toMatch(/nowhere/);
      expect(JSON.parse(readFileSync(path, "utf8")).composites["review-loop"]).toEqual(reviewLoop);
    }),
  );

  it.effect(
    "prompt renders a definition's block from its draft by the definition-local id, else from the stored definition",
    () =>
      Effect.gen(function* () {
        writeReviewLoopProject();
        const prompts = join(folder, "foreman", "prompts");
        mkdirSync(prompts, { recursive: true });
        writeFileSync(join(prompts, "probe-custom.md"), "COMPOSITE DRAFT MARKER for {{ task }}");
        try {
          const stored = yield* printedComposite("prompt", "review-loop", "review");
          expect(stored).not.toContain("COMPOSITE DRAFT MARKER");
          // No change verb sets `instructions`; a draft that reads other instructions
          // is a draft file the operator or the pane's editor wrote.
          yield* runComposite(
            "edit",
            "review-loop",
            change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "ok" }),
          );
          const draftFile = JSON.parse(readFileSync(drafts, "utf8"));
          const blocks = draftFile.composites["review-loop"].definition.blocks;
          blocks[blocks.findIndex((one: { id: string }) => one.id === "review")].instructions =
            "probe-custom";
          writeFileSync(drafts, JSON.stringify(draftFile));
          const edited = yield* printedComposite("prompt", "review-loop", "review");
          expect(edited).toContain("COMPOSITE DRAFT MARKER for trace");
          expect(edited).toContain("`foreman exit trace approved`");
          expect(yield* refuseComposite("prompt", "review-loop", "review-gate")).toBe(
            "composite review-loop has no agent block named review-gate",
          );
          expect(yield* refuseComposite("prompt", "nobody", "review")).toBe(
            "no composite named nobody",
          );
        } finally {
          rmSync(join(folder, "foreman"), { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "a nested instance in an opened definition lists every exit in show and edit, the queued one routable to an outer out",
    () =>
      Effect.gen(function* () {
        // `outer` holds one instance of review-loop whose second exit returns to the queue,
        // which the drawing has no wire for.
        const outer = {
          entries: [{ id: "entry-nested", name: "nested", block: "nested" }],
          exits: [{ id: "exit-done", name: "done" }],
          params: [],
          blocks: [
            {
              kind: "composite",
              id: "nested",
              of: "review-loop",
              prefix: "nested.",
              set: {},
              exits: [
                { id: "exit-landable", to: "out:exit-done" },
                { id: "exit-rework", to: "queue" },
              ],
            },
          ],
        };
        writeFileSync(
          path,
          JSON.stringify({
            pipelines: { amux: pipelineWithReviewLoop() },
            composites: { "review-loop": reviewLoop, outer },
          }),
        );
        const exitsOf = (shown: {
          drawing: { blocks: ReadonlyArray<{ id: string; exits?: unknown }> };
        }) => shown.drawing.blocks.find((block) => block.id === "nested")?.exits;
        const queued = [
          { id: "exit-landable", name: "landable", to: "out:exit-done" },
          { id: "exit-rework", name: "rework", to: "queue" },
        ];

        expect(exitsOf(JSON.parse(yield* printedComposite("show", "outer", "--json")))).toEqual(
          queued,
        );
        const rerouted = JSON.parse(
          yield* printedComposite(
            "edit",
            "outer",
            change({
              _tag: "Rejoin",
              wire: { from: "nested", port: "exit:exit-rework" },
              to: "out:exit-done",
            }),
            "--json",
          ),
        );
        expect(exitsOf(rerouted)).toEqual([
          queued[0],
          { id: "exit-rework", name: "rework", to: "out:exit-done" },
        ]);
      }),
  );

  it.effect("a definition a project draft made is not readable until that draft is saved", () =>
    Effect.gen(function* () {
      writeFileSync(path, JSON.stringify({ pipelines: { amux: EXAMPLE_PIPELINES.checkout } }));
      yield* runPipeline(
        "edit",
        "amux",
        change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "review-loop" }),
      );
      const refused = yield* refuseComposite("show", "review-loop", "--json");
      expect(refused).toContain("save that project's draft");
      expect(refused).not.toContain("no composite named");
      yield* runPipeline("save", "amux");
      expect(yield* runComposite("show", "review-loop", "--json")).toBeUndefined();
    }),
  );

  it.effect("save refuses when the definition changed since its draft began", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-rework", name: "back" }),
      );
      // Another writer changes the stored definition under the draft.
      const file = JSON.parse(readFileSync(path, "utf8"));
      file.composites["review-loop"] = {
        ...reviewLoop,
        exits: reviewLoop.exits.map((exit) =>
          exit.id === "exit-landable" ? { ...exit, name: "ship" } : exit,
        ),
      };
      writeFileSync(path, JSON.stringify(file));
      expect(yield* refuseComposite("save", "review-loop")).toMatch(
        /changed since this draft began/,
      );
    }),
  );

  it.effect("a project draft save refuses when a definition it uses changed", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runPipeline(
        "edit",
        "amux",
        change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "fast-forward" } }),
      );
      const draft = JSON.parse(readFileSync(drafts, "utf8")).drafts.amux;
      expect(draft.bases["review-loop"]).toBeDefined();

      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "RenameCompositeExit", id: "exit-landable", name: "ok" }),
      );
      yield* runComposite("save", "review-loop");

      expect(yield* refusePipeline("save", "amux")).toMatch(/composite this draft uses changed/);
      expect(JSON.parse(readFileSync(drafts, "utf8")).drafts.amux).toBeDefined();
    }),
  );

  it.effect("a project draft save refuses when a nested definition it reaches changed", () =>
    Effect.gen(function* () {
      // review-loop nests inner-step; the project only instances review-loop.
      const inner = {
        entries: [{ id: "entry-review-gate", name: "review-gate", block: "review-gate" }],
        exits: [
          { id: "exit-landable", name: "landable" },
          { id: "exit-rework", name: "rework" },
        ],
        params: [],
        blocks: reviewLoop.blocks,
      };
      const outer = {
        entries: [{ id: "entry-nested", name: "nested", block: "nested" }],
        exits: [
          { id: "exit-landable", name: "landable" },
          { id: "exit-rework", name: "rework" },
        ],
        params: [],
        blocks: [
          {
            kind: "composite",
            id: "nested",
            of: "inner-step",
            prefix: "",
            set: {},
            exits: [
              { id: "exit-landable", to: "out:exit-landable" },
              { id: "exit-rework", to: "out:exit-rework" },
            ],
          },
        ],
      };
      writeFileSync(
        path,
        JSON.stringify({
          pipelines: { amux: pipelineWithReviewLoop() },
          composites: { "inner-step": inner, "review-loop": outer },
        }),
      );
      yield* runPipeline(
        "edit",
        "amux",
        change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "fast-forward" } }),
      );
      expect(
        JSON.parse(readFileSync(drafts, "utf8")).drafts.amux.bases["inner-step"],
      ).toBeDefined();

      const file = JSON.parse(readFileSync(path, "utf8"));
      file.composites["inner-step"] = {
        ...inner,
        exits: inner.exits.map((exit) =>
          exit.id === "exit-landable" ? { ...exit, name: "ship" } : exit,
        ),
      };
      writeFileSync(path, JSON.stringify(file));
      expect(yield* refusePipeline("save", "amux")).toMatch(/inner-step/);
    }),
  );

  it.effect("AddParam and SetEntry edit the definition draft", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runComposite(
        "edit",
        "review-loop",
        change({
          _tag: "AddParam",
          name: "reviewer",
          default: "reviewers",
          sets: [{ block: "review", field: "model" }],
        }),
      );
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "SetEntry", id: "entry-review-gate", block: "review" }),
      );
      const definition = JSON.parse(readFileSync(drafts, "utf8")).composites["review-loop"]
        .definition;
      expect(definition.entries[0].block).toBe("review");
      expect(definition.params).toEqual([
        { name: "reviewer", default: "reviewers", sets: [{ block: "review", field: "model" }] },
      ]);
      // SetEntry to review skips the gate, so save would break amux; put the entry back.
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "SetEntry", id: "entry-review-gate", block: "review-gate" }),
      );
      yield* runComposite("save", "review-loop");
      expect(JSON.parse(readFileSync(path, "utf8")).composites["review-loop"].params).toEqual([
        { name: "reviewer", default: "reviewers", sets: [{ block: "review", field: "model" }] },
      ]);
    }),
  );

  it.effect("Rejoin to out:<exit id> is allowed on a definition draft", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runComposite(
        "edit",
        "review-loop",
        change({
          _tag: "Rejoin",
          wire: { from: "review", port: "exit:approved" },
          to: "out:exit-rework",
        }),
      );
      const review = JSON.parse(readFileSync(drafts, "utf8")).composites[
        "review-loop"
      ].definition.blocks.find((block: { id: string }) => block.id === "review");
      expect(review.exits[0].to).toBe("out:exit-rework");
    }),
  );

  it.effect("Unpack of a definition's entry instance moves the entry into the expansion", () =>
    Effect.gen(function* () {
      const outer = {
        entries: [{ id: "entry-nested", name: "nested", block: "nested" }],
        exits: reviewLoop.exits,
        params: [],
        blocks: [
          {
            kind: "composite",
            id: "nested",
            of: "review-loop",
            prefix: "nested.",
            set: {},
            exits: [
              { id: "exit-landable", to: "out:exit-landable" },
              { id: "exit-rework", to: "out:exit-rework" },
            ],
          },
        ],
      };
      writeFileSync(
        path,
        JSON.stringify({
          pipelines: { amux: pipelineWithReviewLoop("outer") },
          composites: { "review-loop": reviewLoop, outer },
        }),
      );
      yield* runComposite("edit", "outer", change({ _tag: "Unpack", id: "nested" }));
      const definition = JSON.parse(readFileSync(drafts, "utf8")).composites.outer.definition;
      const entry = definition.entries[0].block;
      expect(definition.blocks.map((block: { id: string }) => block.id)).toContain(entry);
      yield* runComposite("save", "outer");
      expect(JSON.parse(readFileSync(path, "utf8")).composites.outer.entries[0].block).toBe(entry);
    }),
  );

  it.effect("MakeComposite packs a selection that holds the definition's entry", () =>
    Effect.gen(function* () {
      writeReviewLoopProject();
      yield* runComposite(
        "edit",
        "review-loop",
        change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "inner" }),
      );
      const definition = JSON.parse(readFileSync(drafts, "utf8")).composites["review-loop"]
        .definition;
      expect(definition.entries[0].block).toBe("inner");
      yield* runComposite("save", "review-loop");
      expect(JSON.parse(readFileSync(path, "utf8")).composites.inner.entries[0].block).toBe(
        "review-gate",
      );
    }),
  );

  it.effect("AddParam without a default saves, and the parameter holds no default key", () =>
    Effect.gen(function* () {
      // The project's instance must set a parameter that has no default, or save refuses it.
      const pipeline = pipelineWithReviewLoop();
      const setting = {
        nodes: pipeline.nodes.map((node) =>
          node.id === "checks" ? { ...node, set: { reviewer: "reviewers" } } : node,
        ),
      };
      writeFileSync(
        path,
        JSON.stringify({ pipelines: { amux: setting }, composites: { "review-loop": reviewLoop } }),
      );
      yield* runComposite(
        "edit",
        "review-loop",
        change({
          _tag: "AddParam",
          name: "reviewer",
          sets: [{ block: "review", field: "model" }],
        }),
      );
      yield* runComposite("save", "review-loop");
      const stored = JSON.parse(readFileSync(path, "utf8")).composites["review-loop"].params;
      expect(stored).toEqual([{ name: "reviewer", sets: [{ block: "review", field: "model" }] }]);
      expect(Object.hasOwn(stored[0], "default")).toBe(false);
    }),
  );
});
