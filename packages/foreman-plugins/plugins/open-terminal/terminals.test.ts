import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { waitFor } from "foreman/test-wait";
import {
  SHELL,
  exec,
  labelsOf,
  openTerminal,
  placementOf,
  programsOf,
  readHarnesses,
  runArgv,
} from "./terminals.ts";

const hcAvailable = Bun.which("hc") !== null;

describe("programs", () => {
  test("a shell, then each distinct harness kind, cursor by its program's name", () => {
    expect(programsOf(["claude", "opencode", "claude", "cursor"])).toEqual([
      SHELL,
      { name: "claude", argv: ["claude"] },
      { name: "opencode", argv: ["opencode"] },
      { name: "cursor", argv: ["cursor-agent"] },
    ]);
  });

  test("the harness kinds are the ladder's; a foreman that fails leaves the shell", async () => {
    const ladder = JSON.stringify({ rungs: [{ harness: "codex" }, { harness: "codex" }] });
    expect(await readHarnesses(async () => ladder)).toEqual([
      SHELL,
      { name: "codex", argv: ["codex"] },
    ]);
    expect(await readHarnesses(() => Promise.reject(new Error("no foreman")))).toEqual([SHELL]);
  });
});

describe("placement", () => {
  test("a terminal in the project's folder lends its tab whatever hc names it", async () => {
    // hc rewrites `where` from the terminal's folder or title after start, so ownership must not read it.
    const calls: Array<string> = [];
    const run = async (argv: ReadonlyArray<string>) => {
      calls.push(argv.join(" "));
      if (argv[1] === "ls")
        return JSON.stringify({
          terminals: [{ address: "t5", cwd: "/work/p", where: "zdharma-continuum / 1" }],
        });
      if (argv[1] === "get")
        return JSON.stringify({ labels: { "herdr.space": "spP", "herdr.tab": "tbP" } });
      return JSON.stringify({ address: "t9" });
    };
    expect(await placementOf("/work/p", run)).toEqual({ space: "spP", tab: "tbP" });
    expect(calls).toEqual(["hc ls --json", "hc get t5 --json"]);
  });

  test("a project's terminal lends its space and tab; with none, a space and a tab are new", () => {
    expect(labelsOf({ space: "spA", tab: "tbA" })).toEqual(["herdr.space=spA", "herdr.tab=tbA"]);
    expect(labelsOf({ space: "spA", tab: undefined })).toEqual(["herdr.space=spA"]);
    const fresh = labelsOf(undefined);
    expect(fresh[0]).toMatch(/^herdr\.space=sp[0-9a-f]{32}$/);
    expect(fresh[1]).toMatch(/^herdr\.tab=tb[0-9a-f]{32}$/);
  });

  test("a plain hc run, in the project's folder, with no foreman label and no parent", () => {
    const argv = runArgv({ name: "claude", argv: ["claude"] }, "/work/p", ["herdr.space=spA"]);
    expect(argv).toEqual([
      "hc",
      "run",
      "--bg",
      "--json",
      "--no-parent",
      "--cwd",
      "/work/p",
      "--label",
      "herdr.space=spA",
      "--",
      "claude",
    ]);
    expect(argv.join(" ")).not.toContain("fm.");
  });

  test("terminals of another project or machine do not lend their tab", async () => {
    const calls: Array<string> = [];
    const run = async (argv: ReadonlyArray<string>) => {
      calls.push(argv.join(" "));
      if (argv[1] === "ls")
        return JSON.stringify({
          terminals: [
            { address: "t1", cwd: "/work/other" },
            { address: "m/t2", cwd: "/work/p" },
            { address: "t3", cwd: "/work/p-extra" },
            { address: "t4", cwd: "/work/p/sub" },
          ],
        });
      if (argv[1] === "get")
        return JSON.stringify({ labels: { "herdr.space": "spP", "herdr.tab": "tbP" } });
      return JSON.stringify({ address: "t9" });
    };
    expect(await openTerminal({ directory: "/work/p", program: SHELL }, run)).toBe("t9");
    expect(calls).toEqual([
      "hc ls --json",
      "hc get t4 --json",
      "hc run --bg --json --no-parent --cwd /work/p --label herdr.space=spP --label herdr.tab=tbP",
    ]);
  });
});

const started: Array<string> = [];
const folders: Array<string> = [];
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), "open-terminal-"));
  folders.push(made);
  return made;
};
afterAll(async () => {
  for (const made of folders) rmSync(made, { recursive: true, force: true });
  for (const address of started) {
    await exec(["hc", "kill", address]).catch(() => {});
    await exec(["hc", "rm", address]).catch(() => {});
  }
});

const labelsOfTerminal = async (address: string): Promise<Record<string, string>> =>
  JSON.parse(await exec(["hc", "get", address, "--json"])).labels;

describe.skipIf(!hcAvailable)("against hc", () => {
  it.live(
    "a new terminal carries the space and tab of the project's terminal, and no fm label",
    () =>
      Effect.gen(function* () {
        const directory = folder();
        const first = JSON.parse(
          yield* Effect.promise(() =>
            exec([
              "hc",
              "run",
              "--bg",
              "--json",
              "--no-parent",
              "--cwd",
              directory,
              "--label",
              "herdr.space=spOPENTEST",
              "--label",
              "herdr.tab=tbOPENTEST",
            ]),
          ),
        ).address as string;
        started.push(first);
        // hc answers `hc run --bg` before it has listed the terminal, so wait for its labels.
        yield* waitFor(
          Effect.promise(async () => (await placementOf(directory)) !== undefined),
          "hc to list the project's terminal",
        );
        // hc names a terminal's `where` once its shell reports its folder, after start. Wait for that
        // first, so the conflicting label below is the last write: a later hc name would overwrite it.
        yield* waitFor(
          Effect.promise(async () => (await labelsOfTerminal(first)).where !== undefined),
          "hc to name the terminal after its folder",
        );
        // Ownership is by folder, so placement must still find this terminal when its `where` names another project.
        yield* Effect.promise(() => exec(["hc", "label", first, "where=some-other-folder / 1"]));
        yield* waitFor(
          Effect.promise(
            async () => (await labelsOfTerminal(first)).where === "some-other-folder / 1",
          ),
          "hc to show the other where label",
        );

        const address = yield* Effect.promise(() => openTerminal({ directory, program: SHELL }));
        started.push(address);
        const labels = yield* Effect.promise(() => labelsOfTerminal(address));
        expect(labels["herdr.space"]).toBe("spOPENTEST");
        expect(labels["herdr.tab"]).toBe("tbOPENTEST");
        expect(Object.keys(labels).filter((key) => key.startsWith("fm."))).toEqual([]);
      }),
  );

  test("a project with no terminal gets a space and a tab of its own", async () => {
    const address = await openTerminal({
      directory: folder(),
      program: SHELL,
    });
    started.push(address);
    const labels = await labelsOfTerminal(address);
    expect(labels["herdr.space"]).toMatch(/^sp[0-9a-f]{32}$/);
    expect(labels["herdr.tab"]).toMatch(/^tb[0-9a-f]{32}$/);
  });
});
