import { PROTECTION_VERDICT } from "./protected-hold.ts";
import { describe, expect, layer, test } from "@effect/vitest";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { type Run, Runs, Tasks } from "tasks";

import { Paths, resolve } from "./paths.ts";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";
import { TrackerError } from "./errors.ts";
import { agentLog, attemptsOf, type Item, walledBy } from "./records.ts";
import { authoredBy, reviewedBy, reviewerNamed, roundsOf, routedCommit } from "./lap.ts";
import type { Seats } from "./reviewers.ts";
import { newRunFor } from "./run-record.ts";
import { NO_WRITES, type RunEvent, stepOf, type StepRules } from "./run-step.ts";
import { authorRun, authoredOn, charged, reviewRun, stoppedRun, withRuns } from "./task-fixture.ts";
import { ScratchStore, spendsUnder } from "./scratch-store.ts";

const addTask = (title: string) =>
  run((_, tracker) => tracker.add({ project: "foreman", title, description: "", labels: [] }));

// ProjectTracker reads the policy file; a path with no file is the default, every project on tasks.
process.env["FOREMAN_POLICY"] = join(tmpdir(), "foreman-test-no-policy", "policy.json");

/** The run row a dispatch of `role` on `rung` opens for the task. */
const dispatchOf = (id: string, role: "author" | "review", rung: string, commit?: string) =>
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

/** One rung and no drawing: the rules the store tests below need. */
const RULES: StepRules = {
  ladder: [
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
  ],
  reviewers: [],
  attemptsPerLevel: 2,
  pipeline: undefined,
};

/** Writes the row `event` makes on the task as the store holds it, with no drawing. */
const record = (id: string, event: RunEvent) =>
  run((records) =>
    records
      .show(id)
      .pipe(
        Effect.flatMap((task) =>
          records.write({ id, project: "foreman" }, stepOf(task, event, RULES).row),
        ),
      ),
  );

