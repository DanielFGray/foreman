import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "plugins/**/*.test.ts", "trellis/**/*.test.ts"],
    // A scratch world points the process environment at its own folder while
    // its file runs, so the files run one at a time.
    fileParallelism: false,
    // A hang still fails at this bound; a normal test is far below it.
    testTimeout: 60_000,
  },
});
