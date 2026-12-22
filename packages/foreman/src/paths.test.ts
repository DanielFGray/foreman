import { afterEach, describe, expect, test } from "@effect/vitest";
import { dirname, join, sep } from "node:path";
import { commandKindsPath, legacyWorktreeFolder, resolve, worktreeIn } from "./paths.ts";

const saved = {
  state: process.env["XDG_STATE_HOME"],
  data: process.env["XDG_DATA_HOME"],
  commands: process.env["FOREMAN_COMMANDS"],
  worktrees: process.env["FOREMAN_WORKTREES"],
};

afterEach(() => {
  for (const [key, value] of [
    ["XDG_STATE_HOME", saved.state],
    ["XDG_DATA_HOME", saved.data],
    ["FOREMAN_COMMANDS", saved.commands],
    ["FOREMAN_WORKTREES", saved.worktrees],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("the test environment", () => {
  // A test that forgets its own override must not reach the operator's files.
  // HOME is the world's scratch, so a path that is not under it came from
  // outside the world: an operator's path inherited through the environment.
  test("resolves every path inside the test world's folder", () => {
    const world = `${process.env["HOME"] ?? ""}${sep}`;
    const paths = resolve();
    for (const path of [
      paths.policy,
      paths.pipelines,
      paths.drafts,
      paths.commands,
      paths.floorLayout,
      paths.published,
      paths.checkouts,
      paths.worktrees,
      process.env["TASKS_DB"] ?? "",
    ]) {
      expect(path.startsWith(world)).toBe(true);
    }
  });
});

describe("checkouts", () => {
  // The pane watches the published file's folder, and a checkout's dependency
  // folders would fill that watch.
  test("live outside the folder of the published file", () => {
    delete process.env["XDG_STATE_HOME"];
    delete process.env["XDG_DATA_HOME"];
    const paths = resolve();
    expect(paths.checkouts.startsWith(dirname(paths.published))).toBe(false);
  });

  test("follow XDG_DATA_HOME", () => {
    process.env["XDG_DATA_HOME"] = "/data";
    expect(resolve().checkouts).toBe("/data/foreman");
  });
});

describe("worktrees", () => {
  test("a new task's worktree sits where herdr-app puts its own: <repo>/<branch slug>", () => {
    // The repo folder is the checkout's, not the project's name.
    expect(worktreeIn("/home/u/.herdr/worktrees", "/build/my-checkout", "ts-1a2b3c")).toBe(
      "/home/u/.herdr/worktrees/my-checkout/foreman-ts-1a2b3c",
    );
  });

  test("default to ~/.herdr/worktrees, and FOREMAN_WORKTREES names another", () => {
    delete process.env["FOREMAN_WORKTREES"];
    expect(resolve().worktrees).toBe(join(process.env["HOME"] ?? "", ".herdr", "worktrees"));
    process.env["FOREMAN_WORKTREES"] = "/w";
    expect(resolve().worktrees).toBe("/w");
  });

  test("an earlier worktree's folder stays under the checkouts directory", () => {
    expect(legacyWorktreeFolder("/data/foreman", "app")).toBe("/data/foreman/worktrees/app");
  });
});

describe("kinds", () => {
  test("sit beside the policy and pipelines files by default", () => {
    delete process.env["FOREMAN_COMMANDS"];
    const paths = resolve();
    expect(paths.commands).toBe(join(paths.configDirectory, "commands.json"));
    expect(commandKindsPath()).toBe(paths.commands);
  });

  test("FOREMAN_COMMANDS names the file instead", () => {
    process.env["FOREMAN_COMMANDS"] = "/scratch/operator-commands.json";
    expect(resolve().commands).toBe("/scratch/operator-commands.json");
    expect(commandKindsPath()).toBe("/scratch/operator-commands.json");
  });
});
