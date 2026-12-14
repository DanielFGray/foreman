import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a producer makes a temp folder, then fails", () => {
  mkdtempSync(join(tmpdir(), "foreman-ffprobe-"));
  expect(1).toBe(2);
});
