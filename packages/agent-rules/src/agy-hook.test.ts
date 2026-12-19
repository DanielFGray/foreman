import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyPreToolAnswer, agyStopWallReason, agyTranscriptTokens } from "./agy-hook.ts";

const runCommand = (command: string, cwd: string) => ({
  hookEventName: "PreToolUse",
  toolCall: { name: "run_command", args: { CommandLine: command } },
  cwd,
});
const sh = (cwd: string, command: string) =>
  execFileSync("sh", ["-c", command], { cwd, stdio: "ignore" });

const withRepo = (run: (repo: string) => void) => {
  const repo = mkdtempSync(join(tmpdir(), "agent-rules-agy-"));
  try {
    sh(repo, "git init -q -b main && git remote add origin git@github.com:example/p.git");
    sh(repo, "git remote add ops file:///srv/p.git && git checkout -q -b feat/x");
    run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
};

describe("the Antigravity PreToolUse hook", () => {
  test("force-asks the operator about a push of main, with the reason", () => {
    withRepo((repo) => {
      expect(agyPreToolAnswer(runCommand("git push ops main", repo), {})).toEqual({
        decision: "force_ask",
        reason: "git push of main releases it",
      });
    });
  });

  test("denies a worker's push, which wins over the ask", () => {
    withRepo((repo) => {
      const answer = agyPreToolAnswer(runCommand("git push ops main", repo), {
        FOREMAN_TASK: "ts-1",
      });
      expect(answer).toMatchObject({ decision: "deny" });
      expect(answer.reason).toContain("never pushes");
    });
  });

  test("rewrites a verify run through overwrite.CommandLine", () => {
    withRepo((repo) => {
      expect(agyPreToolAnswer(runCommand("scripts/verify", repo), {})).toEqual({
        decision: "allow",
        overwrite: {
          CommandLine: `foreman heavy --label ${repo.split("/").pop()}-verify -- scripts/verify`,
        },
      });
    });
  });

  test("returns an empty object for allowed commands and other tools", () => {
    expect(
      agyPreToolAnswer(
        { hookEventName: "PreToolUse", toolCall: { name: "read_file", args: {} }, cwd: "/tmp" },
        {},
      ),
    ).toEqual({});
    expect(agyPreToolAnswer(runCommand("ls", "/tmp"), {})).toEqual({});
  });
});

describe("the Antigravity Stop hook", () => {
  test("recognises token budget and quota errors as usage walls", () => {
    expect(
      agyStopWallReason({
        hookEventName: "Stop",
        terminationReason: "MAX_TOKEN_BUDGET_EXCEEDED",
        error: "",
      }),
    ).toBe("MAX_TOKEN_BUDGET_EXCEEDED");
    expect(
      agyStopWallReason({
        hookEventName: "Stop",
        terminationReason: "ERROR",
        error: "You have exhausted your quota on this model.",
      }),
    ).toBe("You have exhausted your quota on this model.");
  });

  test("ignores normal completions and non-quota errors", () => {
    expect(
      agyStopWallReason({
        hookEventName: "Stop",
        terminationReason: "NO_TOOL_CALL",
        error: "",
      }),
    ).toBeUndefined();
    expect(
      agyStopWallReason({
        hookEventName: "Stop",
        terminationReason: "ERROR",
        error: "network connection reset",
      }),
    ).toBeUndefined();
  });

  test("sums token totals across PLANNER_RESPONSE records in a transcript", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rules-tokens-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(
        path,
        [
          JSON.stringify({ type: "USER_INPUT", content: "hi" }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            input_tokens: 1000,
            cache_read_tokens: 200,
            output_tokens: 50,
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            input_tokens: 500,
            cache_read_tokens: 800,
            output_tokens: 25,
          }),
        ].join("\n"),
      );
      expect(agyTranscriptTokens(path)).toEqual({
        input: 1500,
        output: 75,
        cacheRead: 1000,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
