import { afterAll, describe, expect, test } from "@effect/vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import type { Run } from "tasks";
import { Runs } from "tasks";
import {
  authoredBy,
  authorClaim,
  judgedAt,
  lapOf,
  lastExit,
  reviewedBy,
  reviewerNamed,
  reviewFailedBy,
  roundsOf,
  routedCommit,
} from "./lap.ts";
import { place } from "./pipeline.ts";
import { renameExit, setEmpty } from "./pipeline-belt.ts";
import { pipelineOf, EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { factsOf } from "./pipeline-facts.ts";
import { Paths } from "./paths.ts";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";
import { type RunEvent, stepOf } from "./run-step.ts";
import { newRunFor } from "./run-record.ts";
import { authorRun, authorDone, reviewRun, roundRun } from "./task-fixture.ts";
import { scratchStore, spendsUnder } from "./scratch-store.ts";

const store = scratchStore();
afterAll(store.cleanup);
const env = { ...process.env, TASKS_DB: store.file };

// ProjectTracker reads the policy file; a path with no file is the default, every project on tasks.
process.env["FOREMAN_POLICY"] = join(tmpdir(), "foreman-test-no-policy", "policy.json");

/** The block a reviewing task with these runs stands at on the example pipeline. */
const blockOf = (runs: ReadonlyArray<Run>, tip: string | undefined) => {
  const placement = place(
    EXAMPLE_PIPELINES.worktree,
    factsOf(
      {
        status: "in_progress",
        priority: 2,
        parent: Option.none(),
        labels: [],
        runs,
        charges: [],
        tip,
      },
      EXAMPLE_PIPELINES.worktree,
    ),
  );
  return placement._tag === "At" ? placement.node.id : placement._tag;
};

describe("a task's lap", () => {
  test("a land takes the commit of the exit that routed it there", () => {
    const runs = [
      authorDone("low", "c1"),
      reviewRun("mid", { open: false, ending: "approved", commit: "c1" }),
    ];

    expect(routedCommit({ runs })).toBe("c1");
    expect(blockOf(runs, "c1")).toBe("land");
    // A commit after the approval voids it.
    expect(blockOf(runs, "c2")).toBe("review");
  });

  test("an approval followed by a return is a return", () => {
    const runs = [
      authorDone("low", "c1"),
      reviewRun("mid", { open: false, ending: "approved", commit: "c1" }),
      reviewRun("mid", { open: false, ending: "returned", commit: "c1" }),
    ];

    expect(lastExit({ runs })?.ending).toEqual(Option.some("returned"));
    expect(blockOf(runs, "c1")).toBe("author");
  });

  test("a new author run leaves the last lap's reviews behind", () => {
    const runs = [
      authorDone("low"),
      reviewRun("mid", { open: false, ending: "approved", commit: "c1" }),
      reviewRun("high", { open: false, ending: "stopped" }),
      authorRun("low"),
    ];

    expect(lapOf({ runs })).toHaveLength(1);
    expect(lastExit({ runs })).toBeUndefined();
    expect(reviewFailedBy({ runs })).toEqual([]);
  });

  test("names the open reviewer and the rungs whose reviewers stopped", () => {
    const runs = [
      authorDone("low"),
      reviewRun("mid", { open: false, ending: "stopped" }),
      reviewRun("high"),
    ];

    expect(reviewedBy({ runs })).toBe("high");
    expect(reviewFailedBy({ runs })).toEqual(["mid"]);
    expect(reviewerNamed({ runs })).toBe(false);
    const named = runs.map((run) => (run.open ? { ...run, ending: Option.some("approved") } : run));
    expect(reviewerNamed({ runs: named })).toBe(true);
  });

  test("a stale reviewer is cleared by ending its run", () => {
    const stale = [authorDone("low"), reviewRun("mid")];
    const cleared = stale.map((run) =>
      run.open && run.role === "review"
        ? { ...run, open: false, ending: Option.some("stopped") }
        : run,
    );

    expect(reviewedBy({ runs: stale })).toBe("mid");
    expect(reviewedBy({ runs: cleared })).toBeUndefined();
  });

  test("the author is the latest lap author run, and rounds are the lap's correction runs", () => {
    const runs = [
      authorDone("low", "c1"),
      reviewRun("mid", { open: false, ending: "returned", commit: "c1" }),
      authorRun("high"),
      roundRun("high", { open: false, ending: "done" }),
    ];

    expect(authoredBy({ runs })).toBe("high");
    expect(roundsOf({ runs })).toBe(1);
    expect(roundsOf({ runs: [...runs, roundRun("high")] })).toBe(2);
    // a new author starts a new lap with no rounds
    expect(roundsOf({ runs: [...runs, authorRun("top")] })).toBe(0);
    expect(authoredBy({ runs: [] })).toBeUndefined();
    expect(roundsOf({ runs: [reviewRun("mid")] })).toBe(0);
  });

  test("the exits of this lap place the task", () => {
    const approval = reviewRun("mid", { open: false, ending: "approved", commit: "c1" });

    expect(blockOf([authorRun("low")], "c1")).toBe("author");
    expect(blockOf([authorDone("low", "c1"), reviewRun("mid")], "c1")).toBe("review");
    expect(blockOf([authorDone("low", "c1"), approval], "c1")).toBe("land");
    expect(blockOf([authorDone("low", "c1"), approval], "c2")).toBe("review");
    expect(blockOf([authorRun("low", { open: false, ending: "already-done" })], undefined)).toBe(
      "review",
    );
    expect(blockOf([authorDone("low", "c1"), approval, authorRun("high")], "c1")).toBe("author");
  });

  test("reads the author's claim from the declared property of the exit it named", () => {
    const pipeline = EXAMPLE_PIPELINES.worktree;
    const claimed = { runs: [authorRun("low", { open: false, ending: "already-done" })] };
    expect(authorClaim(claimed, pipeline)?.id).toBe("already-done");
    expect(authorClaim({ runs: [authorDone("low")] }, pipeline)).toBeUndefined();
  });

  test("a renamed claim exit keeps its meaning, and a claim exit by name alone has none", () => {
    const pipeline = EXAMPLE_PIPELINES.worktree;
    const renamed = pipelineOf(renameExit(pipeline, "author", "already-done", "nothing-to-do"));
    const claimed = { runs: [authorRun("low", { open: false, ending: "already-done" })] };
    expect(authorClaim(claimed, renamed)?.name).toBe("nothing-to-do");
    const unmarked = pipelineOf(setEmpty(renamed, "author", "nothing-to-do", undefined));
    expect(authorClaim(claimed, unmarked)).toBeUndefined();
  });
});

describe("the readers against a scratch store", () => {
  test("read the runs a dispatch and a named exit wrote", async () => {
    const id = (await Bun.$`tasks add "lap" -p foreman`.env(env).text()).trim();
    const dispatch = (role: "author" | "review", rung: string, commit?: string) =>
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
    const run = <A, E>(
      f: (records: Records["Service"], tracker: Tracker["Service"]) => Effect.Effect<A, E>,
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* f(yield* Records, yield* Tracker);
        }).pipe(
          Effect.provide(
            Records.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  store.layer,
                  Paths.layer.pipe(Layer.provideMerge(BunServices.layer)),
                ),
              ),
            ),
          ),
        ),
      );

    // Starting an agent reads nothing of the task but its id.
    const started = (event: RunEvent) =>
      run((records) =>
        records.write(
          { id, project: "foreman" },
          stepOf({ id, labels: [], runs: [], charges: [] }, event, {
            ladder: [
              {
                name: "low",
                harness: "test",
                level: 0,
                model: undefined,
                spends: spendsUnder("test"),
                enabled: true,
                author: true,
                unmetered: false,
              },
            ],
            reviewers: [],
            attemptsPerLevel: 2,
            pipeline: undefined,
          }).row,
        ),
      );
    await started({ _tag: "AuthorStarted", run: dispatch("author", "low") });
    await run((_, tracker) => tracker.claim(id));
    await started({ _tag: "ReviewStarted", run: dispatch("review", "mid", "c1") });
    await Effect.runPromise(
      Runs.use((runs) => runs.nameExit(id, { ending: "approved", commit: "c1" })).pipe(
        Effect.provide(Runs.layerAt(store.file)),
      ),
    );

    const task = await run((records) => records.show(id));

    expect(reviewedBy(task)).toBe("mid");
    expect(reviewerNamed(task)).toBe(true);
    expect(routedCommit(task)).toBe("c1");
    expect(blockOf(task.runs, "c1")).toBe("review");
  });
});

describe("judgedAt", () => {
  const runs = (...list: ReadonlyArray<Run>) => ({ runs: list });

  test("a verdict named on the tip, open or closed, judges it", () => {
    expect(
      judgedAt(
        runs(authorDone("cheap", "c1"), reviewRun("cheap", { ending: "returned", commit: "c1" })),
        "c1",
      ),
    ).toBe(true);
    expect(
      judgedAt(
        runs(
          authorDone("cheap", "c1"),
          reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
        ),
        "c1",
      ),
    ).toBe(true);
  });

  test("a verdict a later commit voided, an author's exit, or a reviewer still reading does not", () => {
    expect(
      judgedAt(
        runs(
          authorDone("cheap", "c1"),
          reviewRun("cheap", { ending: "approved", commit: "c1", open: false }),
        ),
        "c2",
      ),
    ).toBe(false);
    expect(judgedAt(runs(authorDone("cheap", "c1")), "c1")).toBe(false);
    expect(judgedAt(runs(authorDone("cheap", "c1"), reviewRun("cheap")), "c1")).toBe(false);
  });
});
