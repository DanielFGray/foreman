import { afterAll, beforeEach, describe, expect, test, vi } from "@effect/vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Dispatcher } from "./dispatcher/index.ts";
import { pipelineCommand as pipelineCommandWith } from "./pipeline-command.ts";
import { readPipelines } from "./pipeline-file.ts";
import { Paths } from "./paths.ts";
import { Registry } from "./registry.ts";
import { scratchStore, seed } from "./scratch-store.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-pipeline-command-"));
const path = join(folder, "pipelines.json");
process.env["FOREMAN_PIPELINES"] = path;
// `instructions` writes the operator's prompts directory, under the config directory.
process.env["XDG_CONFIG_HOME"] = folder;
const store = scratchStore();
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});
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

await Effect.runPromise(
  seed(`
    INSERT INTO pools (pool, harness, provider_default) VALUES ('Pool', 'pi', 'prov');
    INSERT INTO models (model, provider, pool, harness, limit_scope) VALUES ('m1', 'prov', 'Pool', 'pi', 'pool');
    INSERT INTO ladder (rank, level, rung, model) VALUES (1, 1, 'cheap', 'm1');
  `).pipe(Effect.provide(store.layer)),
);

const platform = Layer.merge(
  store.registry,
  Paths.layer.pipe(Layer.provideMerge(BunServices.layer)),
);

const run = (...args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Command.runWith(pipelineCommand, { version: "test" })(args).pipe(Effect.provide(platform)),
  );

/** The detail of the error a refused command fails with. */
const refusal = (...args: ReadonlyArray<string>) =>
  Effect.runPromise(
    Command.runWith(pipelineCommand, { version: "test" })(args).pipe(
      Effect.flip,
      Effect.map((error) => ("detail" in error ? String(error.detail) : String(error))),
      Effect.provide(platform),
    ),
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

describe("foreman pipeline", () => {
  test("set writes a pipeline that can run, and clear drops it", async () => {
    await run("set", "amux", fileWith(pinned));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      pipelines: { amux: JSON.parse(JSON.stringify(pinned)) },
      composites: {},
    });

    await run("clear", "amux");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ pipelines: {}, composites: {} });
  });

  test("set refuses a pipeline the ladder cannot run, and writes nothing", async () => {
    const gone = {
      nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
        node.id === "author" ? { ...node, model: "strong" } : node,
      ),
    };
    expect(await refusal("set", "amux", fileWith(gone))).toMatch(/strong is no rung/);
    expect(existsSync(path)).toBe(false);
  });

  test("set refuses a file that is no pipeline", async () => {
    expect(await refusal("set", "amux", fileWith({ nodes: [{ kind: "teleport" }] }))).toMatch(
      /is no pipeline/,
    );
    expect(existsSync(path)).toBe(false);
  });

  test("check writes nothing", async () => {
    await run("check", fileWith(pinned));
    expect(existsSync(path)).toBe(false);
  });
});

describe("reading the pipelines file", () => {
  test("a file that does not decode reports its path and why", async () => {
    writeFileSync(path, "{ not json");
    const read = await Effect.runPromise(
      readPipelines(path).pipe(Effect.provide(BunServices.layer)),
    );
    expect(read.error?.slice(0, `${path} does not decode: `.length)).toBe(`${path} does not decode: `);
    expect(read.error?.length).toBeGreaterThan(`${path} does not decode: `.length);
  });
});

describe("drawing a project that has no pipeline", () => {
  const change = (value: unknown) => JSON.stringify(value);
  const draftOf = () => JSON.parse(readFileSync(drafts, "utf8")).drafts.amux;

  test("a new source opens a draft, and the + on its loose way on inserts a block", async () => {
    expect(existsSync(path)).toBe(false);
    await run("edit", "amux", change({ _tag: "AddSource", filter: "" }));
    expect(draftOf().base).toBeNull();
    expect(draftOf().pipeline.nodes).toMatchObject([{ kind: "source", filter: "" }]);
    const source = draftOf().pipeline.nodes[0].id;
    await run(
      "edit",
      "amux",
      change({ _tag: "InsertOn", wire: { from: source, port: "next" }, kind: "gate" }),
    );
    const nodes = draftOf().pipeline.nodes;
    expect(nodes.map((node: { kind: string }) => node.kind)).toEqual(["source", "gate"]);
    expect(nodes[0].next).toBe(nodes[1].id);
  });
});

