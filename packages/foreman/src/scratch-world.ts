import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema as S } from "effect";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { DEFAULT_POLICY, Policy, registerProject } from "./policy.ts";

/**
 * A world of its own for a test that runs foreman's real services: a task
 * store, operator files and one registered project with a git checkout, all
 * in a temporary folder. Creating it points every path foreman reads
 * (`TASKS_DB`, `FOREMAN_POLICY`, `FOREMAN_STATE`, the XDG folders, `HOME`) at
 * the folder, so nothing of the operator's is read or written; `cleanup`
 * restores the environment and removes the folder.
 *
 * The project draws the worktree example, so its tasks have a pipeline to
 * be placed in.
 */
export const scratchWorld = (project = "demo") => {
  const directory = mkdtempSync(join(tmpdir(), "foreman-world-"));
  const checkout = join(directory, "checkout");
  mkdirSync(checkout);
  git(checkout, "init", "-q", "-b", "main");
  git(
    checkout,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "start",
  );

  const policyFile = join(directory, "policy.json");
  const environment: Record<string, string> = {
    HOME: directory,
    TASKS_DB: join(directory, "tasks.db"),
    FOREMAN_POLICY: policyFile,
    FOREMAN_PIPELINES: join(directory, "pipelines.json"),
    FOREMAN_DRAFTS: join(directory, "pipelines.draft.json"),
    FOREMAN_COMMANDS: join(directory, "commands.json"),
    FOREMAN_CONFIG: join(directory, "config.jsonc"),
    FOREMAN_STATE: join(directory, "state.json"),
    FOREMAN_FLOOR_LAYOUT: join(directory, "floor-layout.json"),
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_STATE_HOME: join(directory, "state"),
    XDG_DATA_HOME: join(directory, "data"),
  };
  const before = Object.fromEntries(
    Object.keys(environment).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, environment);

  const writePolicy = (change: (policy: Policy) => Policy) =>
    writeFileSync(
      policyFile,
      S.encodeSync(S.fromJsonString(Policy))(
        change(registerProject(DEFAULT_POLICY, project, checkout, undefined)),
      ),
    );
  writeFileSync(
    environment["FOREMAN_PIPELINES"] ?? "",
    JSON.stringify({ pipelines: { [project]: EXAMPLE_PIPELINES.worktree } }),
  );
  writePolicy((policy) => policy);

  return {
    project,
    /** The task store's file. */
    tasksDb: join(directory, "tasks.db"),
    checkout,
    /** Rewrites the policy file from the default, with the project registered, as `change` leaves it. */
    writePolicy,
    cleanup: () => {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
};

const git = (directory: string, ...args: string[]) =>
  Bun.spawnSync(["git", "-C", directory, ...args]);
