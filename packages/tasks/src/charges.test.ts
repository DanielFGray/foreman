import { afterAll, describe, expect, it, layer } from "@effect/vitest";
import { Effect, Option } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runs } from "./runs.ts";

const dir = mkdtempSync(join(tmpdir(), "tasks-charges-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runOn = (runs: Runs["Service"], task: string) =>
  runs.openRun({
    project: "p",
    task,
    slice: "a slice",
    kind: "pi",
    pool: "Pool",
    model: "m1",
    rung: "cheap",
    node: "author",
    work: "build",
  });

// One store for the file. The charge test and the park test touch different
// task ids, so the order they run in does not matter.
layer(Runs.layerAt(join(dir, "charges.db")))("charges and parks", (it) => {
  it.effect("a charge follows the task's newest run, and forgiving keeps it marked", () =>
    Effect.gen(function* () {
      const runs = yield* Runs;
      yield* runs.charge("ts-c1", "free");
      yield* runOn(runs, "ts-c1");
      const newest = yield* runOn(runs, "ts-c1");
      yield* runOn(runs, "ts-c2");
      yield* runs.charge("ts-c1", "cheap");
      yield* runs.forgive("ts-c1", "free");
      const charges = (yield* runs.chargesOf(["ts-c1", "ts-c2"])).get("ts-c1");
      expect(charges).toEqual([
        { rung: "free", run: Option.none(), forgiven: true },
        { rung: "cheap", run: Option.some(newest), forgiven: false },
      ]);
    }),
  );

  it.effect("a second park replaces the reason, and unpark removes it", () =>
    Effect.gen(function* () {
      const runs = yield* Runs;
      yield* runs.park("ts-p1", "no reviewer left");
      yield* runs.park("ts-p1", "its block parks a stop");
      const twice = yield* runs.parksOf(["ts-p1"]);
      expect([...twice]).toEqual([["ts-p1", "its block parks a stop"]]);
      yield* runs.unpark("ts-p1");
      expect((yield* runs.parksOf(["ts-p1"])).size).toBe(0);
    }),
  );
});