describe("drawing a draft", () => {
  // A project with no drawing runs the empty pipeline; these edits start from the checkout one.
  beforeEach(() => run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout)));
  const change = (value: unknown) => JSON.stringify(value);
  const draftOf = () => JSON.parse(readFileSync(drafts, "utf8")).drafts.amux;

  test("edit starts a draft from the pipeline the project runs, and leaves that pipeline as it is", async () => {
    await run("edit", "amux", change({ _tag: "Remove", id: "climb" }));
    expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
      EXAMPLE_PIPELINES.checkout,
    );
    expect(draftOf().base).toEqual(EXAMPLE_PIPELINES.checkout);
    expect(draftOf().pipeline.nodes.some((node: { id: string }) => node.id === "climb")).toBe(
      false,
    );
  });

  test("move writes a block's position to the draft, and save writes it beside the blocks", async () => {
    await run("edit", "amux", change({ _tag: "Move", id: "climb", x: 240, y: 120 }));
    expect(draftOf().pipeline.positions).toEqual({ climb: { x: 240, y: 120 } });
    // The drawing the project runs is untouched until save, and its wires are the same ones.
    expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
      EXAMPLE_PIPELINES.checkout,
    );
    await run("save", "amux");
    const saved = JSON.parse(readFileSync(path, "utf8")).pipelines.amux;
    expect(saved.positions).toEqual({ climb: { x: 240, y: 120 } });
    expect(saved.nodes).toEqual(EXAMPLE_PIPELINES.checkout.nodes);
  });

  test("turn stores the side a block faces, a move keeps it, and a turn with no side or a removal clears it", async () => {
    await run("edit", "amux", change({ _tag: "Turn", id: "review", facing: "down" }));
    await run("edit", "amux", change({ _tag: "Move", id: "review", x: 40, y: 40 }));
    expect(draftOf().pipeline.facings).toEqual({ review: "down" });
    await run("edit", "amux", change({ _tag: "Turn", id: "review" }));
    expect(draftOf().pipeline.facings).toBeUndefined();
    await run("edit", "amux", change({ _tag: "Turn", id: "climb", facing: "left" }));
    await run("edit", "amux", change({ _tag: "Remove", id: "climb" }));
    expect(draftOf().pipeline.facings).toBeUndefined();
    expect(await refusal("edit", "amux", change({ _tag: "Turn", id: "nowhere" }))).toBe(
      "the pipeline has no block nowhere",
    );
  });

  test("place puts a dragged-in block at the point it was dropped", async () => {
    await run(
      "edit",
      "amux",
      change({ _tag: "Place", kind: "gate", id: "extra", at: { x: 36, y: 64 } }),
    );
    expect(draftOf().pipeline.positions).toEqual({ extra: { x: 36, y: 64 } });
    expect(
      draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "extra"),
    ).toMatchObject({ kind: "gate" });
  });

  test("a position in the canvas's negative corner is refused", async () => {
    expect(await refusal("edit", "amux", change({ _tag: "Move", id: "climb", x: -1, y: 10 }))).toBe(
      "(-1, 10) is no drawing position: both are zero or more",
    );
    expect(
      await refusal("edit", "amux", change({ _tag: "Move", id: "nowhere", x: 1, y: 10 })),
    ).toBe("the pipeline has no block nowhere");
  });

  test("an instance inserted from the palette draws every exit by the definition's name, the queue ones too", async () => {
    await run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
    await run(
      "edit",
      "amux",
      change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "review-loop" }),
    );
    await run(
      "edit",
      "amux",
      change({
        _tag: "InsertOn",
        wire: { from: "queue", port: "next" },
        kind: "composite",
        of: "review-loop",
      }),
    );
    const shown = JSON.parse(await printed("show", "amux", "--json"));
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
  });

  test("save checks the draft, then writes it as the pipeline the project runs", async () => {
    await run("set", "amux", fileWith(pinned));
    await run(
      "edit",
      "amux",
      change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "fast-forward" } }),
    );
    await run("save", "amux");
    const saved = JSON.parse(readFileSync(path, "utf8")).pipelines.amux;
    expect(saved.nodes.find((node: { id: string }) => node.id === "land").how).toBe("fast-forward");
    expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
  });

  test("MakeComposite carries the definition on the draft, and save writes both", async () => {
    await run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
    await run(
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
    await run("save", "amux");
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file.composites["review-loop"]).toBeDefined();
    expect(
      file.pipelines.amux.nodes.some((node: { kind: string }) => node.kind === "composite"),
    ).toBe(true);
    expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
  });

  test("a save refuses a definition another project's save already created, and keeps the first", async () => {
    await run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout));
    await run("set", "fibrae", fileWith(EXAMPLE_PIPELINES.checkout));
    const make = change({ _tag: "MakeComposite", ids: ["review-gate", "review"], name: "shared" });
    await run("edit", "amux", make);
    await run("edit", "fibrae", make);
    await run("save", "amux");
    const first = JSON.parse(readFileSync(path, "utf8")).composites.shared;
    expect(first).toBeDefined();
    const refused = await refusal("save", "fibrae");
    expect(refused).toContain("shared");
    const file = JSON.parse(readFileSync(path, "utf8"));
    expect(file.composites.shared).toEqual(first);
    expect(JSON.parse(readFileSync(drafts, "utf8")).drafts.fibrae).toBeDefined();
  });

  test("one change of a land to pull-request leaves a draft that saves", async () => {
    await run("set", "amux", fileWith(EXAMPLE_PIPELINES.worktree));
    await run(
      "edit",
      "amux",
      change({ _tag: "Configure", id: "land", setting: { kind: "land", how: "pull-request" } }),
    );
    await run("save", "amux");
    const read = await Effect.runPromise(
      readPipelines(path).pipe(Effect.provide(BunServices.layer)),
    );
    const saved = read.value.pipelines["amux"]?.nodes ?? [];
    expect(saved.find((node) => node.kind === "land")).toMatchObject({ how: "pull-request" });
    expect(saved.some((node) => node.kind === "gate" && node.step === "publish")).toBe(true);
  });

  test("save refuses a draft that cannot run, and keeps it", async () => {
    await run(
      "edit",
      "amux",
      change({
        _tag: "InsertOn",
        wire: { from: "queue", port: "next" },
        kind: "command",
        of: "check",
      }),
    );
    expect(await refusal("save", "amux")).toMatch(/cannot run/);
    expect(JSON.parse(readFileSync(path, "utf8")).pipelines.amux).toEqual(
      EXAMPLE_PIPELINES.checkout,
    );
    expect(draftOf()).toBeDefined();
  });

  test("removing the only source keeps the rest of the draft, which saves and takes no task", async () => {
    await run("edit", "amux", change({ _tag: "Remove", id: "queue" }));
    expect(draftOf().pipeline.nodes.map((node: { id: string }) => node.id)).toContain("author");
    await run("save", "amux");
    expect(existsSync(path)).toBe(true);
  });

  test("save refuses when the pipeline changed since the draft began", async () => {
    await run("edit", "amux", change({ _tag: "SwapEnd", id: "land" }));
    await run("set", "amux", fileWith(pinned));
    expect(await refusal("save", "amux")).toMatch(/changed since this draft began/);
  });

  test("a rejoin to an earlier block is written, and save names the loop nothing ends", async () => {
    await run(
      "edit",
      "amux",
      change({ _tag: "Rejoin", wire: { from: "review", port: "exit:approved" }, to: "start" }),
    );
    expect(
      draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "review").exits[0],
    ).toEqual({ id: "approved", name: "approved", to: "start" });
    expect(await refusal("save", "amux")).toMatch(/nothing ends the loop/);
  });

  test("an exit added, wired back to the author's gate and charged lets the draft save", async () => {
    await run("edit", "amux", change({ _tag: "AddExit", id: "author", name: "stuck" }));
    await run(
      "edit",
      "amux",
      change({ _tag: "Rejoin", wire: { from: "author", port: "exit:stuck" }, to: "start" }),
    );
    expect(await refusal("save", "amux")).toMatch(/loop through author, start, and nothing ends/);
    await run(
      "edit",
      "amux",
      change({ _tag: "ChargeExit", id: "author", name: "stuck", fails: "self" }),
    );
    await run(
      "edit",
      "amux",
      change({ _tag: "RenameExit", id: "author", name: "stuck", to: "blocked" }),
    );
    await run("save", "amux");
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
    await run("edit", "amux", change({ _tag: "RemoveExit", id: "author", name: "blocked" }));
    expect(
      draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").exits,
    ).toHaveLength(2);
  });

  test("an exit name the block has, or an exit on a command, is refused", async () => {
    expect(
      await refusal("edit", "amux", change({ _tag: "AddExit", id: "author", name: "done" })),
    ).toMatch(/author already has an exit named done/);
    expect(
      await refusal(
        "edit",
        "amux",
        change({ _tag: "RenameExit", id: "review", name: "returned", to: "approved" }),
      ),
    ).toMatch(/review already has an exit named approved/);
    expect(existsSync(drafts)).toBe(false);
    await run(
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
      await refusal("edit", "amux", change({ _tag: "RemoveExit", id: check, name: "failed" })),
    ).toMatch(/a command, and its exits are the command's/);
    expect(
      await refusal(
        "edit",
        "amux",
        change({ _tag: "SetEmpty", id: "review", name: "approved", empty: "claim" }),
      ),
    ).toMatch(/review is no author, and only an author claims/);
  });

  test("a rejoin to a block the pipeline lacks is refused, and the draft is not written", async () => {
    expect(
      await refusal(
        "edit",
        "amux",
        change({ _tag: "Rejoin", wire: { from: "land-gate", port: "next" }, to: "nowhere" }),
      ),
    ).toMatch(/one of them is not in the pipeline/);
    expect(existsSync(drafts)).toBe(false);
  });

  test("an agent setting takes the slots the block itself allows", async () => {
    const setting = (slots: number) =>
      change({
        _tag: "Configure",
        id: "author",
        setting: { kind: "agent", role: "author", model: "ladder", slots },
      });
    const refused = await refusal("edit", "amux", setting(0));
    expect(refused).toMatch(/greater than 0/);
    expect(refused).not.toMatch(/Missing key/);
    expect(existsSync(drafts)).toBe(false);
    await run("edit", "amux", setting(2));
    expect(
      draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").slots,
    ).toBe(2);
  });

  test("an agent setting sets vars, keeps them when absent, and an empty record clears them", async () => {
    const setting = (extra: object) =>
      change({
        _tag: "Configure",
        id: "author",
        setting: { kind: "agent", role: "author", model: "ladder", ...extra },
      });
    const authorVars = () =>
      draftOf().pipeline.nodes.find((node: { id: string }) => node.id === "author").vars;
    await run("edit", "amux", setting({ vars: { focus: "speed" } }));
    expect(authorVars()).toEqual({ focus: "speed" });
    await run("edit", "amux", setting({}));
    expect(authorVars()).toEqual({ focus: "speed" });
    await run("edit", "amux", setting({ vars: {} }));
    expect(authorVars()).toBeUndefined();
  });

  test("a setting for another kind of block is refused by name", async () => {
    const refused = await refusal(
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
  });

  test("discard drops the draft", async () => {
    await run("edit", "amux", change({ _tag: "SwapEnd", id: "land" }));
    await run("discard", "amux");
    expect(JSON.parse(readFileSync(drafts, "utf8")).drafts).toEqual({});
  });
});

