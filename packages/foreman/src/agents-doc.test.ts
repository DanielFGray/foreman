import { describe, expect, test } from "@effect/vitest";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * AGENTS.md is loaded into every agent session, and the design index it points
 * to is read from it, so a reference in either that no longer resolves misleads
 * every one of them. The file names code by path and
 * by "`symbol` in `path`"; both are read back from the tree here.
 *
 * `known` holds references that are stale today. The check fails once an entry
 * resolves, so delete it then; nothing is added to make a new stale reference pass.
 */
const known: Readonly<Record<string, string>> = {};

const packageDirectory = join(import.meta.dirname, "..");
const repositoryRoot = join(packageDirectory, "..", "..");
/** AGENTS.md and the design index it points to: every agent reads both. */
const agents = async () =>
  (
    await Promise.all(
      ["AGENTS.md", "docs/design/README.md"].map((file) =>
        Bun.file(join(packageDirectory, file)).text(),
      ),
    )
  ).join("\n");

/** `scripts/` is left out of the path scan: it names files a registered project owns. */
const exists = (path: string) =>
  [packageDirectory, repositoryRoot].some((base) => existsSync(join(base, path)));

const staleReferences = async () => {
  const text = await agents();
  const stale: Array<string> = [];
  const paths = new Set(
    [...text.matchAll(/`((?:src|docs|prompts|e2e|examples|systemd|packages)\/[\w./-]*\w)`/g)].map(
      (match) => match[1]!,
    ),
  );
  for (const path of paths) if (!exists(path)) stale.push(path);
  for (const match of text.matchAll(/`([\w.]+)` in `(src\/[\w./-]+)`/g)) {
    const symbol = match[1]!.split(".").pop()!;
    const path = match[2]!;
    const source = exists(path) ? await Bun.file(join(packageDirectory, path)).text() : "";
    if (!new RegExp(`\\b${symbol}\\b`).test(source)) stale.push(`${match[1]} in ${path}`);
  }
  return stale;
};

describe("AGENTS.md", () => {
  test("every path and symbol it names exists", async () => {
    const stale = await staleReferences();
    expect(stale.filter((reference) => !(reference in known))).toEqual([]);
    expect(Object.keys(known).filter((reference) => !stale.includes(reference))).toEqual([]);
  });

  test("CLAUDE.md is a symlink to AGENTS.md", () => {
    const link = join(packageDirectory, "CLAUDE.md");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe("AGENTS.md");
  });
});
