import { describe, expect, test } from "bun:test";
import { judge, type Where } from "./index.ts";

/** An agent in its own worktree; the operator's checkout is elsewhere. */
const worktree: Where = {
  directory: "/data/worktrees/proj/ts-1",
  checkout: "/build/proj",
  task: "ts-1",
  bun: false,
};
/** An agent standing in the operator's checkout (a direct route, or onboarding). */
const inCheckout: Where = { ...worktree, directory: "/build/proj" };
/** A session the operator started in a bun project: no task, so no worker's rules. */
const operator: Where = {
  directory: "/build/proj",
  task: undefined,
  checkout: undefined,
  bun: true,
};

const denied = (command: string, where: Where, text: string) => {
  const verdict = judge(command, where);
  expect(verdict._tag).toBe("Deny");
  expect(verdict._tag === "Deny" && verdict.reason).toContain(text);
};

describe("heavy runs", () => {
  test.each([
    ["scripts/verify", "foreman heavy --label ts-1-verify -- scripts/verify"],
    ["./scripts/test-changed.sh", "foreman heavy --label ts-1-test -- ./scripts/test-changed.sh"],
    ["bun run test", "foreman heavy --label ts-1-test -- bun run test"],
    ["bun test", "foreman heavy --label ts-1-test -- bun test"],
    ["npm run build", "foreman heavy --label ts-1-build -- npm run build"],
    ["bunx tsc --noEmit", "foreman heavy --label ts-1-typecheck -- bunx tsc --noEmit"],
    ["cargo test", "foreman heavy --label ts-1-test -- cargo test"],
  ])("%s runs through foreman heavy", (command, rewritten) => {
    expect(judge(command, worktree)).toEqual({ _tag: "Rewrite", command: rewritten });
  });

  test("a compound command is queued whole, in a shell of its own", () => {
    expect(judge("cd packages/foreman && bun run test | tee test.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: `foreman heavy --label ts-1-test -- sh -c 'cd packages/foreman && bun run test | tee test.log'`,
    });
  });

  test("a redirection is no argument, so it does not make the run look targeted", () => {
    expect(judge("bun run test 2>&1 | tee test.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: `foreman heavy --label ts-1-test -- sh -c 'bun run test 2>&1 | tee test.log'`,
    });
    expect(judge("bun test > out.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: "foreman heavy --label ts-1-test -- bun test > out.log",
    });
  });

  test("quotes in a queued compound command survive the shell it runs in", () => {
    expect(judge(`scripts/verify && echo 'it passed'`, worktree)).toEqual({
      _tag: "Rewrite",
      command: `foreman heavy --label ts-1-verify -- sh -c 'scripts/verify && echo '\\''it passed'\\'''`,
    });
  });

  test.each([
    "bun test src/hc.test.ts",
    "bun run test src/hc.test.ts",
    "cargo test parse_",
    "foreman heavy --label x -- scripts/verify",
    "git status",
    "echo bun test",
  ])("%s runs as it is", (command) => {
    expect(judge(command, worktree)).toEqual({ _tag: "Run" });
  });
});

describe("git verbs", () => {
  test.each([
    "git push",
    "git push origin main",
    "git -C /elsewhere push",
    "cd x && git push --force",
  ])("%s is denied anywhere, with the reason", (command) => {
    const verdict = judge(command, worktree);
    expect(verdict._tag).toBe("Deny");
    expect(verdict._tag === "Deny" && verdict.reason).toContain("never pushes");
  });

  test.each(["git stash", "git reset --hard HEAD~1", "git checkout -- src/a.ts", "git clean -fd"])(
    "%s is denied in the operator's checkout, with the reason",
    (command) => {
      const verdict = judge(command, inCheckout);
      expect(verdict._tag).toBe("Deny");
      expect(verdict._tag === "Deny" && verdict.reason).toContain("operator's checkout");
    },
  );

  test.each([
    "foreman heavy --label x -- scripts/verify && git push",
    "foreman heavy -- git push origin main",
  ])("a queued run does not lift the push rule: %s", (command) => {
    expect(judge(command, worktree)._tag).toBe("Deny");
  });

  test("a verb queued through foreman heavy is judged as the command it runs", () => {
    expect(judge("foreman heavy --label x -- git stash", inCheckout)._tag).toBe("Deny");
  });

  test("a worktree agent reaching into the checkout is denied too", () => {
    expect(judge("git -C /build/proj stash", worktree)._tag).toBe("Deny");
    expect(judge("cd /build/proj && git reset --hard", worktree)._tag).toBe("Deny");
  });

  test.each(["git stash", "git reset --hard HEAD~1", "git checkout -- src/a.ts", "git clean -fd"])(
    "%s runs in the agent's own worktree",
    (command) => {
      expect(judge(command, worktree)).toEqual({ _tag: "Run" });
    },
  );

  test("checking out a branch in the checkout is no restore, and runs", () => {
    expect(judge("git checkout main", inCheckout)).toEqual({ _tag: "Run" });
  });

  test("with no checkout known, only the push rule applies", () => {
    expect(judge("git stash", { ...inCheckout, checkout: undefined })).toEqual({ _tag: "Run" });
  });
});

