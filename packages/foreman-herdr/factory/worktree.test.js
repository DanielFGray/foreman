import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worktreeIn } from "../../foreman/src/paths.ts";
import {
  branchSlug,
  DEFAULT_WORKTREES_DIR,
  filterCheckouts,
  formatAgo,
  parseWorktrees,
  probeCheckoutKind,
  probeRepo,
  repoFromRevParse,
  resolveWorktreeRoot,
  runGit,
  spaceFolder,
  spaceOfCheckout,
  tildePath,
  worktreeAddArgs,
  worktreeLock,
  worktreeOverlaySpec,
  worktreePath,
  worktreeRemoveArgs,
} from "./worktree.js";

describe("worktree path agreement with foreman (ts-12fb21)", () => {
  test("default root and branch slug match foreman's worktreeIn", () => {
    const home = "/home/dan";
    const root = resolveWorktreeRoot(null, home);
    expect(root).toBe("/home/dan/.herdr/worktrees");
    expect(DEFAULT_WORKTREES_DIR).toBe("~/.herdr/worktrees");

    const repo = repoFromRevParse("/home/dan/build/foreman-checkout", "/home/dan/build/foreman-checkout/.git");
    expect(repo).toEqual({
      top: "/home/dan/build/foreman-checkout",
      main: "/home/dan/build/foreman-checkout",
      name: "foreman-checkout",
      linked: false,
      kind: "main",
    });

    const fromMod = worktreePath(root, repo.name, "foreman/ts-13932a");
    const fromForeman = worktreeIn(root, "/home/dan/build/foreman-checkout", "ts-13932a");
    expect(fromMod).toBe(fromForeman);
    expect(fromMod).toBe("/home/dan/.herdr/worktrees/foreman-checkout/foreman-ts-13932a");
  });

  test("honors custom worktrees.directory in settings.json and rejects relative paths", () => {
    expect(resolveWorktreeRoot(JSON.stringify({ worktrees: { directory: "~/wt/" } }), "/home/dan")).toBe(
      "/home/dan/wt",
    );
    expect(resolveWorktreeRoot(JSON.stringify({ worktrees: { directory: "/srv/wt/" } }), "/home/dan")).toBe(
      "/srv/wt",
    );
    expect(() => resolveWorktreeRoot(JSON.stringify({ worktrees: { directory: "relative/wt" } }), "/home/dan")).toThrow();
    expect(() => resolveWorktreeRoot(JSON.stringify({ worktrees: { directory: "   " } }), "/home/dan")).toThrow();
  });

  test("branchSlug handles slashes, unicode, and symbol-only names", () => {
    expect(branchSlug("feat/my-branch")).toBe("feat-my-branch");
    expect(branchSlug("/leading/trailing/")).toBe("leading-trailing");
    expect(branchSlug("///")).toMatch(/^branch-[0-9a-f]{8}$/);
  });
});

describe("repoFromRevParse", () => {
  test("detects linked worktrees and hidden .bare repos", () => {
    expect(
      repoFromRevParse("/home/dan/.herdr/worktrees/app/feat-x", "/home/dan/build/app/.git"),
    ).toEqual({
      top: "/home/dan/.herdr/worktrees/app/feat-x",
      main: "/home/dan/build/app",
      name: "app",
      linked: true,
      kind: "linked",
    });

    expect(repoFromRevParse("/code/proj/wt", "/code/proj/.bare")).toEqual({
      top: "/code/proj/wt",
      main: "/code/proj/.bare",
      name: "proj",
      linked: true,
      kind: "linked",
    });
  });
});