/** What a run of the command prints. */
const printed = async (...args: ReadonlyArray<string>) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await run(...args);
    return log.mock.calls.map((call) => call.join(" ")).join("\n");
  } finally {
    log.mockRestore();
  }
};

describe("foreman pipeline prompt and instructions", () => {
  beforeEach(() => run("set", "amux", fileWith(EXAMPLE_PIPELINES.checkout)));
  const change = (value: unknown) => JSON.stringify(value);
  const own = join(folder, "foreman", "prompts", "author.md");
  beforeEach(() => rmSync(join(folder, "foreman"), { recursive: true, force: true }));

  test("prompt shows a draft's agent block for a pretend task, with the exits the draft gives it", async () => {
    await run("edit", "amux", change({ _tag: "AddExit", id: "author", name: "stuck" }));
    await run(
      "edit",
      "amux",
      change({ _tag: "Rejoin", wire: { from: "author", port: "exit:stuck" }, to: "start" }),
    );
    const text = await printed("prompt", "amux", "author");
    expect(text).toContain("## Task\n\ntrace — a pretend task\nProject: amux.");
    expect(text).toContain("- `foreman exit trace stuck`: the task goes to start.");
    expect(text).toContain("Your task's work: `git log <base>..HEAD`");
  });

  test("prompt names no block that is not an agent", async () => {
    expect(await refusal("prompt", "amux", "land")).toBe(
      "amux's pipeline has no agent block named land",
    );
  });

  test("instructions prints the text foreman ships until the operator writes their own, which the prompt then carries", async () => {
    expect(await printed("instructions", "author")).toBe(
      readFileSync(join(import.meta.dirname, "..", "prompts", "author.md"), "utf8"),
    );
    await run("instructions", "author", "Work on {{ task }} alone.");
    expect(readFileSync(own, "utf8")).toBe("Work on {{ task }} alone.");
    expect(await printed("instructions", "author")).toBe("Work on {{ task }} alone.");
    expect(await printed("prompt", "amux", "author")).toContain(
      "\n\nWork on trace alone.\n\n## Exits",
    );
  });

  test("instructions refuses a name that is no file name, and prints none for a name with no file", async () => {
    expect(await refusal("instructions", "../policy", "text")).toBe(
      "../policy is no file name: use a-z, 0-9 and -",
    );
    expect(existsSync(join(folder, "foreman"))).toBe(false);
    expect(await refusal("instructions", "nobody")).toBe("no instructions file is named nobody.md");
  });
});

