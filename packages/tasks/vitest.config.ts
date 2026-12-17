import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A test that runs the store or a fake `hc` can take a few seconds on a
    // busy machine; a hang still fails at this bound.
    testTimeout: 60_000,
  },
});
