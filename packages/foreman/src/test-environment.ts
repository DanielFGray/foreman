/**
 * Preloaded into every `bun test` process (bunfig.toml): gives the process a
 * test world (`test-world.ts`), so a test that forgets its own override still
 * cannot reach the live policy, pipelines, state, task store, the operator's
 * hc core, or a Docker resource that another run owns. A test that wants a
 * particular file sets its own `FOREMAN_*` variable over this default. The
 * world is torn down after the file set, and a leftover is reported.
 */
import { afterAll } from "bun:test";
import { applyEnvironment, closeWorld, openWorld, worldEnvironment } from "./test-world.ts";

const world = openWorld();
afterAll(async () => {
  for (const problem of await closeWorld(world)) console.error(`bun test: left behind: ${problem}`);
});

for (const key of [
  "FOREMAN_POLICY",
  "FOREMAN_PIPELINES",
  "FOREMAN_DRAFTS",
  "FOREMAN_COMMANDS",
  "FOREMAN_CONFIG",
  "FOREMAN_FLOOR_LAYOUT",
  "FOREMAN_STATE",
]) {
  delete process.env[key];
}
applyEnvironment(worldEnvironment(world));
process.env["TASKS_DB"] = `${world.scratch}/tasks.db`;
