import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookAnswer } from "./claude-hook.ts";

const bash = (command: string, cwd: string) => ({
  tool_name: "Bash",
  tool_input: { command, description: "d" },
  cwd,
});
const sh = (cwd: string, command: string) =>
  execFileSync("sh", ["-c", command], { cwd, stdio: "ignore" });

/** A repository on `main`, with a public `origin` and a private `ops` remote. */
const withRepo = (run: (repo: string) => void) => {
  const repo = mkdtempSync(join(tmpdir(), "agent-rules-"));
  try {
    sh(repo, "git init -q -b main && git remote add origin git@github.com:example/p.git");
    sh(repo, "git remote add ops file:///srv/p.git && git checkout -q -b feat/x");
    run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
};

describe("the Claude Code hook", () => {
  test("asks the operator about a push of main, with the reason", () => {
    withRepo((repo) => {
      expect(hookAnswer(bash("git push ops main", repo), {})).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: "git push of main releases it",
        },
      });
    });
  });

  test("asks about a push to a public remote and answers a bare push from the repository", () => {
    withRepo((repo) => {
      sh(repo, "git config branch.feat/x.remote origin");
      const answer = hookAnswer(bash("git push", repo), {}) as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      };
      expect(answer.hookSpecificOutput.permissionDecision).toBe("ask");
      expect(answer.hookSpecificOutput.permissionDecisionReason).toContain("github.com");
    });
  });

  test("lets a feature branch go to a private remote", () => {
    withRepo((repo) => {
      expect(hookAnswer(bash("git push ops feat/x", repo), {})).toBeUndefined();
      expect(hookAnswer(bash("git push ops", repo), {})).toBeUndefined();
    });
  });

  test("denies a worker's push, which wins over the ask", () => {
    withRepo((repo) => {
      const answer = hookAnswer(bash("git push ops main", repo), { FOREMAN_TASK: "ts-1" });
      expect(answer).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    });
  });

  test("rewrites a verify run without deciding the permission", () => {
    withRepo((repo) => {
      expect(hookAnswer(bash("scripts/verify", repo), {})).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: {
            command: "foreman heavy --label " + repo.split("/").pop() + "-verify -- scripts/verify",
            description: "d",
          },
        },
      });
    });
  });

  test("says nothing about other tools, other commands, and a directory outside a repository", () => {
    expect(hookAnswer({ tool_name: "Read", tool_input: {}, cwd: "/tmp" }, {})).toBeUndefined();
    expect(hookAnswer(bash("ls", "/tmp"), {})).toBeUndefined();
    expect(hookAnswer(bash("git push", "/nonexistent/dir"), {})).toBeUndefined();
  });
});