describe("spaceFolder and spaceOfCheckout", () => {
  const spaces = [
    { id: "s1", name: "app", folder: "/w/app", machine: null, tabs: [{ id: "t1" }] },
    { id: "s2", name: "wt", folder: "/w/app", machine: null, tabs: [{ id: "t2" }] },
    { id: "s3", name: "remote", folder: "/w/app", machine: "box", tabs: [{ id: "t3" }] },
  ];
  const panes = [
    { tab: "t1", cwd: "/w/app/src" },
    { tab: "t2", cwd: "/w/app/worktrees/feat" },
    { tab: "t3", cwd: "/w/app" },
  ];

  test("prefers live pane cwd over space.folder", () => {
    expect(spaceFolder(spaces[0], panes)).toBe("/w/app/src");
    expect(spaceFolder({ id: "s4", folder: "/fallback", tabs: [] }, panes)).toBe("/fallback");
    expect(spaceFolder(null, panes)).toBeNull();
  });

  test("matches the deepest checkout on the same machine", () => {
    const all = [{ path: "/w/app" }, { path: "/w/app/worktrees/feat" }];
    expect(spaceOfCheckout("/w/app", all, null, spaces, panes)?.id).toBe("s1");
    expect(spaceOfCheckout("/w/app/worktrees/feat", all, null, spaces, panes)?.id).toBe("s2");
    expect(spaceOfCheckout("/w/app", all, "box", spaces, panes)?.id).toBe("s3");
  });
});

describe("parseWorktrees and worktreeLock", () => {
  const porcelain = [
    "worktree /w/app",
    "HEAD aaa",
    "branch refs/heads/main",
    "",
    "worktree /w/wt/old",
    "HEAD bbb",
    "branch refs/heads/feat/old",
    "locked reason here",
    "",
    "worktree /w/wt/new",
    "HEAD ccc",
    "branch refs/heads/feat/new",
    "",
    "worktree /w/wt/gone",
    "HEAD ddd",
    "prunable gitdir file points to non-existent location",
  ].join("\n");
  const refs = "main\t100\nfeat/old\t200\nfeat/new\t500\n";

  test("lists main first then most recently committed, skipping prunable", () => {
    const list = parseWorktrees(porcelain, refs);
    expect(list.map((c) => [c.path, c.branch, c.main, c.at])).toEqual([
      ["/w/app", "main", true, 100],
      ["/w/wt/new", "feat/new", false, 500],
      ["/w/wt/old", "feat/old", false, 200],
    ]);
  });

  test("reads lock state per checkout", () => {
    expect(worktreeLock(porcelain, "/w/wt/old")).toBe("reason here");
    expect(worktreeLock(porcelain, "/w/wt/new")).toBeNull();
  });
});

describe("filtering, formatting, git args, and overlay spec", () => {
  test("filterCheckouts matches branch or path without case", () => {
    const list = [
      { path: "/w/app", branch: "main" },
      { path: "/w/wt/feat-auth", branch: "feat/auth" },
    ];
    expect(filterCheckouts(list, "AUTH")).toHaveLength(1);
    expect(filterCheckouts(list, "")).toHaveLength(2);
  });

  test("tildePath shortens home prefix", () => {
    expect(tildePath("/home/dan/.herdr/worktrees/app", "/home/dan")).toBe("~/.herdr/worktrees/app");
    expect(tildePath("/home/dan", "/home/dan")).toBe("~");
    expect(tildePath("/home/daniel/app", "/home/dan")).toBe("/home/daniel/app");
  });

  test("formatAgo formats minutes, hours, days, months", () => {
    const now = 1_700_000_000_000;
    expect(formatAgo(now / 1000 - 300, now)).toBe("5m");
    expect(formatAgo(now / 1000 - 7200, now)).toBe("2h");
    expect(formatAgo(now / 1000 - 86400 * 3, now)).toBe("3d");
    expect(formatAgo(now / 1000 - 86400 * 90, now)).toBe("3mo");
  });

  test("worktreeAddArgs and worktreeRemoveArgs build exact git invocations", () => {
    expect(worktreeAddArgs("/wt/b", "feat/b", true)).toEqual(["worktree", "add", "/wt/b", "feat/b"]);
    expect(worktreeAddArgs("/wt/b", "feat/b", false)).toEqual(["worktree", "add", "-b", "feat/b", "/wt/b", "HEAD"]);
    expect(worktreeRemoveArgs("/wt/b")).toEqual(["worktree", "remove", "/wt/b"]);
    expect(worktreeRemoveArgs("/wt/b", { dirty: true })).toEqual(["worktree", "remove", "--force", "/wt/b"]);
    expect(worktreeRemoveArgs("/wt/b", { hasSubmodules: true })).toEqual(["worktree", "remove", "--force", "/wt/b"]);
  });

  test("worktreeOverlaySpec sizes open larger than new/remove", () => {
    expect(worktreeOverlaySpec({ space: "s1", action: "open" })).toEqual({
      mod: "factory",
      kind: "dialog",
      width: 560,
      height: 480,
      props: { part: "worktree", space: "s1", action: "open" },
    });
    expect(worktreeOverlaySpec({ space: "s1", action: "new" })).toEqual({
      mod: "factory",
      kind: "dialog",
      width: 440,
      height: 260,
      props: { part: "worktree", space: "s1", action: "new" },
    });
  });
});

