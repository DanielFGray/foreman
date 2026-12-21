import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import { harnessLaunch, hitWall, launchArguments, reportsTurnEnd } from "./harness.ts";

describe("launchArguments", () => {
  test("spells the thinking level the way each harness takes it", () => {
    const model = "m";
    expect(launchArguments({ kind: "claude", model, thinking: "low" })).toEqual([
      "--model",
      "m",
      "--effort",
      "low",
    ]);
    expect(launchArguments({ kind: "antigravity", model, thinking: "high" })).toEqual([
      "--model",
      "m",
      "--effort",
      "high",
    ]);
    expect(launchArguments({ kind: "codex", model, thinking: "low" })).toEqual([
      "--model",
      "m",
      "-c",
      "model_reasoning_effort=low",
    ]);
    expect(launchArguments({ kind: "pi", model, thinking: "medium" })).toEqual([
      "--model",
      "m",
      "--thinking",
      "medium",
    ]);
  });

  test("passes no flag for an absent level or a harness that cannot take one", () => {
    expect(launchArguments({ kind: "cursor", model: undefined, thinking: "high" })).toEqual([]);
    expect(launchArguments({ kind: "claude", model: undefined, thinking: undefined })).toEqual([]);
  });
});

describe("harnessLaunch", () => {
  const base = { model: "m", prompt: "do the task", directory: "/w/t1" };

  test("hands the prompt to the harness as its last argument", () => {
    const claude = harnessLaunch({ ...base, kind: "claude", thinking: "high" }).argv;
    expect(claude.slice(0, 5)).toEqual(["claude", "--model", "m", "--effort", "high"]);
    const settings = JSON.parse(claude[6]!);
    expect(settings.statusLine.command).toContain("claude-statusline.ts");
    expect(settings.hooks.Stop[0].hooks[0].command).toContain("claude-turn-hook.ts' ended");
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain(
      "claude-turn-hook.ts' started",
    );
    expect(claude.at(-1)).toBe("do the task");
    expect(reportsTurnEnd("claude")).toBe(true);
    expect(reportsTurnEnd("opencode")).toBe(false);
    expect(reportsTurnEnd("codex")).toBe(false);
    expect(harnessLaunch({ ...base, kind: "cursor" }).argv).toEqual([
      "cursor-agent",
      "--trust",
      "--model",
      "m",
      "do the task",
    ]);
    expect(harnessLaunch({ ...base, kind: "antigravity", thinking: "high" }).argv).toEqual([
      "agy",
      "--mode",
      "auto",
      "--sandbox",
      "--settings",
      '{"trustedWorkspaces":["/w/t1"]}',
      "--model",
      "m",
      "--effort",
      "high",
      "-i",
      "do the task",
    ]);
    expect(harnessLaunch({ ...base, kind: "antigravity", role: "review" }).argv).toEqual([
      "agy",
      "--mode",
      "plan",
      "--sandbox",
      "--settings",
      '{"trustedWorkspaces":["/w/t1"]}',
      "--model",
      "m",
      "-i",
      "do the task",
    ]);
  });

  test("resumes a stored session with the prompt as its next message", () => {
    const claude = harnessLaunch({ ...base, kind: "claude", resume: "s1" }).argv;
    expect(claude.slice(0, 6)).toEqual(["claude", "--model", "m", "--resume", "s1", "--settings"]);
    expect(JSON.parse(claude[6]!).statusLine.command).toContain("claude-statusline.ts");
    expect(claude.at(-1)).toBe("do the task");
    expect(harnessLaunch({ ...base, kind: "cursor", resume: "s1" }).argv).toContain("--resume");
    expect(harnessLaunch({ ...base, kind: "codex", resume: "s1" }).argv.slice(0, 3)).toEqual([
      "codex",
      "resume",
      "--no-daemon",
    ]);
    expect(harnessLaunch({ ...base, kind: "codex", resume: "s1" }).argv.slice(-2)).toEqual([
      "s1",
      "do the task",
    ]);
    expect(harnessLaunch({ ...base, kind: "opencode", resume: "s1" }).argv).toEqual([
      "opencode",
      "--standalone",
      "--auto",
      "--session",
      "s1",
      "--prompt",
      "do the task",
    ]);
    expect(harnessLaunch({ ...base, kind: "antigravity", resume: "s1" }).argv).toEqual([
      "agy",
      "--mode",
      "auto",
      "--sandbox",
      "--settings",
      '{"trustedWorkspaces":["/w/t1"]}',
      "--model",
      "m",
      "--resume",
      "s1",
      "-i",
      "do the task",
    ]);
  });

  test("gives claude the session id foreman chose, and no other harness", () => {
    const claude = harnessLaunch({ ...base, kind: "claude", session: "s1" }).argv;
    expect(claude.slice(0, 6)).toEqual([
      "claude",
      "--model",
      "m",
      "--session-id",
      "s1",
      "--settings",
    ]);
    expect(JSON.parse(claude[6]!).statusLine.command).toContain("claude-statusline.ts");
    expect(claude.at(-1)).toBe("do the task");
    expect(harnessLaunch({ ...base, kind: "codex", session: "s1" }).argv).not.toContain("s1");
  });

  test("lets a codex author commit in a linked worktree, and adds nothing in the checkout", () => {
    const roots = (argv: ReadonlyArray<string>) =>
      argv.flatMap((arg, at) => (argv[at - 1] === "--add-dir" ? [arg] : []));
    const inWorktree = { ...base, kind: "codex", directory: "/w/t1", repository: "/r/app" };
    const expected = [
      "/r/app/.git/worktrees/t1",
      "/r/app/.git/objects",
      "/r/app/.git/refs",
      "/r/app/.git/logs",
    ];
    expect(roots(harnessLaunch(inWorktree).argv)).toEqual(expected);
    expect(roots(harnessLaunch({ ...inWorktree, resume: "s1" }).argv)).toEqual(expected);
    expect(roots(harnessLaunch({ ...inWorktree, directory: "/r/app" }).argv)).toEqual([]);
  });

  test("runs codex in a process of its own, so the rung's model holds", () => {
    expect(harnessLaunch({ ...base, kind: "codex" }).argv.slice(0, 2)).toEqual([
      "codex",
      "--no-daemon",
    ]);
  });

  test("gives opencode its model and write rules through its config, not its flags", () => {
    const launch = harnessLaunch({
      ...base,
      kind: "opencode",
      repository: "/src/foreman",
    });
    expect(launch.argv).toEqual(["opencode", "--standalone", "--auto", "--prompt", "do the task"]);
    const config = JSON.parse(launch.env["OPENCODE_CONFIG_CONTENT"]!);
    expect(config.model).toBe("m");
    // Deny the parent of the project checkout; allow the worktree last (last match wins).
    expect(config.permission.edit["/src/**"]).toBe("deny");
    expect(Object.entries(config.permission.edit).at(-1)).toEqual(["/w/t1/**", "allow"]);
  });

  test("loads foreman's opencode plugin into the session it launches", () => {
    const launch = harnessLaunch({ ...base, kind: "opencode", repository: "/src/foreman" });
    const [plugin] = JSON.parse(launch.env["OPENCODE_CONFIG_CONTENT"]!).plugin;
    // opencode loads a local plugin only from a directory, through its `./server` export.
    expect(plugin).toMatch(/\/packages\/opencode$/);
    const manifest = JSON.parse(readFileSync(join(plugin, "package.json"), "utf8"));
    expect(existsSync(join(plugin, manifest.exports["./server"]))).toBe(true);
  });

  test("opencode deny root follows FOREMAN_CHECKOUTS over the repository parent", () => {
    const previous = process.env["FOREMAN_CHECKOUTS"];
    process.env["FOREMAN_CHECKOUTS"] = "/elsewhere";
    try {
      const launch = harnessLaunch({
        ...base,
        kind: "opencode",
        repository: "/src/foreman",
      });
      const config = JSON.parse(launch.env["OPENCODE_CONFIG_CONTENT"]!);
      expect(config.permission.edit["/elsewhere/**"]).toBe("deny");
      expect(config.permission.edit["/src/**"]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env["FOREMAN_CHECKOUTS"];
      else process.env["FOREMAN_CHECKOUTS"] = previous;
    }
  });
});

describe("hitWall", () => {
  test("reads opencode's free-allowance stop off the bottom of its screen", () => {
    const screen = [
      "Build  Free usage limit reached. Connect a provider or subscribe to OpenCode Go to",
      "continue.",
      "",
      "  ctrl+p commands",
    ].join("\n");
    expect(Option.getOrUndefined(hitWall("opencode", screen))).toBe("Free usage limit reached");
  });

  test("does not read a wall quoted higher up the screen than the stop", () => {
    const quoted = "Free usage limit reached is the message foreman looks for.";
    const screen = [quoted, ...Array.from({ length: 20 }, (_, i) => `working line ${i}`)].join(
      "\n",
    );
    expect(Option.isNone(hitWall("opencode", screen))).toBe(true);
  });

  test("reads codex's usage wall with its curly apostrophe as printed", () => {
    const screen = "Usage limit reached.\nYou’ve hit your usage limit. Try again later.";
    expect(Option.getOrUndefined(hitWall("codex", screen))).toBe("You’ve hit your usage limit");
  });

  test("reads no wall for a harness whose text is not confirmed", () => {
    expect(Option.isNone(hitWall("cursor", "Free usage limit reached"))).toBe(true);
  });
});
