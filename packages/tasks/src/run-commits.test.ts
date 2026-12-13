import { afterAll, describe, expect, test } from "bun:test";
import { Context, Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runs, type CommitRangeInput, type NewRunInput } from "./runs.ts";
import type { Tasks } from "./store.ts";

const dir = mkdtempSync(join(tmpdir(), "tasks-run-commits-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
const inRuns = <A, E>(use: Effect.Effect<A, E, Runs | Tasks | SqlClient>) =>
  Effect.runPromise(use.pipe(Effect.provide(Runs.layerAt(join(dir, `store-${++files}.db`)))));

const run = (over: Partial<NewRunInput> = {}): NewRunInput => ({
  project: "p",
  task: "ts-1",
  slice: "a slice",
  kind: "claude",
  pool: "Anthropic",
  model: "m1",
  rung: "cheap",
  node: "author",
  work: "build",
  ...over,
});

const range = (...commits: ReadonlyArray<string>): CommitRangeInput => ({
  forkPoint: "fork",
  commits: commits.map((commit) => ({ commit, patchId: `patch-${commit}` })),
});

/** The hashes a run recorded, oldest first. */
const hashesOf = (runs: Context.Service.Shape<typeof Runs>, id: number) =>
  runs.commitsOfRun(id).pipe(
    Effect.map((found) =>
      Option.match(found, {
        onNone: () => [],
        onSome: (run) => run.commits.map((c) => c.commit),
      }),
    ),
  );

describe("run commits", () => {
  test("an exit records the commits it names, and `runsOfCommit` finds the run by hash prefix", async () => {
    const found = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        yield* runs.openRun(run());
        yield* runs.recordExit("ts-1", {
          ending: "done",
          commit: "bbbb2222",
          range: range("aaaa1111", "bbbb2222"),
        });
        return yield* runs.runsOfCommit("aaaa", []);
      }),
    );
    expect(found).toEqual([
      expect.objectContaining({
        project: "p",
        task: "ts-1",
        work: "build",
        model: Option.some("m1"),
        commit: "aaaa1111",
        matchedBy: "hash",
      }),
    ]);
  });

  test("a rebased copy is found by patch id when no hash matches", async () => {
    const found = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        yield* runs.openRun(run());
        yield* runs.recordExit("ts-1", { ending: "done", range: range("aaaa1111") });
        return yield* runs.runsOfCommit("ffff", ["patch-aaaa1111"]);
      }),
    );
    expect(found.map((one) => [one.commit, one.matchedBy])).toEqual([["aaaa1111", "patch-id"]]);
  });

  test("a later run on the same branch does not claim the commits of the run before it", async () => {
    const [first, second] = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const one = yield* runs.openRun(run());
        yield* runs.recordExit("ts-1", { ending: "done", range: range("c1") });
        yield* runs.closeRun(one, { ending: "done" });
        const two = yield* runs.openRun(run({ rung: "dear" }));
        yield* runs.recordExit("ts-1", { ending: "done", range: range("c1", "c2") });
        return [yield* hashesOf(runs, one), yield* hashesOf(runs, two)] as const;
      }),
    );
    expect(first).toEqual(["c1"]);
    expect(second).toEqual(["c2"]);
  });

  test("an author closed with no exit records its range at the tip it closes on", async () => {
    const commits = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const id = yield* runs.openRun(run());
        yield* runs.closeOpenRuns("ts-1", {
          author: "done",
          commit: "tip",
          range: range("tip"),
        });
        return yield* hashesOf(runs, id);
      }),
    );
    expect(commits).toEqual(["tip"]);
  });

  test("a hand run records its commits with the run, and its fork point", async () => {
    const [commits, fork] = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const sql = yield* SqlClient;
        const id = yield* runs.recordHandRun({
          project: "p",
          task: "ts-1",
          slice: "s",
          kind: "codex",
          pool: "OpenAI",
          model: "m1",
          work: "build",
          outcome: "committed",
          startedAt: new Date("2026-12-12T10:00:00Z"),
          closedAt: new Date("2026-12-12T11:00:00Z"),
          rounds: 0,
          size: 2,
          reportAccurate: true,
          defects: [],
          range: range("h1"),
        });
        const rows = yield* sql<{
          fork_point: string;
        }>`SELECT fork_point FROM runs WHERE id = ${id}`;
        return [yield* hashesOf(runs, id), rows[0]?.fork_point] as const;
      }),
    );
    expect(commits).toEqual(["h1"]);
    expect(fork).toBe("fork");
  });

  test("the run's start is read with its commits, so a range attached later can be bounded by it", async () => {
    const found = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const id = yield* runs.recordHandRun({
          project: "p",
          task: "ts-1",
          slice: "s",
          kind: "codex",
          pool: "OpenAI",
          model: "m1",
          work: "build",
          outcome: "committed",
          startedAt: new Date("2026-12-12T10:00:00Z"),
          closedAt: new Date("2026-12-12T11:00:00Z"),
          rounds: 0,
          size: 2,
          reportAccurate: true,
          defects: [],
        });
        return yield* runs.commitsOfRun(id);
      }),
    );
    expect(Option.map(found, (run) => Option.getOrNull(run.startedAt))).toEqual(
      Option.some(new Date("2026-12-12T10:00:00Z")),
    );
  });

  test("a run opened under an alias is filed under the model's one name, and keeps the spelling", async () => {
    const rows = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const sql = yield* SqlClient;
        yield* sql`INSERT INTO pools (pool, harness, provider_default) VALUES ('Anthropic', 'claude', 'anthropic')`;
        yield* sql`INSERT INTO models (model, provider, pool, harness, limit_scope)
          VALUES ('sonnet', 'anthropic', 'Anthropic', 'claude', 'pool')`;
        yield* sql`INSERT INTO aliases (alias, model) VALUES ('sonnet-5.5', 'sonnet')`;
        const spelled = yield* runs.openRun(run({ model: "sonnet-5.5" }));
        const plain = yield* runs.openRun(run({ model: "sonnet", task: "ts-2" }));
        yield* runs.closeRun(spelled, { ending: "done" });
        yield* runs.closeRun(plain, { ending: "done" });
        return {
          stored: yield* sql<{ model: string; raw_model: string | null }>`
            SELECT model, raw_model FROM runs ORDER BY id`,
          summary: yield* sql<{ model: string; slices: number }>`
            SELECT model, slices FROM model_summary`,
        };
      }),
    );
    expect(rows.stored).toEqual([
      { model: "sonnet", raw_model: "sonnet-5.5" },
      { model: "sonnet", raw_model: null },
    ]);
    expect(rows.summary).toEqual([{ model: "sonnet", slices: 2 }]);
  });

  test("a run stored under an alias spelling still counts as the model it spells", async () => {
    const summary = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const sql = yield* SqlClient;
        const id = yield* runs.openRun(run({ model: "sonnet-5.5" }));
        yield* runs.closeRun(id, { ending: "done" });
        yield* sql`INSERT INTO pools (pool, harness, provider_default) VALUES ('Anthropic', 'claude', 'anthropic')`;
        yield* sql`INSERT INTO models (model, provider, pool, harness, limit_scope)
          VALUES ('sonnet', 'anthropic', 'Anthropic', 'claude', 'pool')`;
        yield* sql`INSERT INTO aliases (alias, model) VALUES ('sonnet-5.5', 'sonnet')`;
        return yield* sql<{
          model: string;
          slices: number;
        }>`SELECT model, slices FROM model_summary`;
      }),
    );
    expect(summary).toEqual([{ model: "sonnet", slices: 1 }]);
  });

  test("only author runs with a stored commit and no recorded range are left to seed", async () => {
    const unrecorded = await inRuns(
      Effect.gen(function* () {
        const runs = yield* Runs;
        const author = yield* runs.openRun(run());
        yield* runs.closeRun(author, { ending: "done", commit: "a1" });
        const review = yield* runs.openRun(run({ work: "review", node: "review", commit: "a1" }));
        yield* runs.closeRun(review, { ending: "approved" });
        return yield* runs.unrecordedCommits;
      }),
    );
    expect(unrecorded).toEqual([
      { run: 1, project: "p", commit: "a1", startedAt: expect.objectContaining({ _tag: "Some" }) },
    ]);
  });
});
