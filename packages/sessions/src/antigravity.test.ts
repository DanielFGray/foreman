import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { antigravity } from "./antigravity";

const ID = "dae7731a-fe00-4aaa-967b-a2b36a517cd3";

const withAgyHome = async (run: (root: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), "sessions-agy-"));
  const previous = process.env.ANTIGRAVITY_CLI_HOME;
  process.env.ANTIGRAVITY_CLI_HOME = root;
  try {
    const logsDir = join(root, "brain", ID, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-19T16:11:57Z",
          content:
            "<USER_REQUEST>\nFix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T16:11:58Z",
          model: "gemini-4-neon-high",
          thinking: "Check the file first.",
          tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          exit_code: 1,
          created_at: "2026-12-19T16:11:59Z",
          content: "1 test failed",
        }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T16:12:00Z",
          model: "gemini-4-neon-high",
          content: "Done.",
        }),
      ].join("\n"),
    );

    const db = new Database(join(root, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
    `);
    db.query(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)`).run(
      ID,
      "Fix bug session",
      "2026-12-19 16:12:00.500000+00:00",
      JSON.stringify(["file:///work/foreman"]),
      null,
    );
    db.close();

    await run(root);
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_CLI_HOME;
    else process.env.ANTIGRAVITY_CLI_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
};

describe("antigravity session source", () => {
  test("locates sessions by id and directory with summary metadata", async () => {
    await withAgyHome(async () => {
      const byId = antigravity.locate(ID.slice(0, 8));
      expect(byId).toHaveLength(1);
      expect(byId[0]).toMatchObject({
        source: "antigravity",
        id: ID,
        title: "Fix bug session",
        cwd: "/work/foreman",
        startedAt: Date.parse("2026-12-19T16:11:57Z"),
      });

      const inDir = antigravity.inDirectory("/work/foreman", Date.parse("2026-12-19T16:00:00Z"));
      expect(inDir.map((one) => one.id)).toEqual([ID]);
      expect(antigravity.inDirectory("/work/other", 0)).toEqual([]);
    });
  });

  test("unwraps USER_REQUEST, pairs tool calls with GENERIC outputs, and drops reasoning by default", async () => {
    await withAgyHome(async () => {
      const [found] = antigravity.locate(ID);
      const digest = await antigravity.load(found!, { reasoning: false });
      expect(digest.turns).toEqual([
        { kind: "human", text: "Fix the bug" },
        {
          kind: "tool",
          name: "run_command",
          input: JSON.stringify({ CommandLine: "bun test" }),
          output: "1 test failed",
          failed: true,
        },
        { kind: "assistant", text: "Done." },
      ]);
      expect(digest.dropped.reasoning?.count).toBe(1);

      const withReasoning = await antigravity.load(found!, { reasoning: true });
      expect(withReasoning.turns[1]).toEqual({ kind: "reasoning", text: "Check the file first." });
    });
  });
});
