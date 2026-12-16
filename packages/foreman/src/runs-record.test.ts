import { describe, expect, test } from "@effect/vitest";
import { Effect, Option } from "effect";
import {
  checkFlags,
  handRunFor,
  modelOf,
  rangeToStore,
  registeredOf,
  type HandTerminal,
  type RawFlags,
} from "./runs-record.ts";

const flags = (over: Partial<RawFlags> = {}): RawFlags => ({
  work: "build",
  outcome: "committed",
  size: 2,
  rounds: 1,
  accurate: true,
  inaccurate: false,
  model: Option.none(),
  notes: Option.none(),
  defects: [],
  ...over,
});

const refusalOf = (raw: RawFlags) => Effect.runPromise(checkFlags(raw).pipe(Effect.flip));

const terminal = (over: Partial<HandTerminal> = {}): HandTerminal => ({
  address: "t7",
  created_ms: Date.UTC(2026, 10, 16, 10, 0, 0),
  labels: { "fm.task": "ts-1" },
  foreground: {
    argv: ["/usr/bin/pi", "--model", "openai-codex/gpt-5.6-luna", "--thinking", "medium"],
  },
  ...over,
});

const task = { id: "ts-1", project: "quill", title: "lazy service defaults" };

describe("checkFlags", () => {
  test("refuses a work value outside the list, and names the list", async () => {
    const refusal = await refusalOf(flags({ work: "diagnose" }));
    expect(refusal.detail).toBe(
      '--work must be one of: build, correction, research, review (got "diagnose")',
    );
  });

  test("refuses an outcome outside the list, and names the list", async () => {
    const refusal = await refusalOf(flags({ outcome: "escalated" }));
    expect(refusal.detail).toBe(
      '--outcome must be one of: committed, dropped, handed-off, answered (got "escalated")',
    );
  });

  test("refuses a defect kind outside the list, and names the list", async () => {
    const refusal = await refusalOf(flags({ defects: ["logic:wrong branch"] }));
    expect(refusal.detail).toContain("--defect must be one of: patch-around-wall, missed-caller");
    expect(refusal.detail).toContain('(got "logic")');
  });

  test("refuses a defect with no detail", async () => {
    const refusal = await refusalOf(flags({ defects: ["duplication:"] }));
    expect(refusal.detail).toBe("--defect duplication: needs a detail after the kind: kind:detail");
  });

  test("refuses both accuracy flags, and neither", async () => {
    expect((await refusalOf(flags({ inaccurate: true }))).detail).toBe(
      "give exactly one of --accurate or --inaccurate",
    );
    expect((await refusalOf(flags({ accurate: false }))).detail).toBe(
      "give exactly one of --accurate or --inaccurate",
    );
  });

  test("accepts a well-formed set and splits each defect at its first colon", async () => {
    const checked = await Effect.runPromise(
      checkFlags(flags({ defects: ["duplication:parser: re-implemented it"] })),
    );
    expect(checked.work).toBe("build");
    expect(checked.defects).toEqual([{ kind: "duplication", detail: "parser: re-implemented it" }]);
  });
});

describe("modelOf", () => {
  test("reads the model after --model in the launch argv, before the flag", async () => {
    const model = await Effect.runPromise(modelOf(terminal(), Option.some("opencode-go/kimi")));
    expect(model).toBe("openai-codex/gpt-5.6-luna");
  });

  test("reads codex's short -m form", async () => {
    const model = await Effect.runPromise(
      modelOf(
        terminal({ foreground: { argv: ["codex", "-m", "gpt-6-luna", "brief"] } }),
        Option.none(),
      ),
    );
    expect(model).toBe("gpt-6-luna");
  });

  test("falls back to the --model flag when the argv names none", async () => {
    const model = await Effect.runPromise(
      modelOf(
        terminal({ foreground: { argv: ["/usr/bin/claude"] } }),
        Option.some("opencode-go/kimi"),
      ),
    );
    expect(model).toBe("opencode-go/kimi");
  });

  test("refuses when neither the argv nor the flag names a model", async () => {
    const refusal = await Effect.runPromise(
      modelOf(terminal({ foreground: { argv: ["/usr/bin/claude"] } }), Option.none()).pipe(
        Effect.flip,
      ),
    );
    expect(refusal.detail).toBe(
      "no --model in the launch argv of t7; pass --model <provider/model>",
    );
  });
});

