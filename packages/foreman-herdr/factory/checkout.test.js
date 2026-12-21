import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeCheckout, spaceFolder } from "./checkout.js";

// herdr's exec, run here: the options carry cwd and timeout as herdr takes them.
const exec = async (cmd, args, { cwd, timeout } = {}) => {
  const result = spawnSync(cmd, args, {
    cwd,
    timeout,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    encoding: "utf8",
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};
const git = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
};

describe("spaceFolder", () => {
  test("prefers a terminal's live folder over the folder the space was made in", () => {
    const panes = [{ tab: "t1", cwd: "/w/app/src" }];
    expect(spaceFolder({ folder: "/w/app", tabs: [{ id: "t1" }] }, panes)).toBe("/w/app/src");
    expect(spaceFolder({ folder: "/fallback", tabs: [] }, panes)).toBe("/fallback");
    expect(spaceFolder(undefined, panes)).toBeNull();
  });
});

describe("probeCheckout against real git", () => {
  test("tells a repository's own checkout from a linked worktree and from no repository", async () => {
    const base = mkdtempSync(join(tmpdir(), "factory-checkout-"));
    const main = join(base, "repo");
    const linked = join(base, "worktrees", "repo", "feature");
    try {
      git(base, "init", "-q", "-b", "main", main);
      writeFileSync(join(main, "README.md"), "hello\n");
      git(main, "add", "README.md");
      git(main, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init");
      git(main, "worktree", "add", "-q", "-b", "feature", linked);

      expect(await probeCheckout(exec, main, null, 1500)).toEqual({ top: main, kind: "main" });
      expect(await probeCheckout(exec, join(linked), null, 1500)).toEqual({ top: linked, kind: "linked" });
      expect(await probeCheckout(exec, base, null, 1500)).toBeNull();
      expect(await probeCheckout(exec, null, null, 1500)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
