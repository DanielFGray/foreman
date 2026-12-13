import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunProject } from "./project.ts";

const root = mkdtempSync(join(tmpdir(), "agent-rules-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A directory tree with these (relative) files, returned as its root. */
const tree = (name: string, files: ReadonlyArray<string>): string => {
  const base = join(root, name);
  for (const file of files) {
    mkdirSync(join(base, file, ".."), { recursive: true });
    writeFileSync(join(base, file), "");
  }
  return base;
};

describe("bunProject", () => {
  test("a lockfile of bun's in the directory or above it", () => {
    const base = tree("bun", ["bun.lock", "packages/a/package.json"]);
    expect(bunProject(base)).toBe(true);
    expect(bunProject(join(base, "packages/a"))).toBe(true);
    expect(bunProject(tree("bun-binary", ["bun.lockb"]))).toBe(true);
  });

  test("another manager's lockfile nearer than bun's decides", () => {
    const base = tree("mixed", ["bun.lock", "legacy/package-lock.json"]);
    expect(bunProject(join(base, "legacy"))).toBe(false);
    expect(bunProject(tree("pnpm", ["pnpm-lock.yaml"]))).toBe(false);
  });

  test("no lockfile at all is not known to be bun", () => {
    expect(bunProject(tree("bare", ["package.json"]))).toBe(false);
  });
});
