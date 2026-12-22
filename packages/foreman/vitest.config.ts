import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Opens the test world once for the run (src/vitest-world.ts).
    globalSetup: ["./src/vitest-world.ts"],
    // The files share one task store, as they did when bun ran them in one
    // process, so they run one at a time.
    fileParallelism: false,
    // A hang still fails at this bound; a normal test is far below it.
    testTimeout: 60_000,
  },
});
