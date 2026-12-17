import { afterEach, describe, expect, test } from "@effect/vitest";
import { dirname, join } from "node:path";
import { commandKindsPath, resolve } from "./paths.ts";

const saved = {
  state: process.env["XDG_STATE_HOME"],
  data: process.env["XDG_DATA_HOME"],
  commands: process.env["FOREMAN_COMMANDS"],
};

afterEach(() => {
  for (const [key, value] of [
    ["XDG_STATE_HOME", saved.state],
    ["XDG_DATA_HOME", saved.data],
    ["FOREMAN_COMMANDS", saved.commands],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("the test environment", () => {
  // A test that forgets its own override must not reach the operator's files.
  test("resolves no operator-owned path under the home folder", () => {
    const home = process.env["HOME"] ?? "";
    const paths = resolve();
    for (const path of [
      paths.policy,
      paths.pipelines,
      paths.drafts,
      paths.commands,
      paths.floorLayout,
      paths.published,
      paths.checkouts,
    ]) {
      expect(path.startsWith(home)).toBe(false);
    }
    expect(process.env["TASKS_DB"]?.startsWith(home)).toBe(false);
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
