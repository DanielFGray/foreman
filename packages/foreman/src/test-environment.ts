/**
 * Preloaded into every `bun test` process (bunfig.toml): points every
 * operator-owned location at a scratch folder, so a test that forgets its own
 * override still cannot resolve the live policy, pipelines, state or task
 * store. A test that wants a particular file sets its own `FOREMAN_*` variable
 * over this default.
 */
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "foreman-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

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
process.env["XDG_CONFIG_HOME"] = join(scratch, "config");
process.env["XDG_STATE_HOME"] = join(scratch, "state");
process.env["XDG_DATA_HOME"] = join(scratch, "data");
process.env["TASKS_DB"] = join(scratch, "tasks.db");
