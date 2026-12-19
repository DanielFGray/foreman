import { describe, expect, test } from "bun:test";
import { judge, type Repo, type Where } from "./index.ts";

/** A checkout on a feature branch whose `origin` is public and whose `ops` remote is private. */
const feature: Repo = {
  branch: "feat/x",
  remotes: {
    origin: "git@github.com:example/proj.git",
    ops: "ssh://git@ops.example.ts.net/srv/proj.git",
    local: "file:///srv/proj.git",
    mirror: "https://gitlab.com/example/proj.git",
  },
  pushRemote: "ops",
};
const git = (repo: Repo) => () => repo;

/** An agent in its own worktree; the operator's checkout is elsewhere. */
const worktree: Where = {
  directory: "/data/worktrees/proj/ts-1",
  checkout: "/build/proj",
  task: "ts-1",
  bun: false,
  git: git(feature),
};
/** An agent standing in the operator's checkout (a direct route, or onboarding). */
const inCheckout: Where = { ...worktree, directory: "/build/proj" };
/** A session the operator started in a bun project: no task, so no worker's rules. */
const operator: Where = {
  directory: "/build/proj",
  task: undefined,
  checkout: undefined,
  bun: true,
  git: git(feature),
};

const denied = (command: string, where: Where, text: string) => {
  const verdict = judge(command, where);
  expect(verdict._tag).toBe("Deny");
  expect(verdict._tag === "Deny" && verdict.reason).toContain(text);
};