/** Runs `f` against foreman's records and the tracker. */
const run = <A, E>(
  f: (records: Records["Service"], tracker: Tracker["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    return yield* f(yield* Records, yield* Tracker);
  });

/** Foreman's records, the tracker and the task store, over one connection to a scratch store. */
const recordsLayer = Records.layer.pipe(
  Layer.provideMerge(ScratchStore.connected),
  Layer.provide(Paths.layer.pipe(Layer.provideMerge(BunServices.layer))),
);

const item = (): Item => ({
  id: "ts-123456",
  title: "Test task",
  status: "in_progress",
  project: "foreman",
  type: "task",
  priority: 1,
  labels: [],
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(),
  closedAt: Option.none(),
  createdAt: new Date(),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
});

/** The task with these runs, oldest first. */
const tried = (...runs: ReadonlyArray<Run>): Item => withRuns(item(), runs);

describe("task attribution", () => {
  test("keeps author and current reviewer distinct", () => {
    const task = withRuns(
      authoredOn(item(), "opencode"),
      [reviewRun("claude", { ending: "approved", commit: "c1" })],
      "c1",
    );

    expect(authoredBy(task)).toBe("opencode");
    expect(reviewedBy(task)).toBe("claude");
    expect(reviewerNamed(task)).toBe(true);
    expect(routedCommit(task)).toBe("c1");
  });

  test("names the rung and the model the agent reported", () => {
    const rung = {
      name: "sol",
      harness: "opencode",
      model: "opencode/gpt-5.6-sol",
      spends: spendsUnder("opencode", "opencode/gpt-5.6-sol"),
      level: 0,
      enabled: true,
      author: true,
      unmetered: false,
    };
    expect(agentLog("author", rung, { kind: "opencode", model: "openai/gpt-5.6-sol" })).toBe(
      "foreman: author assigned to sol (openai/gpt-5.6-sol)",
    );
  });

  test("falls back to the model foreman asked for when none is reported", () => {
    const rung = {
      name: "sonnet",
      harness: "opencode",
      model: "opencode/claude-sonnet-5",
      spends: spendsUnder("opencode", "opencode/claude-sonnet-5"),
      level: 0,
      enabled: true,
      author: true,
      unmetered: false,
    };
    expect(agentLog("review", rung, { kind: "opencode", model: undefined })).toBe(
      "foreman: review assigned to sonnet (opencode/claude-sonnet-5)",
    );
  });

  test("names the harness for a rung that lets the harness choose", () => {
    const rung = {
      name: "claude",
      harness: "claude",
      level: 0,
      model: undefined,
      spends: spendsUnder("claude"),
      enabled: true,
      author: true,
      unmetered: false,
    };
    expect(agentLog("author", rung, { kind: "claude", model: undefined })).toBe(
      "foreman: author assigned to claude (claude)",
    );
  });
});

describe("stopped attempts on rungs", () => {
  test("reads zero for a rung that was never tried", () => {
    expect(attemptsOf(item(), ["deepseek"])).toBe(0);
    expect(attemptsOf(authoredOn(item(), "opencode"), ["deepseek"])).toBe(0);
  });

  test("counts the rung's author runs that stopped or vanished", () => {
    expect(attemptsOf(tried(stoppedRun("deepseek")), ["deepseek"])).toBe(1);
    expect(
      attemptsOf(tried(stoppedRun("deepseek"), stoppedRun("deepseek", "vanished")), ["deepseek"]),
    ).toBe(2);
  });

  test("ignores the runs of a rung the task left", () => {
    // The count follows its rung, so a task pinned elsewhere starts fresh and
    // a climb-away clears nothing it might meet again.
    const deepseek = [stoppedRun("deepseek"), stoppedRun("deepseek")];
    expect(attemptsOf(tried(...deepseek), ["sol"])).toBe(0);
    expect(attemptsOf(tried(...deepseek, stoppedRun("sol")), ["sol"])).toBe(1);
  });

  test("counts only the runs after the rung's newest charge, forgiven or not", () => {
    const runs = [stoppedRun("deepseek"), stoppedRun("deepseek"), stoppedRun("deepseek")];
    const spent = runs[1]!;
    const charge = charged("deepseek", spent.id);
    expect(attemptsOf({ ...tried(...runs), charges: [charge] }, ["deepseek"])).toBe(1);
    expect(
      attemptsOf({ ...tried(...runs), charges: [{ ...charge, forgiven: true }] }, ["deepseek"]),
    ).toBe(1);
    // Another rung's charge ends nothing on this one.
    expect(
      attemptsOf({ ...tried(...runs), charges: [charged("sol", spent.id)] }, ["deepseek"]),
    ).toBe(3);
  });

  test("counts the stops of every named rung, and a charge on any of them ends the count", () => {
    const first = stoppedRun("one");
    const two = stoppedRun("two");
    const runs = [first, two, stoppedRun("one")];
    expect(attemptsOf(tried(...runs), ["one", "two"])).toBe(3);
    expect(
      attemptsOf({ ...tried(...runs), charges: [charged("two", two.id)] }, ["one", "two"]),
    ).toBe(1);
  });

  test("keeps two rungs whose names share a prefix apart", () => {
    const flash = [stoppedRun("deepseek-flash"), stoppedRun("deepseek-flash")];
    expect(attemptsOf(tried(...flash), ["deepseek"])).toBe(0);
    expect(attemptsOf(tried(...flash), ["deepseek-flash"])).toBe(2);
  });

  test("ignores runs that named an exit, were released, hit a wall, are open, or reviewed", () => {
    const runs = [
      authorRun("deepseek", { open: false, ending: "done" }),
      authorRun("deepseek", { open: false, ending: "released" }),
      authorRun("deepseek", { open: false, ending: "walled" }),
      authorRun("deepseek"),
      reviewRun("deepseek", { open: false, ending: "stopped" }),
    ];
    expect(attemptsOf(tried(...runs), ["deepseek"])).toBe(0);
  });
});

describe("a stop at a level of peers", () => {
  /** Two peers at one level, under a level above. */
  const PEERS: StepRules = {
    ladder: [
      {
        name: "one",
        harness: "test",
        level: 1,
        model: undefined,
        spends: spendsUnder("test"),
        enabled: true,
        author: true,
        unmetered: false,
      },
      {
        name: "two",
        harness: "test",
        level: 1,
        model: undefined,
        spends: spendsUnder("test"),
        enabled: true,
        author: true,
        unmetered: false,
      },
      {
        name: "high",
        harness: "test",
        level: 2,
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
  };
  const stopped: RunEvent = { _tag: "Stopped", ending: "stopped" };

  test("counts the peers' stops together, so the level is spent across them", () => {
    const task = tried(stoppedRun("one"), authorRun("two"));
    const step = stepOf(task, stopped, PEERS);

    expect(step.attempt).toEqual({ rung: "two", count: 2 });
    expect(step.climb?.failed).toBe("two");
  });

  test("retries the level while it has attempts left", () => {
    const step = stepOf(tried(authorRun("two")), stopped, PEERS);

    expect(step.attempt).toEqual({ rung: "two", count: 1 });
    expect(step.climb).toBeUndefined();
  });
});

layer(recordsLayer, { excludeTestServices: true })("Records against a scratch store", (it) => {
  it.effect("a protected decision claims and clears exactly the park it answers", () =>
    Effect.gen(function* () {
      const id = yield* addTask("Protected landing");
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* record(id, { _tag: "ProtectedHeld", reason: "first hold" });
      const approve = (expectedPark: string) =>
        record(id, {
          _tag: "ProtectedDecided",
          decision: "approve",
          expectedPark,
          verdict: {
            project: "foreman",
            task: id,
            slice: "Protected landing",
            node: PROTECTION_VERDICT,
            ending: "released",
            commit: "c1",
            notes: "fingerprint",
          },
        });

      expect((yield* Effect.flip(approve("stale hold"))).message).toMatch("the park changed");
      const held = yield* run((records) => records.show(id));
      expect(held.status).toBe("open");
      expect(held.parked).toBe("first hold");

      yield* approve("first hold");
      const approved = yield* run((records) => records.show(id));
      expect(approved.status).toBe("in_progress");
      expect(approved.parked).toBeUndefined();
      expect(approved.runs.at(-1)).toMatchObject({
        commit: Option.some("c1"),
        notes: Option.some("fingerprint"),
      });
    }),
  );

  it.effect("the tracker reads the policy file from the Paths service, not the environment", () =>
    Effect.gen(function* () {
      const folder = dirname((yield* ScratchStore).file);
      const injected = join(folder, "injected-policy.json");
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const saved = process.env["FOREMAN_POLICY"];
          process.env["FOREMAN_POLICY"] = join(folder, "environment-policy.json");
          return saved;
        }),
        (saved) =>
          Effect.sync(() => {
            if (saved === undefined) delete process.env["FOREMAN_POLICY"];
            else process.env["FOREMAN_POLICY"] = saved;
          }),
      );
      yield* Effect.promise(() =>
        writeFile(injected, JSON.stringify(setProjectTracker(DEFAULT_POLICY, "foreman", "linear"))),
      );
      const paths = Layer.succeed(Paths, { ...resolve(), policy: injected });
      // Records over the same store, with the tracker reading the injected policy path.
      const result = yield* run((_records, tracker) =>
        tracker.ready("foreman").pipe(
          Effect.match({
            onFailure: (error) => error.detail,
            onSuccess: () => "tasks",
          }),
        ),
      ).pipe(
        // Fresh: the suite has already built Records over the default Paths,
        // and a shared build would hand this test that one.
        Effect.provide(
          Layer.fresh(
            Records.layer.pipe(Layer.provide(paths.pipe(Layer.provideMerge(BunServices.layer)))),
          ),
        ),
      );
      expect(result).toContain("no Linear team and project");
    }),
  );

  it.effect("a returned review starts its next author without reopening the task", () =>
    Effect.gen(function* () {
      const id = yield* addTask("review cycle");
      yield* run((_, tracker) => tracker.claim(id));
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* run((_, tracker) => tracker.claim(id));
      yield* record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });
      yield* record(id, {
        _tag: "ExitNamed",
        exit: "returned",
        commit: "c1",
        notes: Option.none(),
      });
      yield* run((records) => records.endRuns(id, { review: "stopped" }));

      expect((yield* run((records) => records.show(id))).status).toBe("in_progress");
      yield* run((_, tracker) => tracker.claim(id));
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "dear") });
      const after = yield* run((records) => records.show(id));
      expect(after.status).toBe("in_progress");
      expect(after.runs.map((run) => [run.role, Option.getOrUndefined(run.ending)])).toEqual([
        ["author", "done"],
        ["review", "returned"],
        ["author", undefined],
      ]);
    }),
  );

  // A reviewer can approve and then return the work in one turn. Releasing the
  // task closes the review run, so no open run outlives the review that
  // opened it and the requeued task is not read as still under review.
  it.effect("release closes the review run and requeues the task", () =>
    Effect.gen(function* () {
      const id = yield* addTask("returned approval");
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* run((_, tracker) => tracker.claim(id));
      yield* record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });

      yield* run((records) => records.release(id));
      const after = yield* run((records) => records.show(id));

      expect(after.status).toBe("open");
      expect(after.runs.map((r) => [r.role, r.open, Option.getOrUndefined(r.ending)])).toEqual([
        ["author", false, "done"],
        ["review", false, "released"],
      ]);
    }),
  );

  // A retried review replaces a reviewer that vanished, so the lap holds one open review run.
  it.effect("assigning a reviewer ends the review run it replaces as released", () =>
    Effect.gen(function* () {
      const id = yield* addTask("vanished reviewer");
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* run((_, tracker) => tracker.claim(id));
      yield* record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "cheap", "c1") });
      yield* record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });

      const after = yield* run((records) => records.show(id));
      expect(
        after.runs.map((r) => [
          r.role,
          Option.getOrUndefined(r.rung),
          r.open,
          Option.getOrUndefined(r.ending),
        ]),
      ).toEqual([
        ["author", "cheap", false, "done"],
        ["review", "cheap", false, "released"],
        ["review", "dear", true, undefined],
      ]);
    }),
  );

  // One status the schema does not name fails the decode of the whole list,
  // which drops every epic's progress for that project.
  it.effect("reads an epic's children whatever status they were filed at", () =>
    Effect.gen(function* () {
      const epic = yield* Effect.gen(function* () {
        const tasks = yield* Tasks;
        const project = "foreman";
        const parent = yield* tasks.add({ project, title: "epic", type: "epic" });
        for (const status of ["proposed", "draft", "open"] as const) {
          yield* tasks.add({ project, title: status, parent, status });
        }
        return parent;
      });

      const children = yield* run((records) => records.children(epic));

      expect(children.map((child) => child.status).sort()).toEqual(["draft", "open", "proposed"]);
    }),
  );

  it.effect(
    "epicsOver reads only the epics a task sits under, with each child's id and status",
    () =>
      Effect.gen(function* () {
        const { driven, other } = yield* Effect.gen(function* () {
          const tasks = yield* Tasks;
          const project = "foreman";
          const driven = yield* tasks.add({ project, title: "driven epic", type: "epic" });
          const other = yield* tasks.add({ project, title: "other epic", type: "epic" });
          for (const parent of [driven, other]) {
            const working = yield* tasks.add({ project, title: "working", parent });
            yield* tasks.send(working, "start");
          }
          const done = yield* tasks.add({ project, title: "done", parent: driven });
          yield* tasks.send(done, "start");
          yield* tasks.send(done, "done");
          return { driven, other };
        });

        const epics = yield* run((records) => records.epicsOver([{ parent: Option.some(driven) }]));

        expect(epics.map(({ epic }) => epic.id)).toEqual([driven]);
        expect(epics.map(({ epic }) => epic.id)).not.toContain(other);
        expect(epics[0]?.children.map((child) => child.status).sort()).toEqual([
          "done",
          "in_progress",
        ]);
      }),
  );

  // The `rounds` column is the statistic the model views average. It counts
  // against the author who received the round, so the next author's trial row
  // must not inherit it. The round limit reads correction runs, not this column.
  it.effect(
    "counts correction rounds on the author run, even after its handoff, and a new author starts at none",
    () =>
      Effect.gen(function* () {
        const id = yield* addTask("round");
        yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });

        expect(yield* run((records) => records.countRound(id))).toBe(1);
        yield* run((_, tracker) => tracker.claim(id));
        yield* record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });
        expect(yield* run((records) => records.countRound(id))).toBe(2);
        const counted = yield* run((records) => records.show(id));
        expect(counted.runs.find((candidate) => candidate.role === "author")?.rounds).toEqual(
          Option.some(2),
        );
        yield* run((records) => records.release(id));
        yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });

        const after = yield* run((records) => records.show(id));
        expect(roundsOf(after)).toBe(0);
        expect(after.runs.at(-1)?.rounds).toEqual(Option.none());
        expect(after.labels).toEqual([]);
        expect(after.charges).toEqual([]);
        expect(after.parked).toBeUndefined();
        expect(after.runs.at(-1)).toMatchObject({
          role: "author",
          rung: Option.some("cheap"),
          open: true,
        });
      }),
  );

  it.effect("names the operation a store failure came from", () =>
    Effect.gen(function* () {
      const error = yield* run((records) =>
        Effect.flip(
          records.write(
            { id: "ts-does-not-exist", project: "foreman" },
            stepOf(item(), { _tag: "Landed" }, RULES).row,
          ),
        ),
      );

      expect(error.command).toBe("done ts-does-not-exist");
      expect(error.detail).toContain("not found");
    }),
  );

  it.effect("claims a done task with an unread branch back into the pipeline", () =>
    Effect.gen(function* () {
      const id = yield* addTask("unread branch");
      yield* run((_, tracker) => tracker.complete(id));

      yield* run((_, tracker) => tracker.claim(id));
      const after = yield* run((records) => records.show(id));

      expect(after.status).toBe("in_progress");
    }),
  );

  // The records and the tracker share one connection, so a failed exit write
  // takes the status move in its transaction back with it.
  it.effect("a failed exit write leaves the status untouched", () =>
    Effect.gen(function* () {
      const id = yield* run((_, tracker) =>
        tracker.add({ project: "foreman", title: "no open run", description: "", labels: [] }),
      );
      yield* run((_, tracker) => tracker.claim(id));

      const refused = yield* run((records) =>
        Effect.flip(
          records.write(
            { id, project: "foreman" },
            {
              ...NO_WRITES,
              exit: { run: undefined, ending: "returned", commit: "c1", notes: Option.none() },
              move: "reopen",
            },
          ),
        ),
      );
      const after = yield* run((records) => records.show(id));

      expect(refused.detail).toContain("no open run");
      expect(after.status).toBe("in_progress");
      expect(after.runs).toEqual([]);
    }),
  );

  it.effect(
    "a note from a run lands while the run holds its task, and leaves an audit line once it is taken",
    () =>
      Effect.gen(function* () {
        const id = yield* addTask("fenced note");
        yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
        const author = (yield* run((records) => records.show(id))).runs[0]!.id;

        const held = yield* run((records) => records.logFromRun(id, author, "found the cause"));
        yield* run((records) => records.release(id));
        const taken = yield* run((records) => records.logFromRun(id, author, "still working"));
        const detail = yield* run((records) => records.detail(id));
        const logs = Option.getOrThrow(detail).logs.map((entry) => entry.message);

        const line = `foreman: ignored the log note from run ${author}: it ended released`;
        expect([held, taken]).toEqual([undefined, line]);
        expect(logs).toContain("found the cause");
        expect(logs).toContain(line);
        expect(logs).not.toContain("still working");
      }),
  );

  it.effect("a round that never started takes its run back, and the task keeps its claim", () =>
    Effect.gen(function* () {
      const id = yield* addTask("round did not start");
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* run((records) => records.endRuns(id, { author: "done" }));
      yield* record(id, {
        _tag: "RoundStarted",
        run: { ...dispatchOf(id, "author", "cheap"), work: "correction" },
        takesReviewSlot: false,
      });
      yield* run((records) => records.abandonRound({ id, project: "foreman" }));

      const task = yield* run((records) => records.show(id));
      expect(task.status).toBe("in_progress");
      expect(task.runs.map((entry) => [entry.work, entry.open])).toEqual([["build", false]]);
    }),
  );

  it.effect(
    "a replacement that never started leaves the vanished run closed and the task queued",
    () =>
      Effect.gen(function* () {
        const id = yield* addTask("replacement did not start");
        yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
        yield* record(id, { _tag: "AuthorReplaced", run: dispatchOf(id, "author", "cheap") });
        yield* run((records) => records.abandon({ id, project: "foreman" }, "author"));

        const task = yield* run((records) => records.show(id));
        const feed = (yield* run((records) => records.newestEvents(1000))).filter(
          (event) => event.task === id,
        );
        expect(task.status).toBe("open");
        expect(task.runs.map((entry) => [entry.open, entry.ending])).toEqual([
          [false, Option.some("vanished")],
        ]);
        expect(feed.map((event) => [event.kind, event.text])).toEqual([
          ["dispatched", "to cheap at author"],
          ["dispatched", "to cheap at author"],
          ["returned", "its author did not start"],
        ]);
      }),
  );

  it.effect("an author that never started is returned in the feed, after its dispatch", () =>
    Effect.gen(function* () {
      const id = yield* run((_, tracker) =>
        tracker.add({ project: "foreman", title: "did not start", description: "", labels: [] }),
      );
      yield* record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
      yield* run((records) => records.abandon({ id, project: "foreman" }, "author"));

      const task = yield* run((records) => records.show(id));
      const feed = (yield* run((records) => records.newestEvents(1000))).filter(
        (event) => event.task === id,
      );
      expect(task.status).toBe("open");
      expect(task.runs).toEqual([]);
      expect(feed.map((event) => [event.kind, event.text])).toEqual([
        ["dispatched", "to cheap at author"],
        ["returned", "its author did not start"],
      ]);
    }),
  );
});

