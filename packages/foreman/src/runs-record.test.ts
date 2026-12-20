import { describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import {
  checkFlags,
  handRunFor,
  modelOf,
  rangeToStore,
  seatOfHand,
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

const refusalOf = (raw: RawFlags) => checkFlags(raw).pipe(Effect.flip);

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
  it.live("refuses a work value outside the list, and names the list", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalOf(flags({ work: "diagnose" }));
      expect(refusal.detail).toBe(
        '--work must be one of: build, correction, research, review (got "diagnose")',
      );
    }),
  );

  it.live("refuses an outcome outside the list, and names the list", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalOf(flags({ outcome: "escalated" }));
      expect(refusal.detail).toBe(
        '--outcome must be one of: committed, dropped, handed-off, answered (got "escalated")',
      );
    }),
  );

  it.live("refuses a defect kind outside the list, and names the list", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalOf(flags({ defects: ["logic:wrong branch"] }));
      expect(refusal.detail).toContain("--defect must be one of: patch-around-wall, missed-caller");
      expect(refusal.detail).toContain('(got "logic")');
    }),
  );

  it.live("refuses a defect with no detail", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalOf(flags({ defects: ["duplication:"] }));
      expect(refusal.detail).toBe(
        "--defect duplication: needs a detail after the kind: kind:detail",
      );
    }),
  );

  it.live("refuses both accuracy flags, and neither", () =>
    Effect.gen(function* () {
      expect((yield* refusalOf(flags({ inaccurate: true }))).detail).toBe(
        "give exactly one of --accurate or --inaccurate",
      );
      expect((yield* refusalOf(flags({ accurate: false }))).detail).toBe(
        "give exactly one of --accurate or --inaccurate",
      );
    }),
  );

  it.live("accepts a well-formed set and splits each defect at its first colon", () =>
    Effect.gen(function* () {
      const checked = yield* checkFlags(
        flags({ defects: ["duplication:parser: re-implemented it"] }),
      );
      expect(checked.work).toBe("build");
      expect(checked.defects).toEqual([
        { kind: "duplication", detail: "parser: re-implemented it" },
      ]);
    }),
  );
});

describe("modelOf", () => {
  it.live("reads the model after --model in the launch argv, before the flag", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(terminal(), Option.some("opencode-go/kimi"));
      expect(model).toBe("openai-codex/gpt-5.6-luna");
    }),
  );

  it.live("reads codex's short -m form", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(
        terminal({ foreground: { argv: ["codex", "-m", "gpt-6-luna", "brief"] } }),
        Option.none(),
      );
      expect(model).toBe("gpt-6-luna");
    }),
  );

  it.live("falls back to the --model flag when the argv names none", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(
        terminal({ foreground: { argv: ["/usr/bin/claude"] } }),
        Option.some("opencode-go/kimi"),
      );
      expect(model).toBe("opencode-go/kimi");
    }),
  );

  it.live("refuses when neither the argv nor the flag names a model", () =>
    Effect.gen(function* () {
      const refusal = yield* modelOf(
        terminal({ foreground: { argv: ["/usr/bin/claude"] } }),
        Option.none(),
      ).pipe(Effect.flip);
      expect(refusal.detail).toBe(
        "no --model in the launch argv of t7; pass --model <provider/model>",
      );
    }),
  );
});

