import { test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a slow run that will be SIGTERM'd", async () => {
  mkdtempSync(join(tmpdir(), "foreman-slowprobe-"));
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});
