import { test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("probe", () => {
  console.log("TMPDIR env:", process.env.TMPDIR);
  console.log("os.tmpdir():", tmpdir());
  const d = mkdtempSync(join(tmpdir(), "foreman-probe-"));
  console.log("mkdtemp:", d);
});