describe("seatOfHand", () => {
  const seat = (harness: string, pool: string) => ({ harness, pool });
  const onProgram = (program: string): HandTerminal =>
    terminal({ foreground: { argv: [`/usr/bin/${program}`, "--model", "claude-opus-5-5"] } });

  it.live("takes the one seat that lists the model name", () =>
    Effect.gen(function* () {
      const found = yield* seatOfHand(onProgram("claude"), "claude-opus-5-5", [
        seat("claude", "Anthropic"),
      ]);
      expect(found).toEqual({ harness: "claude", pool: "Anthropic" });
    }),
  );

  it.live("tells the same name in two harnesses apart by the terminal's program", () =>
    Effect.gen(function* () {
      const seats = [seat("claude", "Anthropic"), seat("antigravity", "Google AI Pro Claude")];
      const found = yield* seatOfHand(onProgram("agy"), "claude-opus-5-5", seats);
      expect(found).toEqual({ harness: "antigravity", pool: "Google AI Pro Claude" });
      const refusal = yield* seatOfHand(onProgram("codex"), "claude-opus-5-5", seats).pipe(
        Effect.flip,
      );
      expect(refusal.detail).toMatch(/listed in claude, antigravity/);
    }),
  );

  it.live("refuses a model with no registry row, naming the command that adds it", () =>
    Effect.gen(function* () {
      const refusal = yield* seatOfHand(terminal(), "openai-codex/gpt-5.6-luna", []).pipe(
        Effect.flip,
      );
      expect(refusal.detail).toBe(
        "model openai-codex/gpt-5.6-luna has no row in the models table; add it before recording its run: foreman models add openai-codex/gpt-5.6-luna --harness <kind> --provider <id> --pool <name>",
      );
    }),
  );
});

describe("handRunFor", () => {
  it.live("takes the task, harness, pool, model and start from the terminal and the registry", () =>
    Effect.gen(function* () {
      const checked = yield* checkFlags(flags());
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
    }),
  );
});

describe("modelOf", () => {
  it.live("reads the launch argv hc keeps when the agent has exited", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(
        terminal({
          foreground: null,
          argv: ["codex", "--sandbox", "workspace-write", "--model", "gpt-6.2-sol"],
        }),
        Option.none(),
      );
      expect(model).toBe("gpt-6.2-sol");
    }),
  );

  it.live("prefers the program running now over the launch argv", () =>
    Effect.gen(function* () {
      const model = yield* modelOf(
        terminal({ argv: ["sh", "-c", "pi", "--model", "other"] }),
        Option.none(),
      );
      expect(model).toBe("openai-codex/gpt-5.6-luna");
    }),
  );

  it.live("falls back to the flag, and refuses when nothing names a model", () =>
    Effect.gen(function* () {
      const bare = terminal({ foreground: null, argv: ["opencode"] });
      expect(yield* modelOf(bare, Option.some("opencode-go/kimi"))).toBe("opencode-go/kimi");
      const refusal = yield* modelOf(bare, Option.none()).pipe(Effect.flip);
      expect(refusal.detail).toBe(
        "no --model in the launch argv of t7; pass --model <provider/model>",
      );
    }),
  );
});

describe("rangeToStore", () => {
  const built = { work: "build", outcome: "committed" } as const;
  const range = { forkPoint: "afd12b7000", commits: [{ commit: "b021d7e000" }] };

  it.live("stores the worktree's commits and says how many", () =>
    Effect.gen(function* () {
      const stored = yield* rangeToStore(built, { _tag: "Range", range });
      expect(stored.range).toEqual(range);
      expect(stored.note).toBe("recorded 1 commits since afd12b70");
    }),
  );

  it.live("refuses a committed author run whose worktree is gone, and names --range", () =>
    Effect.gen(function* () {
      const error = yield* rangeToStore(built, {
        _tag: "None",
        reason: "hc reports no directory",
      }).pipe(Effect.flip);
      expect(error.detail).toContain("no run written: hc reports no directory");
      expect(error.detail).toContain("--range <base>..<tip>");
    }),
  );

  it.live(
    "refuses a committed author run whose branch already landed, so its fork point is its tip",
    () =>
      Effect.gen(function* () {
        const landed = { _tag: "Range", range: { forkPoint: "b021d7e000", commits: [] } } as const;
        const error = yield* rangeToStore(built, landed).pipe(Effect.flip);
        expect(error.detail).toContain("fork point is its tip");
        expect(error.detail).toContain("--range");
      }),
  );

  it.live.each([
    { work: "review", outcome: "answered" },
    { work: "build", outcome: "dropped" },
    { work: "research", outcome: "handed-off" },
  ] as const)("records $work/$outcome without commits and says why", (flags) =>
    Effect.gen(function* () {
      const stored = yield* rangeToStore(flags, {
        _tag: "None",
        reason: "hc reports no directory",
      });
      expect(stored.range).toBeUndefined();
      expect(stored.note).toBe("recorded no commits: hc reports no directory");
    }),
  );
});
