import { afterAll, beforeEach, describe, expect, it, layer, vi } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher } from "./dispatcher/index.ts";
import { pipelineCommand as pipelineCommandWith } from "./pipeline-command.ts";
import { readPipelines } from "./pipeline-file.ts";

import { cheapRungPlatform } from "./scratch-store.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-pipeline-command-"));
const path = join(folder, "pipelines.json");
process.env["FOREMAN_PIPELINES"] = path;
// `instructions` writes the operator's prompts directory, under the config directory.
process.env["XDG_CONFIG_HOME"] = folder;
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const drafts = join(folder, "pipelines.draft.json");
beforeEach(() => {
  rmSync(path, { force: true });
  rmSync(drafts, { force: true });
});

// `place` reads the dispatcher, and no test here runs it. The dispatcher's own
// tests cover `place`.
const pipelineCommand = pipelineCommandWith(
  Layer.effect(Dispatcher, Effect.die("these tests do not run pipeline place")),
);

const run = (...args: ReadonlyArray<string>) =>
  Command.runWith(pipelineCommand, { version: "test" })(args);

/** Sets the checkout pipeline for amux: the drawing a test then edits. */
const setCheckout = () => run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));

/** The detail of the error a refused command fails with. */
const refusal = (...args: ReadonlyArray<string>) =>
  Command.runWith(pipelineCommand, { version: "test" })(args).pipe(
    Effect.flip,
    Effect.map((error) => ("detail" in error ? String(error.detail) : String(error))),
  );