describe("foreman pipeline check", () => {
  test("refuses an instance whose definition the file lacks, and names the definition", async () => {
    const drawn = {
      nodes: [
        ...EXAMPLE_PIPELINES.checkout.nodes,
        { kind: "composite", id: "unknown", of: "absent", prefix: "unknown.", set: {}, exits: [] },
      ],
    };
    expect(await refusal("check", fileWith(drawn))).toMatch(/absent is unknown/);
  });

  test("an instance that replaces the review loop checks as the pipeline it expands to", async () => {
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
    await expect(run("check", fileWith(drawn))).resolves.toBeUndefined();
  });
});

describe("foreman pipeline prompt with vars", () => {
  const reviewLoop = {
    entries: [{ id: "entry-review-gate", name: "review-gate", block: "review-gate" }],
    exits: [
      { id: "exit-landable", name: "landable" },
      { id: "exit-rework", name: "rework" },
    ],
    params: [{ name: "focus", default: "style", sets: [{ block: "review", field: "vars.focus" }] }],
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

  test("each instance's prompt carries its own value of the var", async () => {
    await run("instructions", "focused", "Review for {{ focus }}.");
    expect(await printed("prompt", "amux", "first.review")).toContain("Review for security.");
    expect(await printed("prompt", "amux", "second.review")).toContain("Review for style.");
  });

  test("instructions that use a var the block lacks stop the prompt", async () => {
    await run("instructions", "focused", "Review for {{ focus }}.");
    await run("instructions", "author", "Work on {{ focus }}.");
    expect(await refusal("prompt", "amux", "author")).toMatch(/\{\{ focus \}\} is no placeholder/);
  });
});
