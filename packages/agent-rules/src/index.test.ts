import { describe, expect, test } from "bun:test";
import { judge, type Where } from "./index.ts";

/** An agent in its own worktree; the operator's checkout is elsewhere. */
const worktree: Where = {
  directory: "/data/worktrees/proj/ts-1",
  checkout: "/build/proj",
  task: "ts-1",
};
/** An agent standing in the operator's checkout (a direct route, or onboarding). */
const inCheckout: Where = { ...worktree, directory: "/build/proj" };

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
