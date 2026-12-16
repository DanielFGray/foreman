/**
 * The vitest global setup (`globalSetup` in vitest.config.ts): opens the run's
 * test world once, before any test file starts a worker, so every worker
 * inherits its environment. The bun preload (`test-environment.ts`) does the
 * same for `bun test`; a process runs one or the other. A run under
 * `foreman test-run` already has a world, so none is opened here.
 */
import { Effect } from "effect";
import { closeWorld, enterWorld, type World } from "./test-world.ts";

let world: World | undefined;

export const setup = (): void => {
  if (process.env["FOREMAN_TEST_RUN"] !== undefined) return;
  world = enterWorld();
};

/** A leftover fails the run, so nothing is left behind silently. */
export const teardown = async (): Promise<void> => {
  if (world === undefined) return;
  // The process boundary: vitest's teardown is a promise, so the effect runs here.
  const problems = await Effect.runPromise(closeWorld(world));
  if (problems.length > 0) throw new Error(`test world left behind: ${problems.join("; ")}`);
};