describe("heavy runs", () => {
  test.each([
    ["scripts/verify", "foreman heavy --label ts-1-verify -- scripts/verify"],
    ["./scripts/verify", "foreman heavy --label ts-1-verify -- ./scripts/verify"],
  ])("%s runs through foreman heavy", (command, rewritten) => {
    expect(judge(command, worktree)).toEqual({ _tag: "Rewrite", command: rewritten });
  });

  test.each([
    "./scripts/test-changed.sh",
    "bun run test",
    "bun test",
    "npm run build",
    "bunx tsc --noEmit",
    "tsc",
    "cargo test",
  ])("%s is a project's own tool, so foreman does not queue it", (command) => {
    expect(judge(command, worktree)).toEqual({ _tag: "Run" });
  });

  test("a compound command is queued whole, in a shell of its own", () => {
    expect(judge("cd sub && scripts/verify | tee verify.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: `foreman heavy --label ts-1-verify -- sh -c 'cd sub && scripts/verify | tee verify.log'`,
    });
  });

  test("a redirection is no argument, so it does not make the run look targeted", () => {
    expect(judge("scripts/verify 2>&1 | tee verify.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: `foreman heavy --label ts-1-verify -- sh -c 'scripts/verify 2>&1 | tee verify.log'`,
    });
    expect(judge("scripts/verify > out.log", worktree)).toEqual({
      _tag: "Rewrite",
      command: "foreman heavy --label ts-1-verify -- scripts/verify > out.log",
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
    expect(judge("scripts/verify", operator)).toEqual({
      _tag: "Rewrite",
      command: "foreman heavy --label proj-verify -- scripts/verify",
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

  test("outside a bun project, npm runs", () => {
    expect(judge("npm install", { ...operator, bun: false })).toEqual({ _tag: "Run" });
    expect(judge("npm run build", { ...operator, bun: false })).toEqual({ _tag: "Run" });
  });
});

describe("headless agents", () => {
  test.each([
    'claude -p "fix it"',
    "claude --print --model opus",
    "pi -p 'review x'",
    'agy -p "fix it"',
    "agy -p='fix it'",
    'agy --print "fix it"',
    'agy --prompt="fix it"',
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
    "agy usage --json",
    'agy --mode auto -i "task"',
    "echo claude -p",
  ])("%s runs", (command) => {
    expect(judge(command, operator)._tag).not.toBe("Deny");
  });
});

describe("releases", () => {
  const asks = (command: string, reason: string, where: Where = operator) => {
    const verdict = judge(command, where);
    expect(verdict._tag).toBe("Ask");
    expect(verdict._tag === "Ask" && verdict.reason).toContain(reason);
  };
  const onMain: Repo = { ...feature, branch: "main" };
  const onMaster = { ...operator, git: git({ ...feature, branch: "master" }) };

  test.each([
    ["git push origin main", "github.com"],
    ["git push ops main", "main"],
    ["git push ops HEAD:main", "main"],
    ["git push ops feat/x:refs/heads/master", "master"],
    ["git push -f ops +main", "main"],
    ["git push ops :main", "main"],
    ["git -C /build/other push ops main", "main"],
    ["git push ops v1.0:refs/tags/v1.0", "v1.0"],
    ["git push ops refs/tags/v1.0", "v1.0"],
    ["git push ops tag v1.0", "release tag"],
    ["git push ops --tags", "every tag"],
    ["git push ops --follow-tags", "annotated tags"],
    ["git push ops --all", "every branch"],
    ["git push --mirror ops", "every ref"],
    ["git push ops refs/heads/*:refs/heads/*", "can include main"],
    ["cd /tmp && git push ops main", "main"],
    ["scripts/verify && git push ops main", "main"],
    ["foreman heavy --label x -- git push ops main", "main"],
  ])("%s asks", (command, reason) => asks(command, reason));

  test.each([
    ["git push origin feat/x", "github.com"],
    ["git push origin", "github.com"],
    ["git push -u origin HEAD", "github.com"],
    ["git push mirror feat/x", "gitlab.com"],
    ["git push git@codeberg.org:example/proj.git feat/x", "codeberg.org"],
    ["git push https://bitbucket.org/example/proj.git feat/x", "bitbucket.org"],
    ["git push ssh://git@ssh.github.com/example/proj.git feat/x", "ssh.github.com"],
    ["git push --repo=origin feat/x", "github.com"],
  ])("%s asks: the remote is public", (command, host) => asks(command, host));

  test.each([
    ["gh pr create --fill", "pull request"],
    ["gh pr create", "pull request"],
    ["gh -R example/proj pr create", "pull request"],
    ["gh release create v1.0", "release"],
    ["npm publish", "npm publish"],
    ["bun publish", "bun publish"],
    ["pnpm publish --access public", "pnpm publish"],
    ["cargo publish", "cargo publish"],
  ])("%s asks", (command, reason) => asks(command, reason));

  test("yarn's publish asks, in a project that uses yarn", () => {
    asks("yarn npm publish", "yarn publish", { ...operator, bun: false });
    asks("yarn publish", "yarn publish", { ...operator, bun: false });
  });

  test("a bare push asks on main or master, whichever remote it uses", () => {
    asks("git push", "main", { ...operator, git: git(onMain) });
    asks("git push ops", "main", { ...operator, git: git(onMain) });
    asks("git push", "master", onMaster);
  });

  test.each([
    "git push ops feat/x",
    "git push local feat/x",
    "git push ops HEAD",
    "git push ops feat/x:feat/y",
    "git push -u ops feat/x",
    "git push",
    "git push ops",
    "git push file:///srv/proj.git feat/x",
    "git push /srv/proj.git feat/x",
    "git push ops main --dry-run",
    "git push -n origin main",
    "git push ops mainline",
    "git push ops feat/main",
    "git status",
    "git push-ish",
    "git log main",
    "gh pr list",
    "gh pr view 3",
    "gh release list",
    "npm publish --dry-run",
    "npm view left-pad",
    "bun install",
    "cargo build",
  ])("%s runs", (command) => {
    expect(judge(command, operator)).toEqual({ _tag: "Run" });
  });

  test("a push from a detached HEAD with no refspec runs", () => {
    const detached = { ...operator, git: git({ ...feature, branch: undefined }) };
    expect(judge("git push ops", detached)).toEqual({ _tag: "Run" });
  });

  test("a push from a directory the repository lookup does not know runs", () => {
    const outside = {
      ...operator,
      git: git({ branch: undefined, remotes: {}, pushRemote: undefined }),
    };
    expect(judge("git push", outside)).toEqual({ _tag: "Run" });
  });

  test("the repository is looked up where the command runs, after cd and git -C", () => {
    const asked: Array<string> = [];
    const where: Where = {
      ...operator,
      git: (directory) => {
        asked.push(directory);
        return feature;
      },
    };
    judge("cd sub && git push ops feat/x; git -C /other push ops feat/x", where);
    expect(asked).toEqual(["/build/proj/sub", "/other"]);
  });

  test("a denial wins over an ask, and an ask wins over a rewrite", () => {
    denied("git push ops main", worktree, "never pushes");
    denied("git push origin feat/x && claude -p hi", operator, "headless");
    denied("npm publish; npm install", operator, "bun");
    asks("scripts/verify && git push ops main", "main");
  });

  test("a worker's own pull request or publish asks too: the rule holds for every agent", () => {
    asks("gh pr create", "pull request", worktree);
  });
});