describe("registeredOf", () => {
  test("takes the pool and harness of the model's registry row", async () => {
    const row = await Effect.runPromise(
      registeredOf("claude-opus-5-5", Option.some({ pool: "Anthropic", harness: "claude" })),
    );
    expect(row).toEqual({ pool: "Anthropic", harness: "claude" });
  });

  test("refuses a model with no registry row, naming the command that adds it", async () => {
    const refusal = await Effect.runPromise(
      registeredOf("openai-codex/gpt-5.6-luna", Option.none()).pipe(Effect.flip),
    );
    expect(refusal.detail).toBe(
      "model openai-codex/gpt-5.6-luna has no row in the models table; add it before recording its run: foreman models add openai-codex/gpt-5.6-luna --harness <kind> --provider <id> --pool <name>",
    );
  });
});

describe("handRunFor", () => {
  test("takes the task, harness, pool, model and start from the terminal and the registry", async () => {
    const checked = await Effect.runPromise(checkFlags(flags()));
    const run = handRunFor({
      terminal: terminal(),
      task,
      flags: checked,
      model: "openai-codex/gpt-5.6-luna",
      registered: { pool: "OpenAI Codex", harness: "pi" },
      closedAt: new Date("2026-11-16T10:30:00.000Z"),
    });
    expect(run).toEqual({
      project: "quill",
      task: "ts-1",
      slice: "lazy service defaults",
      kind: "pi",
      pool: "OpenAI Codex",
      model: "openai-codex/gpt-5.6-luna",
      work: "build",
      outcome: "committed",
      startedAt: new Date(Date.UTC(2026, 10, 16, 10, 0, 0)),
      closedAt: new Date("2026-11-16T10:30:00.000Z"),
      rounds: 1,
      size: 2,
      reportAccurate: true,
      notes: undefined,
      defects: [],
    });
  });
});

describe("modelOf", () => {
  test("reads the launch argv hc keeps when the agent has exited", async () => {
    const model = await Effect.runPromise(
      modelOf(
        terminal({
          foreground: null,
          argv: ["codex", "--sandbox", "workspace-write", "--model", "gpt-6.2-sol"],
        }),
        Option.none(),
      ),
    );
    expect(model).toBe("gpt-6.2-sol");
  });

  test("prefers the program running now over the launch argv", async () => {
    const model = await Effect.runPromise(
      modelOf(terminal({ argv: ["sh", "-c", "pi", "--model", "other"] }), Option.none()),
    );
    expect(model).toBe("openai-codex/gpt-5.6-luna");
  });

  test("falls back to the flag, and refuses when nothing names a model", async () => {
    const bare = terminal({ foreground: null, argv: ["opencode"] });
    expect(await Effect.runPromise(modelOf(bare, Option.some("opencode-go/kimi")))).toBe(
      "opencode-go/kimi",
    );
    const refusal = await Effect.runPromise(modelOf(bare, Option.none()).pipe(Effect.flip));
    expect(refusal.detail).toBe(
      "no --model in the launch argv of t7; pass --model <provider/model>",
    );
  });
});

describe("rangeToStore", () => {
  const built = { work: "build", outcome: "committed" } as const;
  const range = { forkPoint: "afd12b7000", commits: [{ commit: "b021d7e000" }] };

  test("stores the worktree's commits and says how many", async () => {
    const stored = await Effect.runPromise(rangeToStore(built, { _tag: "Range", range }));
    expect(stored.range).toEqual(range);
    expect(stored.note).toBe("recorded 1 commits since afd12b70");
  });

  test("refuses a committed author run whose worktree is gone, and names --range", async () => {
    const error = await Effect.runPromise(
      rangeToStore(built, { _tag: "None", reason: "hc reports no directory" }).pipe(Effect.flip),
    );
    expect(error.detail).toContain("no run written: hc reports no directory");
    expect(error.detail).toContain("--range <base>..<tip>");
  });

  test("refuses a committed author run whose branch already landed, so its fork point is its tip", async () => {
    const landed = { _tag: "Range", range: { forkPoint: "b021d7e000", commits: [] } } as const;
    const error = await Effect.runPromise(rangeToStore(built, landed).pipe(Effect.flip));
    expect(error.detail).toContain("fork point is its tip");
    expect(error.detail).toContain("--range");
  });

  test.each([
    { work: "review", outcome: "answered" },
    { work: "build", outcome: "dropped" },
    { work: "research", outcome: "handed-off" },
  ] as const)("records $work/$outcome without commits and says why", async (flags) => {
    const stored = await Effect.runPromise(
      rangeToStore(flags, { _tag: "None", reason: "hc reports no directory" }),
    );
    expect(stored.range).toBeUndefined();
    expect(stored.note).toBe("recorded no commits: hc reports no directory");
  });
});