describe("parked tasks off the queue", () => {
  const parks = {
    "ts-open01": { status: "open" },
    "acme#7": { status: "blocked" },
    "acme#8": { status: "unreadable" },
    "ts-done01": { status: "done" },
    "ts-gone01": { status: "missing" },
  } as const;
  // `lookup` answers for each park; `list` only builds the claims read beside it.
  const tracker = {
    list: () => Effect.succeed([]),
    lookup: (id: string) => {
      const status = parks[id as keyof typeof parks]?.status ?? "missing";
      if (status === "unreadable") {
        return Effect.fail(
          new TrackerError({ command: `show ${id}`, detail: "tracker unreachable" }),
        );
      }
      return Effect.succeed(
        status === "missing" ? Option.none() : Option.some({ ...item(), id, status }),
      );
    },
  } as unknown as Tracker["Service"];
  const parkedLayer = Layer.effect(Records, Records.make).pipe(
    Layer.provideMerge(Runs.layerSql.pipe(Layer.provideMerge(Tasks.layerSql))),
    Layer.provide(Layer.succeed(Tracker, tracker)),
    Layer.provideMerge(Layer.fresh(ScratchStore.connected)),
  );

  layer(parkedLayer, { excludeTestServices: true })("over the real store", (it) => {
    it.effect(
      "reads an open or remotely blocked parked task with its park, and leaves out one its tracker will not read",
      () =>
        Effect.gen(function* () {
          const runs = yield* Runs;
          for (const id of Object.keys(parks)) yield* runs.park(id, `waits: ${id}`);
          expect([...(yield* runs.parkedTasks)].sort()).toEqual(Object.keys(parks).sort());

          const found = yield* (yield* Records).parkedOpen;
          expect(found.map((task) => [task.id, task.status, task.parked]).sort()).toEqual([
            ["acme#7", "blocked", "waits: acme#7"],
            ["ts-open01", "open", "waits: ts-open01"],
          ]);
        }),
    );
  });
});

