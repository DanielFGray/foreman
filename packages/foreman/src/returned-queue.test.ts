import { expect, layer } from "@effect/vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import type { Ladder } from "./ladder.ts";
import { queueFrom } from "./queue.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { newRunFor } from "./run-record.ts";
import { type RunEvent, stepOf, type StepRules } from "./run-step.ts";
import { Tracker } from "./tracker.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { ScratchStore, spendsUnder } from "./scratch-store.ts";

// ProjectTracker reads the policy file; a path with no file is the default, every project on tasks.
process.env["FOREMAN_POLICY"] = join(tmpdir(), "foreman-test-no-policy", "policy.json");

const ladder: Ladder = [
  {
    name: "cheap",
    harness: "test",
    level: 0,
    model: undefined,
    spends: spendsUnder("test"),
    enabled: true,
    author: true,
    unmetered: false,
  },
  {
    name: "dear",
    harness: "test",
    level: 1,
    model: undefined,
    spends: spendsUnder("test"),
    enabled: true,
    author: true,
    unmetered: false,
  },
];

const rules: StepRules = {
  ladder,
  reviewers: [
    {
      name: "dear",
      harness: "test",
      model: "m-dear",
      spends: spendsUnder("test", "m-dear"),
      thinking: "high",
      unmetered: false,
    },
  ],
  attemptsPerLevel: 2,
  pipeline: EXAMPLE_PIPELINES.worktree,
};

const started = (id: string, role: "author" | "review", rung: string, commit?: string) =>
  newRunFor({
    task: { id, title: id, project: "foreman", labels: [] },
    branch: `foreman/${id}`,
    harness: "test",
    model: undefined,
    rung,
    spends: spendsUnder("test"),
    role,
    node: role,
    commit,
  });

const authorOn = (rung: string) => (id: string) =>
  ({ _tag: "AuthorStarted", run: started(id, "author", rung) }) as const;
const reviewOn = (rung: string, commit: string) => (id: string) =>
  ({ _tag: "ReviewStarted", run: started(id, "review", rung, commit) }) as const;
const fixed = (event: RunEvent) => (): RunEvent => event;

/** A task approved at c1 by the reviewer, whose landing then conflicts. */
const conflicted: ReadonlyArray<(id: string) => RunEvent> = [
  authorOn("cheap"),
  fixed({ _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() }),
  fixed({ _tag: "HandedOff", role: "author", tip: "c1" }),
  reviewOn("dear", "c1"),
  fixed({ _tag: "ExitNamed", exit: "approved", commit: "c1", notes: Option.none() }),
  fixed({ _tag: "HandedOff", role: "review", tip: "c1" }),
  fixed({ _tag: "Conflicted" }),
];

/** Runs `f` against foreman's records and the tracker, over the scratch store. */
const run = <A, E>(
  f: (records: Records["Service"], tracker: Tracker["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* f(yield* Records, yield* Tracker);
  });

const recordsLayer = Records.layer.pipe(
  Layer.provide(
    Layer.mergeAll(ScratchStore.connected, Paths.layer.pipe(Layer.provideMerge(BunServices.layer))),
  ),
);

layer(recordsLayer, { excludeTestServices: true })(
  "a task returned by a conflicted landing",
  (it) => {
    it.effect("is listed in the queue, in the same project", () =>
      Effect.gen(function* () {
        const id = yield* run((_, tracker) =>
          tracker.add({ project: "foreman", title: "returned", description: "", labels: [] }),
        );
        for (const eventOf of conflicted) {
          const event = eventOf(id);
          const stored = yield* run((records) => records.show(id));
          const { row } = stepOf(stored, event, rules);
          yield* run((records) => records.write({ id, project: "foreman" }, row));
        }

        const ready = yield* run((records) => records.ready(Option.some("foreman")));
        const task = ready.find((item) => item.id === id);
        expect(task?.status).toBe("open");
        expect(task?.parked).toBeUndefined();

        const { taskList } = queueFrom({
          ready,
          ladder,
          projects: ["foreman"],
          epics: [],
          failed: new Set(),
          chains: new Map(),
          now: new Date(),
        });
        expect(taskList.map((item) => item.id)).toContain(id);
      }),
    );
  },
);

layer(recordsLayer, { excludeTestServices: true })(
  "the same, after the operator raised the floor",
  (it) => {
    it.effect("is listed in the queue", () =>
      Effect.gen(function* () {
        const id = yield* run((_, tracker) =>
          tracker.add({ project: "foreman", title: "floored", description: "", labels: [] }),
        );
        yield* run((records) => records.markFailure(id, "cheap"));
        for (const eventOf of conflicted) {
          const event = eventOf(id);
          const stored = yield* run((records) => records.show(id));
          const { row } = stepOf(stored, event, rules);
          yield* run((records) => records.write({ id, project: "foreman" }, row));
        }

        const ready = yield* run((records) => records.ready(Option.some("foreman")));
        const task = ready.find((item) => item.id === id);
        expect(task?.parked).toBeUndefined();
        const { taskList } = queueFrom({
          ready,
          ladder,
          projects: ["foreman"],
          epics: [],
          failed: new Set(),
          chains: new Map(),
          now: new Date(),
        });
        expect(taskList.map((item) => item.id)).toContain(id);
      }),
    );
  },
);
