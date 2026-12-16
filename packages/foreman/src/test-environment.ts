/**
 * Preloaded into every `bun test` process (bunfig.toml): gives the process a
 * test world (`test-world.ts`), so a test that forgets its own override still
 * cannot reach the live policy, pipelines, state, task store, the operator's
 * hc core, or a Docker resource that another run owns. A test that wants a
 * particular file sets its own `FOREMAN_*` variable over this default. The
 * world is torn down after the file set, and a leftover is reported.
 */
import { afterAll } from "bun:test";
import { Effect } from "effect";
import { closeWorld, enterWorld } from "./test-world.ts";

const world = enterWorld();
afterAll(async () => {
  // The process boundary: bun's afterAll takes a promise, so the effect runs here.
  for (const problem of await Effect.runPromise(closeWorld(world)))
    console.error(`bun test: left behind: ${problem}`);
});