describe("usage walls", () => {
  const seats: Seats = {
    ladder: [
      {
        name: "free",
        harness: "opencode",
        level: 0,
        model: "opencode/free",
        spends: spendsUnder("opencode", "opencode/free"),
        enabled: true,
        author: true,
        unmetered: false,
      },
      {
        name: "dear",
        harness: "claude",
        level: 1,
        model: undefined,
        spends: spendsUnder("claude"),
        enabled: true,
        author: true,
        unmetered: false,
      },
    ],
    // A reviewer with a rung's name, on an account of its own.
    reviewers: [
      {
        name: "free",
        harness: "codex",
        model: "gpt-6.1-sol",
        spends: spendsUnder("codex", "gpt-6.1-sol"),
        thinking: "low",
        unmetered: false,
      },
    ],
  };

  test("a walled run names its rung's account until the task lands", () => {
    const walled = authorRun("free", { open: false, ending: "walled" });
    expect(walledBy({ runs: [walled] }, seats)).toEqual([
      { _tag: "Account", account: "opencode zen" },
    ]);
    const landed = authorRun("dear", { open: false, ending: "done", landed: true });
    expect(walledBy({ runs: [walled, landed] }, seats)).toEqual([]);
    expect(walledBy({ runs: [landed, { ...walled, id: landed.id + 1 }] }, seats)).toEqual([
      { _tag: "Account", account: "opencode zen" },
    ]);
  });

  test("a walled promotional run names its workspace pool", () => {
    const freeSeats: Seats = {
      ...seats,
      ladder: seats.ladder.map((seat) =>
        seat.name === "free" ? { ...seat, unmetered: true } : seat,
      ),
    };
    const walled = authorRun("free", { open: false, ending: "walled" });

    expect(walledBy({ runs: [walled] }, freeSeats)).toEqual([
      { _tag: "Workspace", account: "opencode zen" },
    ]);
  });

  test("a walled review run names its reviewer's account, not a rung's", () => {
    const walled = reviewRun("free", { open: false, ending: "walled" });
    expect(walledBy({ runs: [walled] }, seats)).toEqual([
      { _tag: "Account", account: "openai subscription" },
    ]);
  });
});