describe("real git worktree lifecycle", () => {
  const execReal = async (cmd, args, { cwd } = {}) => {
    const result = spawnSync(cmd, args, {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      encoding: "utf8",
    });
    return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };

  test("creates, lists, locks, probes, and removes a linked worktree at foreman's shared path", async () => {
    const base = mkdtempSync(join(tmpdir(), "foreman-wt-test-"));
    const mainDir = join(base, "demo-repo");
    const wtRoot = join(base, ".herdr", "worktrees");
    try {
      await execReal("git", ["init", "-b", "main", mainDir]);
      await execReal("git", ["config", "user.email", "test@example.com"], { cwd: mainDir });
      await execReal("git", ["config", "user.name", "Test"], { cwd: mainDir });
      writeFileSync(join(mainDir, "README.md"), "hello\n");
      await execReal("git", ["add", "README.md"], { cwd: mainDir });
      await execReal("git", ["commit", "-m", "init"], { cwd: mainDir });

      const mainRepo = await probeRepo(execReal, mainDir);
      expect(mainRepo?.kind).toBe("main");
      expect(mainRepo?.name).toBe("demo-repo");

      const targetPath = worktreePath(wtRoot, mainRepo.name, "foreman/ts-abc123");
      expect(targetPath).toBe(worktreeIn(wtRoot, mainDir, "ts-abc123"));

      const added = await runGit(execReal, mainDir, worktreeAddArgs(targetPath, "foreman/ts-abc123", false));
      expect(added.ok).toBe(true);

      expect(await probeCheckoutKind(execReal, mainDir)).toBe("main");
      expect(await probeCheckoutKind(execReal, targetPath)).toBe("linked");
      expect(await probeCheckoutKind(execReal, base)).toBeNull();

      const list = await runGit(execReal, mainDir, ["worktree", "list", "--porcelain"]);
      const refs = await runGit(execReal, mainDir, [
        "for-each-ref",
        "--format=%(refname:short)%09%(committerdate:unix)",
        "refs/heads",
      ]);
      const checkouts = parseWorktrees(list.out, refs.out);
      expect(checkouts.map((c) => [c.branch, c.main])).toEqual([
        ["main", true],
        ["foreman/ts-abc123", false],
      ]);

      await runGit(execReal, mainDir, ["worktree", "lock", "--reason", "in use", targetPath]);
      const lockedList = await runGit(execReal, mainDir, ["worktree", "list", "--porcelain"]);
      expect(worktreeLock(lockedList.out, targetPath)).toBe("in use");
      await runGit(execReal, mainDir, ["worktree", "unlock", targetPath]);

      const removed = await runGit(execReal, mainDir, worktreeRemoveArgs(targetPath));
      expect(removed.ok).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
