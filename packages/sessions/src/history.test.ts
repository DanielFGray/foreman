import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastTurns, shapeTurns } from "./history";
import { claude } from "./claude";
import { locateSession } from "./registry";
import type { Found, Turn } from "./types";

describe("shapeTurns", () => {
  const turns: Turn[] = [
    { kind: "human", text: "fix the bug" },
    { kind: "assistant", text: "looking" },
    { kind: "tool", name: "Read", input: "{}", output: "…" },
    { kind: "reasoning", text: "hmm" },
    { kind: "assistant", text: "Fixed.\nTests pass." },
    { kind: "brief", text: "tasks show ts-1" },
    { kind: "summary", text: "compacted" },
  ];

  test("drops tool calls, reasoning and summaries; labels the rest", () => {
    expect(shapeTurns(turns, 10)).toEqual([
      { kind: "ask", text: "fix the bug" },
      { kind: "note", text: "looking" },
      { kind: "report", text: "Fixed.\nTests pass." },
      { kind: "ask", text: "tasks show ts-1" },
    ]);
  });

  test("keeps only the last turns, oldest first", () => {
    expect(shapeTurns(turns, 2).map((turn) => turn.kind)).toEqual(["report", "ask"]);
  });

  test("cuts a very long turn", () => {
    const [long] = shapeTurns([{ kind: "assistant", text: "x".repeat(5000) }], 1);
    expect(long?.text.length).toBe(1200);
  });
});

describe("a transcript on disk", () => {
  const record = (type: string, text: string) =>
    JSON.stringify({
      type,
      message: { content: text },
      cwd: "/w/app",
      timestamp: "2026-01-01T00:00:00Z",
    });
  const withRoot = async (body: (root: string) => Promise<void>) => {
    const root = mkdtempSync(join(tmpdir(), "sessions-"));
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = root;
    try {
      mkdirSync(join(root, "projects", "-w-app"), { recursive: true });
      await body(root);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      rmSync(root, { recursive: true });
    }
  };

  test("a tail read returns the last turns of a large file and skips the cut first line", () =>
    withRoot(async (root) => {
      const lines = [];
      for (let i = 0; i < 3000; i += 1) lines.push(record("user", `ask ${i} ${"p".repeat(200)}`));
      lines.push(record("assistant", "done"));
      writeFileSync(join(root, "projects", "-w-app", "s1.jsonl"), `${lines.join("\n")}\n`);
      const found = claude.locate("s1")[0];
      expect(found).toBeDefined();
      const turns = await lastTurns(found as Found, 2);
      expect(turns).toEqual([
        { kind: "ask", text: expect.stringContaining("ask 2999") },
        { kind: "note", text: "done" },
      ]);
    }));

  test("locateSession finds a session by id, and by folder and start time", () =>
    withRoot(async (root) => {
      const id = "11111111-2222-3333-4444-555555555555";
      writeFileSync(join(root, "projects", "-w-app", `${id}.jsonl`), `${record("user", "hi")}\n`);
      const base = { app: "claude-code", cwd: "/w/app" };
      const byId = locateSession({ ...base, argv: ["claude", "--resume", id], createdMs: 0 });
      expect(byId?.id).toBe(id);
      const born = Date.parse("2026-01-01T00:00:00Z");
      expect(locateSession({ ...base, argv: ["claude"], createdMs: born - 1000 })?.id).toBe(id);
      expect(locateSession({ ...base, argv: ["claude"], createdMs: born + 1000 })).toBeNull();
      expect(
        locateSession({ ...base, cwd: "/w/other", argv: ["claude"], createdMs: 0 }),
      ).toBeNull();
    }));
});
