import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Command } from "effect/cli";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runs } from "tasks";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";
import { showCommand } from "./store-commands.ts";
import { scratchStore } from "./scratch-store.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-show-"));
process.env["FOREMAN_PIPELINES"] = join(folder, "pipelines.json");
const store = scratchStore();
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});

const services = Records.layer.pipe(
  Layer.provideMerge(Runs.layerAt(store.file)),
  Layer.provideMerge(BunServices.layer),
  Layer.provideMerge(store.registry),
);

/** Runs `foreman show <id> --json` and returns what it printed, parsed. */
const showJson = async (id: string): Promise<Record<string, unknown>> => {
  const printed: Array<string> = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  try {
    await Effect.runPromise(
      Command.runWith(showCommand, { version: "test" })([id, "--json"]).pipe(
        Effect.provide(services),
      ),
    );
  } finally {
    log.mockRestore();
  }
  return JSON.parse(printed.join("\n")) as Record<string, unknown>;
};

describe("foreman show --json", () => {
  test("prints a task's runs, charges and history with the record fields", async () => {
    const id = await Effect.runPromise(
      Effect.gen(function* () {
        const tracker = yield* Tracker;
        const runs = yield* Runs;
        const task = yield* tracker.add({
          project: "amux",
          title: "show runs",
          description: "a task with a run and a charge",
          labels: [],
        });
        const run = yield* runs.openRun({
          project: "amux",
          task,
          slice: "amux",
          kind: "build",
          pool: "Pool",
          model: "cheap",
          rung: "cheap",
          node: "author",
          work: "build",
        });
        yield* runs.closeRun(run, { ending: "done", commit: "abc123" });
        yield* runs.charge(task, "cheap");
        return task;
      }).pipe(Effect.provide(services)),
    );

    const shown = await showJson(id);

    expect(shown["id"]).toBe(id);
    expect(shown["parent"]).toBeUndefined();
    expect(shown["definitionOfDone"]).toBeUndefined();
    expect(Array.isArray(shown["logs"])).toBe(true);

    const runs = shown["runs"] as ReadonlyArray<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.["role"]).toBe("author");

    expect(shown["charges"]).toEqual([expect.objectContaining({ rung: "cheap", forgiven: false })]);

    const history = shown["history"] as ReadonlyArray<Record<string, unknown>>;
    expect(history).toHaveLength(1);
    expect(history[0]).toEqual(
      expect.objectContaining({
        id: runs[0]?.["id"],
        task: id,
        work: "build",
        rung: "cheap",
        ending: "done",
        commit: "abc123",
      }),
    );
    expect(shown["summary"]).toEqual(expect.objectContaining({ authorRuns: 1, returned: 0 }));
  });
});