const fileWith = (pipeline: unknown) => {
  const file = join(folder, `drawn-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(pipeline));
  return file;
};

const pinned = {
  nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
    node.id === "author" ? { ...node, model: "cheap" } : node,
  ),
};

layer(cheapRungPlatform, { excludeTestServices: true })("foreman pipeline", (it) => {
  it.effect("set writes a pipeline that can run, and clear drops it", () =>
    Effect.gen(function* () {
      yield* run("set", "amux", fileWith(pinned));
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        pipelines: { amux: JSON.parse(JSON.stringify(pinned)) },
        composites: {},
      });

      yield* run("clear", "amux");
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ pipelines: {}, composites: {} });
    }),
  );

  it.effect("set refuses a pipeline the ladder cannot run, and writes nothing", () =>
    Effect.gen(function* () {
      const gone = {
        nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
          node.id === "author" ? { ...node, model: "strong" } : node,
        ),
      };
      expect(yield* refusal("set", "amux", fileWith(gone))).toMatch(/strong is no rung/);
      expect(existsSync(path)).toBe(false);
    }),
  );

  it.effect("set refuses a file that is no pipeline", () =>
    Effect.gen(function* () {
      expect(yield* refusal("set", "amux", fileWith({ nodes: [{ kind: "teleport" }] }))).toMatch(
        /is no pipeline/,
      );
      expect(existsSync(path)).toBe(false);
    }),
  );

  it.effect("check writes nothing", () =>
    Effect.gen(function* () {
      yield* run("check", fileWith(pinned));
      expect(existsSync(path)).toBe(false);
    }),
  );
});

describe("reading the pipelines file", () => {
  it.live("a file that does not decode reports its path and why", () =>
    Effect.gen(function* () {
      writeFileSync(path, "{ not json");
      const read = yield* readPipelines(path).pipe(Effect.provide(BunServices.layer));
      expect(read.error?.slice(0, `${path} does not decode: `.length)).toBe(
        `${path} does not decode: `,
      );
      expect(read.error?.length).toBeGreaterThan(`${path} does not decode: `.length);
    }),
  );
});

layer(cheapRungPlatform, { excludeTestServices: true })(
  "drawing a project that has no pipeline",
  (it) => {
    const change = (value: unknown) => JSON.stringify(value);
    const draftOf = () => JSON.parse(readFileSync(drafts, "utf8")).drafts.amux;

    it.effect("a new source opens a draft, and the + on its loose way on inserts a block", () =>
      Effect.gen(function* () {
        expect(existsSync(path)).toBe(false);
        yield* run("edit", "amux", change({ _tag: "AddSource", filter: "" }));
        expect(draftOf().base).toBeNull();
        expect(draftOf().pipeline.nodes).toMatchObject([{ kind: "source", filter: "" }]);
        const source = draftOf().pipeline.nodes[0].id;
        yield* run(
          "edit",
          "amux",
          change({ _tag: "InsertOn", wire: { from: source, port: "next" }, kind: "gate" }),
        );
        const nodes = draftOf().pipeline.nodes;
        expect(nodes.map((node: { kind: string }) => node.kind)).toEqual(["source", "gate"]);
        expect(nodes[0].next).toBe(nodes[1].id);
      }),
    );
  },
);

layer(cheapRungPlatform, { excludeTestServices: true })("drawing a draft", (it) => {
  // A project with no drawing runs the empty pipeline; these edits start from the checkout one.
  const change = (value: unknown) => JSON.stringify(value);
  const draftOf = () => JSON.parse(readFileSync(drafts, "utf8")).drafts.amux;

  it.effect(
    "edit starts a draft from the pipeline the project runs, and leaves that pipeline as it is",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("edit", "amux", change({ _tag: "Remove", id: "climb" }));
        expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
          EXAMPLE_PIPELINES.checkout,
        );
        expect(draftOf().base).toEqual(EXAMPLE_PIPELINES.checkout);
        expect(draftOf().pipeline.nodes.some((node: { id: string }) => node.id === "climb")).toBe(
          false,
        );
      }),
  );

  it.effect(
    "move writes a block's position to the draft, and save writes it beside the blocks",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("edit", "amux", change({ _tag: "Move", id: "climb", x: 240, y: 120 }));
        expect(draftOf().pipeline.positions).toEqual({ climb: { x: 240, y: 120 } });
        // The drawing the project runs is untouched until save, and its wires are the same ones.
        expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
          EXAMPLE_PIPELINES.checkout,
        );
        yield* run("save", "amux");
        const saved = JSON.parse(readFileSync(path, "utf8")).pipelines.amux;
        expect(saved.positions).toEqual({ climb: { x: 240, y: 120 } });
        expect(saved.nodes).toEqual(EXAMPLE_PIPELINES.checkout.nodes);
      }),
  );

  it.effect(
    "turn stores the side a block faces, a move keeps it, and a turn with no side or a removal clears it",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("edit", "amux", change({ _tag: "Turn", id: "review", facing: "down" }));
        yield* run("edit", "amux", change({ _tag: "Move", id: "review", x: 40, y: 40 }));
        expect(draftOf().pipeline.facings).toEqual({ review: "down" });
        yield* run("edit", "amux", change({ _tag: "Turn", id: "review" }));
        expect(draftOf().pipeline.facings).toBeUndefined();
        yield* run("edit", "amux", change({ _tag: "Turn", id: "climb", facing: "left" }));
        yield* run("edit", "amux", change({ _tag: "Remove", id: "climb" }));
        expect(draftOf().pipeline.facings).toBeUndefined();
        expect(yield* refusal("edit", "amux", change({ _tag: "Turn", id: "nowhere" }))).toBe(
          "the pipeline has no block nowhere",
        );
      }),
  );

  it.effect("place puts a dragged-in block at the point it was dropped", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run(
        "edit",
        "amux",
        change({ _tag: "Place", kind: "gate", id: "extra", at: { x: 36, y: 64 } }),
      );
      expect(draftOf().pipeline.positions).toEqual({ extra: { x: 36, y: 64 } });
      expect(
        draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "extra"),
      ).toMatchObject({ kind: "gate" });
    }),
  );

  it.effect("a position in the canvas's negative corner is refused", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      expect(
        yield* refusal("edit", "amux", change({ _tag: "Move", id: "climb", x: -1, y: 10 })),
      ).toBe("(-1, 10) is no drawing position: both are zero or more");
      expect(
        yield* refusal("edit", "amux", change({ _tag: "Move", id: "nowhere", x: 1, y: 10 })),
      ).toBe("the pipeline has no block nowhere");
    }),
  );

  it.effect(
    "an instance inserted from the palette draws every exit by the definition's name, the queue ones too",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
        yield* run(
          "edit",
          "amux",
          change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "review-loop" }),
        );
        yield* run(
          "edit",
          "amux",
          change({
            _tag: "InsertOn",
            wire: { from: "queue", port: "next" },
            kind: "composite",
            of: "review-loop",
          }),
        );
        const shown = JSON.parse(yield* printed("show", "amux", "--json"));
        const blocks = shown.draft.drawing.blocks.filter(
          (one: { kind: string }) => one.kind === "composite",
        );
        const inserted = blocks.find((one: { exits: ReadonlyArray<{ to: string }> }) =>
          one.exits.some((exit) => exit.to === "queue"),
        );
        // The first exit leads on; every later one returns to the queue, a stub the drawing still draws.
        expect(inserted.exits.map((exit: { to: string }) => exit.to === "queue")).toEqual(
          inserted.exits.map((_: unknown, at: number) => at > 0),
        );
        const names = draftOf().composites["review-loop"].exits.map(
          (exit: { name: string }) => exit.name,
        );
        expect(inserted.exits.map((exit: { name: string }) => exit.name)).toEqual(names);
        expect(
          shown.draft.drawing.wires.filter((wire: { from: string }) => wire.from === inserted.id),
        ).toHaveLength(inserted.exits.length);
      }),
  );

  it.effect("save checks the draft, then writes it as the pipeline the project runs", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("set", "amux", fileWith(pinned));
      yield* run(
        "edit",
        "amux",
        change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "fast-forward" } }),
      );
      yield* run("save", "amux");
      const saved = JSON.parse(readFileSync(path, "utf8")).pipelines.amux;
      expect(saved.nodes.find((node: { id: string }) => node.id === "land").how).toBe(
        "fast-forward",
      );
      expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
    }),
  );

  it.effect("MakeComposite carries the definition on the draft, and save writes both", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
      yield* run(
        "edit",
        "amux",
        change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "review-loop" }),
      );
      const draft = draftOf();
      expect(draft.composites["review-loop"]).toBeDefined();
      expect(draft.pipeline.nodes.some((node: { kind: string }) => node.kind === "composite")).toBe(
        true,
      );
      expect(JSON.parse(readFileSync(path, "utf8")).composites).toEqual({});
      yield* run("save", "amux");
      const file = JSON.parse(readFileSync(path, "utf8"));
      expect(file.composites["review-loop"]).toBeDefined();
      expect(
        file.pipelines.amux.nodes.some((node: { kind: string }) => node.kind === "composite"),
      ).toBe(true);
      expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
    }),
  );

  it.effect(
    "a save refuses a definition another project's save already created, and keeps the first",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
        yield* run("set", "fibrae", fileWith(EXAMPLE_PIPELINES.checkout));
        const make = change({
          _tag: "MakeComposite",
          ids: ["review-gate", "review"],
          name: "shared",
        });
        yield* run("edit", "amux", make);
        yield* run("edit", "fibrae", make);
        yield* run("save", "amux");
        const first = JSON.parse(readFileSync(path, "utf8")).composites.shared;
        expect(first).toBeDefined();
        const refused = yield* refusal("save", "fibrae");
        expect(refused).toContain("shared");
        const file = JSON.parse(readFileSync(path, "utf8"));
        expect(file.composites.shared).toEqual(first);
        expect(JSON.parse(readFileSync(drafts, "utf8")).drafts.fibrae).toBeDefined();
      }),
  );

  it.effect("one change of a land to pull-request leaves a draft that saves", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("set", "amux", fileWith(EXAMPLE_PIPELINES.worktree));
      yield* run(
        "edit",
        "amux",
        change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "pull-request" } }),
      );
      yield* run("save", "amux");
      const read = yield* readPipelines(path).pipe(Effect.provide(BunServices.layer));
      const saved = read.value.pipelines["amux"]?.nodes ?? [];
      expect(saved.find((node) => node.kind === "land")).toMatchObject({ how: "pull-request" });
      expect(saved.some((node) => node.kind === "gate" && node.step === "publish")).toBe(true);
    }),
  );

  it.effect("save refuses a draft that cannot run, and keeps it", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run(
        "edit",
        "amux",
        change({
          _tag: "InsertOn",
          wire: { from: "queue", port: "next" },
          kind: "command",
          of: "check",
        }),
      );
      expect(yield* refusal("save", "amux")).toMatch(/cannot run/);
      expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
        EXAMPLE_PIPELINES.checkout,
      );
      expect(draftOf()).toBeDefined();
    }),
  );

  it.effect(
    "removing the only source keeps the rest of the draft, which saves and takes no task",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        yield* run("edit", "amux", change({ _tag: "Remove", id: "queue" }));
        expect(draftOf().pipeline.nodes.map((node: { id: string }) => node.id)).toContain("author");
        yield* run("save", "amux");
        expect(existsSync(path)).toBe(true);
      }),
  );

  it.effect("save refuses when the pipeline changed since the draft began", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("edit", "amux", change({ _tag: "SwapEnd", id: "land" }));
      yield* run("set", "amux", fileWith(pinned));
      expect(yield* refusal("save", "amux")).toMatch(/changed since this draft began/);
    }),
  );

  it.effect("a rejoin to an earlier block is written, and save names the loop nothing ends", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run(
        "edit",
        "amux",
        change({ _tag: "Rejoin", wire: { from: "review", port: "exit:approved" }, to: "start" }),
      );
      expect(
        draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "review").exits[0],
      ).toEqual({ id: "approved", name: "approved", to: "start" });
      expect(yield* refusal("save", "amux")).toMatch(/nothing ends the loop/);
    }),
  );

  it.effect("an exit added, wired back to the author's gate and charged lets the draft save", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("edit", "amux", change({ _tag: "AddExit", id: "author", name: "stuck" }));
      yield* run(
        "edit",
        "amux",
        change({ _tag: "Rejoin", wire: { from: "author", port: "exit:stuck" }, to: "start" }),
      );
      expect(yield* refusal("save", "amux")).toMatch(
        /loop through author, start, and nothing ends/,
      );
      yield* run(
        "edit",
        "amux",
        change({ _tag: "ChargeExit", id: "author", name: "stuck", fails: "self" }),
      );
      yield* run(
        "edit",
        "amux",
        change({ _tag: "RenameExit", id: "author", name: "stuck", to: "blocked" }),
      );
      yield* run("save", "amux");
      expect(
        JSON.parse(readFileSync(path, "utf8")).pipelines.amux.nodes.find(
          (node: { id: string }) => node.id === "author",
        ).exits,
      ).toEqual([
        { id: "done", name: "done", to: "review-gate" },
        { id: "already-done", name: "already-done", to: "review-gate", empty: "claim" },
        {
          id: expect.stringMatching(/^exit-[a-z]{10}$/),
          name: "blocked",
          to: "start",
          fails: "self",
        },
      ]);
      yield* run("edit", "amux", change({ _tag: "RemoveExit", id: "author", name: "blocked" }));
      expect(
        draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").exits,
      ).toHaveLength(2);
    }),
  );

  it.effect("an exit name the block has, or an exit on a command, is refused", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      expect(
        yield* refusal("edit", "amux", change({ _tag: "AddExit", id: "author", name: "done" })),
      ).toMatch(/author already has an exit named done/);
      expect(
        yield* refusal(
          "edit",
          "amux",
          change({ _tag: "RenameExit", id: "review", name: "returned", to: "approved" }),
        ),
      ).toMatch(/review already has an exit named approved/);
      expect(existsSync(drafts)).toBe(false);
      yield* run(
        "edit",
        "amux",
        change({
          _tag: "InsertOn",
          wire: { from: "author", port: "exit:done" },
          kind: "command",
          of: "check",
        }),
      );
      const check = draftOf().pipeline.nodes.find(
        (node: { kind: string }) => node.kind === "command",
      ).id;
      expect(
        yield* refusal("edit", "amux", change({ _tag: "RemoveExit", id: check, name: "failed" })),
      ).toMatch(/a command, and its exits are the command's/);
      expect(
        yield* refusal(
          "edit",
          "amux",
          change({ _tag: "SetEmpty", id: "review", name: "approved", empty: "claim" }),
        ),
      ).toMatch(/review is no author, and only an author claims/);
    }),
  );

  it.effect("a rejoin to a block the pipeline lacks is refused, and the draft is not written", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      expect(
        yield* refusal(
          "edit",
          "amux",
          change({ _tag: "Rejoin", wire: { from: "land-gate", port: "next" }, to: "nowhere" }),
        ),
      ).toMatch(/one of them is not in the pipeline/);
      expect(existsSync(drafts)).toBe(false);
    }),
  );

  it.effect("an agent setting takes the slots the block itself allows", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      const setting = (slots: number) =>
        change({
          _tag: "Configure",
          id: "author",
          setting: { kind: "agent", role: "author", model: "ladder", slots },
        });
      const refused = yield* refusal("edit", "amux", setting(0));
      expect(refused).toMatch(/greater than 0/);
      expect(refused).not.toMatch(/Missing key/);
      expect(existsSync(drafts)).toBe(false);
      yield* run("edit", "amux", setting(2));
      expect(
        draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").slots,
      ).toBe(2);
    }),
  );

  it.effect(
    "an agent setting sets vars, keeps them when absent, and an empty record clears them",
    () =>
      Effect.gen(function* () {
        yield* setCheckout();
        const setting = (extra: object) =>
          change({
            _tag: "Configure",
            id: "author",
            setting: { kind: "agent", role: "author", model: "ladder", ...extra },
          });
        const authorVars = () =>
          draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").vars;
        yield* run("edit", "amux", setting({ vars: { focus: "speed" } }));
        expect(authorVars()).toEqual({ focus: "speed" });
        yield* run("edit", "amux", setting({}));
        expect(authorVars()).toEqual({ focus: "speed" });
        yield* run("edit", "amux", setting({ vars: {} }));
        expect(authorVars()).toBeUndefined();
      }),
  );

  it.effect("a setting for another kind of block is refused by name", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      const refused = yield* refusal(
        "edit",
        "amux",
        change({
          _tag: "Configure",
          id: "queue",
          setting: { kind: "command", set: { command: "bun test" } },
        }),
      );
      expect(refused).toMatch(/queue is a source, so it takes no command setting/);
      expect(existsSync(drafts)).toBe(false);
    }),
  );

  it.effect("discard drops the draft", () =>
    Effect.gen(function* () {
      yield* setCheckout();
      yield* run("edit", "amux", change({ _tag: "SwapEnd", id: "land" }));
      yield* run("discard", "amux");
      expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
    }),
  );
});

/** What a run of the command prints. */
const printed = (...args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => vi.spyOn(console, "log").mockImplementation(() => {})),
    (log) =>
      run(...args).pipe(Effect.map(() => log.mock.calls.map((call) => call.join(" ")).join("\n"))),
    (log) => Effect.sync(() => log.mockRestore()),
  );

layer(cheapRungPlatform, { excludeTestServices: true })(
  "foreman pipeline prompt and instructions",
  (it) => {
    // These tests start from the checkout pipeline.
    const change = (value: unknown) => JSON.stringify(value);
    const own = join(folder, "foreman", "prompts", "author.md");
    beforeEach(() => rmSync(join(folder, "foreman"), { recursive: true, force: true }));

    it.effect(
      "prompt shows a draft's agent block for a pretend task, with the exits the draft gives it",
      () =>
        Effect.gen(function* () {
          yield* setCheckout();
          yield* run("edit", "amux", change({ _tag: "AddExit", id: "author", name: "stuck" }));
          yield* run(
            "edit",
            "amux",
            change({ _tag: "Rejoin", wire: { from: "author", port: "exit:stuck" }, to: "start" }),
          );
          const text = yield* printed("prompt", "amux", "author");
          expect(text).toContain("## Task\n\ntrace — a pretend task\nProject: amux.");
          expect(text).toContain("- `foreman exit trace stuck`: the task goes to start.");
          expect(text).toContain("Your task's work: `git log <base>..HEAD`");
        }),
    );

    it.effect("prompt names no block that is not an agent", () =>
      Effect.gen(function* () {
        yield* setCheckout();
        expect(yield* refusal("prompt", "amux", "land")).toBe(
          "amux's pipeline has no agent block named land",
        );
      }),
    );

    it.effect(
      "instructions prints the text foreman ships until the operator writes their own, which the prompt then carries",
      () =>
        Effect.gen(function* () {
          yield* setCheckout();
          expect(yield* printed("instructions", "author")).toBe(
            readFileSync(join(import.meta.dirname, "..", "prompts", "author.md"), "utf8"),
          );
          yield* run("instructions", "author", "Work on {{ task }} alone.");
          expect(readFileSync(own, "utf8")).toBe("Work on {{ task }} alone.");
          expect(yield* printed("instructions", "author")).toBe("Work on {{ task }} alone.");
          expect(yield* printed("prompt", "amux", "author")).toContain(
            "\n\nWork on trace alone.\n\n## Exits",
          );
        }),
    );

    it.effect(
      "instructions refuses a name that is no file name, and prints none for a name with no file",
      () =>
        Effect.gen(function* () {
          yield* setCheckout();
          expect(yield* refusal("instructions", "../policy", "text")).toBe(
            "../policy is no file name: use a-z, 0-9 and -",
          );
          expect(existsSync(join(folder, "foreman"))).toBe(false);
          expect(yield* refusal("instructions", "nobody")).toBe(
            "no instructions file is named nobody.md",
          );
        }),
    );
  },
);

layer(cheapRungPlatform, { excludeTestServices: true })("foreman pipeline check", (it) => {
  it.effect("refuses an instance whose definition the file lacks, and names the definition", () =>
    Effect.gen(function* () {
      const drawn = {
        nodes: [
          ...EXAMPLE_PIPELINES.checkout.nodes,
          {
            kind: "composite",
            id: "unknown",
            of: "absent",
            prefix: "unknown.",
            set: {},
            exits: [],
          },
        ],
      };
      expect(yield* refusal("check", fileWith(drawn))).toMatch(/absent is unknown/);
    }),
  );

  it.effect("an instance that replaces the review loop checks as the pipeline it expands to", () =>
    Effect.gen(function* () {
      const reviewLoop = {
        entries: [{ id: "entry-review-gate", name: "review-gate", block: "review-gate" }],
        exits: [
          { id: "exit-landable", name: "landable" },
          { id: "exit-rework", name: "rework" },
        ],
        params: [],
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
      writeFileSync(
        path,
        JSON.stringify({ pipelines: {}, composites: { "review-loop": reviewLoop } }),
      );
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
      const drawn = {
        nodes: [
          ...nodes,
          {
            kind: "composite",
            id: "checks",
            of: "review-loop",
            prefix: "checks.",
            set: {},
            exits: [
              { id: "exit-landable", to: "land-gate" },
              { id: "exit-rework", to: "climb" },
            ],
          },
        ],
      };
      // A missing block would refuse here; the instance's blocks must be found.
      expect(yield* run("check", fileWith(drawn))).toBeUndefined();
    }),
  );
});

layer(cheapRungPlatform, { excludeTestServices: true })(
  "foreman pipeline prompt with vars",
  (it) => {
    const reviewLoop = {
      entries: [{ id: "entry-review-gate", name: "review-gate", block: "review-gate" }],
      exits: [
        { id: "exit-landable", name: "landable" },
        { id: "exit-rework", name: "rework" },
      ],
      params: [
        { name: "focus", default: "style", sets: [{ block: "review", field: "vars.focus" }] },
      ],
      blocks: [
        { kind: "gate", id: "review-gate", step: "review", next: "review" },
        {
          kind: "agent",
          id: "review",
          role: "review",
          model: "reviewers",
          instructions: "focused",
          exits: [
            { id: "approved", name: "approved", to: "out:exit-landable" },
            { id: "returned", name: "returned", to: "out:exit-rework", fails: "author" },
          ],
        },
      ],
    };
    const instance = (id: string, set: object, rework: string) => ({
      kind: "composite",
      id,
      of: "review-loop",
      prefix: `${id}.`,
      set,
      exits: [
        { id: "exit-landable", to: "land-gate" },
        { id: "exit-rework", to: rework },
      ],
    });
    const drawn = {
      nodes: [
        ...EXAMPLE_PIPELINES.checkout.nodes
          .filter((node) => node.id !== "review-gate" && node.id !== "review")
          .map((node) =>
            node.kind === "agent" && node.id === "author"
              ? {
                  ...node,
                  exits: node.exits.map((exit) =>
                    exit.to === "review-gate" ? { ...exit, to: "first" } : exit,
                  ),
                }
              : node,
          ),
        instance("first", { focus: "security" }, "second"),
        instance("second", {}, "climb"),
      ],
    };
    beforeEach(() => {
      rmSync(join(folder, "foreman"), { recursive: true, force: true });
      writeFileSync(
        path,
        JSON.stringify({ pipelines: { amux: drawn }, composites: { "review-loop": reviewLoop } }),
      );
    });

    it.effect("each instance's prompt carries its own value of the var", () =>
      Effect.gen(function* () {
        yield* run("instructions", "focused", "Review for {{ focus }}.");
        expect(yield* printed("prompt", "amux", "first.review")).toContain("Review for security.");
        expect(yield* printed("prompt", "amux", "second.review")).toContain("Review for style.");
      }),
    );

    it.effect("instructions that use a var the block lacks stop the prompt", () =>
      Effect.gen(function* () {
        yield* run("instructions", "focused", "Review for {{ focus }}.");
        yield* run("instructions", "author", "Work on {{ focus }}.");
        expect(yield* refusal("prompt", "amux", "author")).toMatch(
          /\{\{ focus \}\} is no placeholder/,
        );
      }),
    );
  },
);
