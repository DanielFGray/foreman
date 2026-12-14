import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * Each outside system has one module that talks to it, and the rest of the
 * tree goes through that module. A second caller means two places to change
 * when the outside system changes, and a rule the first module cannot enforce
 * alone.
 *
 * A boundary lists the files that may name its outside system. A file in
 * `known` breaks the boundary today. It is listed so the check can hold the
 * line for new code, and the check fails once a listed file stops breaking it:
 * delete the entry then. Nothing is added to `known` to make a new violation pass.
 */
interface Boundary {
  readonly name: string;
  /** Matches a line that talks to the outside system. */
  readonly pattern: RegExp;
  /** Files (under `src/`) that own the boundary. */
  readonly owners: ReadonlyArray<string>;
  /** Files that break the boundary today, each with why it is not moved yet. */
  readonly known?: Readonly<Record<string, string>>;
}

const BOUNDARIES: ReadonlyArray<Boundary> = [
  {
    name: "git runs only in repository.ts",
    pattern: /["']git["']/,
    owners: ["repository.ts"],
    known: {
      "heavy-reuse.ts":
        "runs git synchronously for the `foreman heavy` CLI, outside the Effect services",
      "scratch-world.ts": "builds the scratch checkout that tests and the demo world start from",
    },
  },
  { name: "gh runs only in github.ts", pattern: /["']gh["']/, owners: ["github.ts"] },
  {
    name: "Linear is reached only through linear.ts and its OAuth login",
    pattern: /linear\.app/,
    owners: ["linear.ts", "linear-auth.ts"],
  },
  {
    name: "allowance endpoints and the codex app server are known only to quota.ts",
    pattern: /api\.anthropic\.com|cursor\.com|opencode\.ai|app-server/,
    owners: ["quota.ts"],
  },
  {
    name: "docker runs only in test-world.ts",
    pattern: /["']docker["']/,
    owners: ["test-world.ts"],
  },
  {
    name: "node's process API is not used: Bun spawns",
    pattern: /node:child_process|["']child_process["']/,
    owners: [],
  },
];

const root = join(import.meta.dir, "..");
const COMMENT = /^\s*(?:\/\/|\*|\/\*)/;

const sources = async () => {
  const files: Array<{ file: string; lines: Array<string> }> = [];
  for await (const path of new Bun.Glob("**/*.ts").scan(join(root, "src"))) {
    if (path.endsWith(".test.ts")) continue;
    const lines = (await Bun.file(join(root, "src", path)).text()).split("\n");
    files.push({ file: path, lines });
  }
  return files;
};

const filesBreaking = async (boundary: Boundary) => {
  const hits = new Map<string, Array<string>>();
  for (const { file, lines } of await sources()) {
    if (boundary.owners.includes(file)) continue;
    lines.forEach((line, index) => {
      if (COMMENT.test(line) || !boundary.pattern.test(line)) return;
      hits.set(file, [...(hits.get(file) ?? []), `src/${file}:${index + 1}: ${line.trim()}`]);
    });
  }
  return hits;
};

describe("one module owns each outside system", () => {
  for (const boundary of BOUNDARIES) {
    test(boundary.name, async () => {
      const hits = await filesBreaking(boundary);
      const known = Object.keys(boundary.known ?? {});
      const fresh = [...hits]
        .filter(([file]) => !known.includes(file))
        .flatMap(([, lines]) => lines);
      expect(fresh).toEqual([]);
      expect(known.filter((file) => !hits.has(file))).toEqual([]);
    });
  }
});

describe("Bun, not node", () => {
  test("no script or package script runs node or npx", async () => {
    const repo = join(root, "..", "..");
    const found: Array<string> = [];
    const scripts = [...new Bun.Glob("scripts/*").scanSync({ cwd: repo, absolute: false })];
    const manifests = ["package.json", "packages/foreman/package.json"];
    for (const path of [...scripts, ...manifests]) {
      const lines = (await Bun.file(join(repo, path)).text()).split("\n");
      lines.forEach((line, index) => {
        if (/^\s*#(?!!)/.test(line)) return;
        if (/(?:^|[\s"'`(|;&])(?:node|npx)\s/.test(line) || /^#!.*\bnode\b/.test(line)) {
          found.push(`${path}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});

describe("prompts name no tracker's own CLI", () => {
  test("an agent files and logs through `foreman`, never `tasks`, `gh` or `linear`", async () => {
    const found: Array<string> = [];
    for await (const path of new Bun.Glob("*.md").scan(join(root, "prompts"))) {
      const lines = (await Bun.file(join(root, "prompts", path)).text()).split("\n");
      lines.forEach((line, index) => {
        if (/`(?:tasks|gh|linear) (?:-p |show|log|add|start|done|list|issue|pr|api)/.test(line)) {
          found.push(`prompts/${path}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(found).toEqual([]);
  });
});