describe("a session the operator started", () => {
  test("heavy runs are queued, named for the directory", () => {
    expect(judge("bun run test", operator)).toEqual({
      _tag: "Rewrite",
      command: "foreman heavy --label proj-test -- bun run test",
    });
  });

  test("git push and the reverting verbs are the operator's to ask for, and run", () => {
    expect(judge("git push", operator)).toEqual({ _tag: "Run" });
    expect(judge("git stash", { ...operator, checkout: "/build/proj" })).toEqual({ _tag: "Run" });
  });
});

describe("test output filters", () => {
  test.each([
    "bun test | tail -6",
    "bun test src/a.test.ts | grep fail",
    "bun run test 2>&1 | grep -c pass",
    "bun run test |& head -20",
    "cargo test | rg FAILED",
    "cd packages/foreman && bun run test:unit | tail",
    "FORCE_COLOR=0 pytest -x | tail -3",
    "bunx vitest run | head",
    "scripts/verify 2>&1 | tail -20",
    "foreman heavy --label x -- bun test | tail",
    "bun test | cat | tail",
  ])("%s is denied: the run is lost behind the filter", (command) => {
    denied(command, worktree, "tee ./test-result.log");
  });

  test.each([
    "bun run test 2>&1 | tee ./test-result.log | tail -6",
    "bun test | tee t.log",
    "bun test > t.log 2>&1; tail -6 t.log",
    "bun test && tail -6 app.log",
    "bun test || grep x t.log",
    "tail -f app.log | grep error",
    "git log | head",
    "cat t.log | grep fail",
    "echo bun test | grep bun",
    "bun --version | head -1",
  ])("%s runs: no test output is filtered unkept", (command) => {
    expect(judge(command, { ...worktree, bun: false })._tag).not.toBe("Deny");
  });

  test("it holds in a session the operator started too", () => {
    denied("bun test | tail", operator, "tee");
  });
});

describe("bun projects", () => {
  test.each([
    "npm install",
    "npm i left-pad",
    "npm run build",
    "npm test",
    "pnpm add zod",
    "yarn install",
    "yarn run lint",
    "npx tsc --noEmit",
    "pnpx oxlint",
    "node scripts/gen.mjs",
    "node -e 'console.log(1)'",
    "cd packages/a && npm ci",
    "CI=1 npm ci",
    "foreman heavy --label x -- npm run build",
  ])("%s is denied, and names bun", (command) => {
    denied(command, operator, "bun and bunx");
  });

  test.each([
    "bun install",
    "bunx tsc --noEmit",
    "npm publish",
    "npm view effect version",
    "npm whoami",
    "npm --version",
    "node --version",
    "node --test",
    "echo npm install",
    "git log --grep npm",
  ])("%s runs", (command) => {
    expect(judge(command, operator)._tag).not.toBe("Deny");
  });

  test("outside a bun project, npm runs and heavy runs queue as before", () => {
    expect(judge("npm install", { ...operator, bun: false })).toEqual({ _tag: "Run" });
    expect(judge("npm run build", { ...operator, bun: false })._tag).toBe("Rewrite");
  });
});

describe("headless agents", () => {
  test.each([
    'claude -p "fix it"',
    "claude --print --model opus",
    "pi -p 'review x'",
    'codex exec "do x"',
    'opencode run "do x"',
    "cd x && claude -p y | tee out",
    "CLAUDE_X=1 codex exec y",
  ])("%s is denied: start the agent in an hc terminal", (command) => {
    denied(command, operator, "hc terminal");
  });

  test.each([
    "claude",
    "claude --version",
    "claude mcp list",
    "codex",
    "codex resume",
    "opencode",
    "opencode /build/proj",
    "opencode debug config",
    'hc run --bg --name x claude "task"',
    "pi --model a/b",
    "echo claude -p",
  ])("%s runs", (command) => {
    expect(judge(command, operator)._tag).not.toBe("Deny");
  });
});
