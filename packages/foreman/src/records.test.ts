import { PROTECTION_VERDICT } from "./protected-hold.ts";
import { afterAll, describe, expect, test } from "@effect/vitest";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { type Run, Tasks } from "tasks";
import { PathsError } from "./errors.ts";
import { Paths, resolve } from "./paths.ts";
import { DEFAULT_POLICY, setProjectTracker } from "./policy.ts";
import { Records } from "./records.ts";
import { Tracker } from "./tracker.ts";
import { agentLog, attemptsOf, type Item, walledBy } from "./records.ts";
import { authoredBy, reviewedBy, reviewerNamed, roundsOf, routedCommit } from "./lap.ts";
import type { Seats } from "./reviewers.ts";
import { newRunFor } from "./run-record.ts";
import { NO_WRITES, type RunEvent, stepOf, type StepRules } from "./run-step.ts";
import { authorRun, authoredOn, charged, reviewRun, stoppedRun, withRuns } from "./task-fixture.ts";
import { scratchStore, spendsUnder } from "./scratch-store.ts";

const store = scratchStore();
afterAll(store.cleanup);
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

/** Runs `f` against foreman's records and the tracker, over one store connection. */
const run = <A, E>(
  f: (records: Records["Service"], tracker: Tracker["Service"]) => Effect.Effect<A, E>,
  paths: Layer.Layer<Paths, PathsError> = Paths.layer,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* f(yield* Records, yield* Tracker);
    }).pipe(
      Effect.provide(
        Records.layer.pipe(
          Layer.provide(
            Layer.mergeAll(store.layer, paths.pipe(Layer.provideMerge(BunServices.layer))),
          ),
        ),
      ),
    ),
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

describe("Records against a scratch store", () => {
  test("a protected decision claims and clears exactly the park it answers", async () => {
    const id = await addTask("Protected landing");
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
    await record(id, { _tag: "ProtectedHeld", reason: "first hold" });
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

    await expect(approve("stale hold")).rejects.toThrow("the park changed");
    const held = await run((records) => records.show(id));
    expect(held.status).toBe("open");
    expect(held.parked).toBe("first hold");

    await approve("first hold");
    const approved = await run((records) => records.show(id));
    expect(approved.status).toBe("in_progress");
    expect(approved.parked).toBeUndefined();
    expect(approved.runs.at(-1)).toMatchObject({
      commit: Option.some("c1"),
      notes: Option.some("fingerprint"),
    });
  });

  test("the tracker reads the policy file from the Paths service, not the environment", async () => {
    const injected = join(dirname(store.file), "injected-policy.json");
    const saved = process.env["FOREMAN_POLICY"];
    process.env["FOREMAN_POLICY"] = join(dirname(store.file), "environment-policy.json");
    try {
      await writeFile(
        injected,
        JSON.stringify(setProjectTracker(DEFAULT_POLICY, "foreman", "linear")),
      );
      const paths = Layer.succeed(Paths, { ...resolve(), policy: injected });
      const result = await run(
        (_records, tracker) =>
          tracker.ready("foreman").pipe(
            Effect.match({
              onFailure: (error) => error.detail,
              onSuccess: () => "tasks",
            }),
          ),
        paths,
      );
      expect(result).toContain("no Linear team and project");
    } finally {
      if (saved === undefined) delete process.env["FOREMAN_POLICY"];
      else process.env["FOREMAN_POLICY"] = saved;
    }
  });

  test("a returned review starts its next author without reopening the task", async () => {
    const id = await addTask("review cycle");
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });
    await record(id, { _tag: "ExitNamed", exit: "returned", commit: "c1", notes: Option.none() });
    await run((records) => records.endRuns(id, { review: "stopped" }));

    expect((await run((records) => records.show(id))).status).toBe("in_progress");
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "dear") });
    const after = await run((records) => records.show(id));
    expect(after.status).toBe("in_progress");
    expect(after.runs.map((run) => [run.role, Option.getOrUndefined(run.ending)])).toEqual([
      ["author", "done"],
      ["review", "returned"],
      ["author", undefined],
    ]);
  });

  // A reviewer can approve and then return the work in one turn. Releasing the
  // task closes the review run, so no open run outlives the review that
  // opened it and the requeued task is not read as still under review.
  test("release closes the review run and requeues the task", async () => {
    const id = await addTask("returned approval");
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });

    await run((records) => records.release(id));
    const after = await run((records) => records.show(id));

    expect(after.status).toBe("open");
    expect(after.runs.map((r) => [r.role, r.open, Option.getOrUndefined(r.ending)])).toEqual([
      ["author", false, "done"],
      ["review", false, "released"],
    ]);
  });

  // A retried review replaces a reviewer that vanished, so the lap holds one open review run.
  test("assigning a reviewer ends the review run it replaces as released", async () => {
    const id = await addTask("vanished reviewer");
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "cheap", "c1") });
    await record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });

    const after = await run((records) => records.show(id));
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
  });

  // One status the schema does not name fails the decode of the whole list,
  // which drops every epic's progress for that project.
  test("reads an epic's children whatever status they were filed at", async () => {
    const epic = await Effect.runPromise(
      Effect.gen(function* () {
        const tasks = yield* Tasks;
        const project = "foreman";
        const parent = yield* tasks.add({ project, title: "epic", type: "epic" });
        for (const status of ["proposed", "draft", "open"] as const) {
          yield* tasks.add({ project, title: status, parent, status });
        }
        return parent;
      }).pipe(Effect.provide(Tasks.layerAt(store.file))),
    );

    const children = await run((records) => records.children(epic));

    expect(children.map((child) => child.status).sort()).toEqual(["draft", "open", "proposed"]);
  });

  test("epicsOver reads only the epics a task sits under, with each child's id and status", async () => {
    const { driven, other } = await Effect.runPromise(
      Effect.gen(function* () {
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
      }).pipe(Effect.provide(Tasks.layerAt(store.file))),
    );

    const epics = await run((records) => records.epicsOver([{ parent: Option.some(driven) }]));

    expect(epics.map(({ epic }) => epic.id)).toEqual([driven]);
    expect(epics.map(({ epic }) => epic.id)).not.toContain(other);
    expect(epics[0]?.children.map((child) => child.status).sort()).toEqual(["done", "in_progress"]);
  });

  // The `rounds` column is the statistic the model views average. It counts
  // against the author who received the round, so the next author's trial row
  // must not inherit it. The round limit reads correction runs, not this column.
  test("counts correction rounds on the author run, even after its handoff, and a new author starts at none", async () => {
    const id = await addTask("round");
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });

    expect(await run((records) => records.countRound(id))).toBe(1);
    await run((_, tracker) => tracker.claim(id));
    await record(id, { _tag: "ReviewStarted", run: dispatchOf(id, "review", "dear", "c1") });
    expect(await run((records) => records.countRound(id))).toBe(2);
    const counted = await run((records) => records.show(id));
    expect(counted.runs.find((candidate) => candidate.role === "author")?.rounds).toEqual(
      Option.some(2),
    );
    await run((records) => records.release(id));
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });

    const after = await run((records) => records.show(id));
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
  });

  test("names the operation a store failure came from", async () => {
    const error = await run((records) =>
      Effect.flip(
        records.write(
          { id: "ts-does-not-exist", project: "foreman" },
          stepOf(item(), { _tag: "Landed" }, RULES).row,
        ),
      ),
    );

    expect(error.command).toBe("done ts-does-not-exist");
    expect(error.detail).toContain("not found");
  });

  test("claims a done task with an unread branch back into the pipeline", async () => {
    const id = await addTask("unread branch");
    await run((_, tracker) => tracker.complete(id));

    await run((_, tracker) => tracker.claim(id));
    const after = await run((records) => records.show(id));

    expect(after.status).toBe("in_progress");
  });

  // The records and the tracker share one connection, so a failed exit write
  // takes the status move in its transaction back with it.
  test("a failed exit write leaves the status untouched", async () => {
    const id = await run((_, tracker) =>
      tracker.add({ project: "foreman", title: "no open run", description: "", labels: [] }),
    );
    await run((_, tracker) => tracker.claim(id));

    const refused = await run((records) =>
      Effect.flip(
        records.write(
          { id, project: "foreman" },
          {
            ...NO_WRITES,
            exit: { ending: "returned", commit: "c1", notes: Option.none() },
            move: "reopen",
          },
        ),
      ),
    );
    const after = await run((records) => records.show(id));

    expect(refused.detail).toContain("no open run");
    expect(after.status).toBe("in_progress");
    expect(after.runs).toEqual([]);
  });

  test("an author that never started is returned in the feed, after its dispatch", async () => {
    const id = await run((_, tracker) =>
      tracker.add({ project: "foreman", title: "did not start", description: "", labels: [] }),
    );
    await record(id, { _tag: "AuthorStarted", run: dispatchOf(id, "author", "cheap") });
    await run((records) => records.abandon({ id, project: "foreman" }, "author"));

    const task = await run((records) => records.show(id));
    const feed = (await run((records) => records.newestEvents(1000))).filter(
      (event) => event.task === id,
    );
    expect(task.status).toBe("open");
    expect(task.runs).toEqual([]);
    expect(feed.map((event) => [event.kind, event.text])).toEqual([
      ["dispatched", "to cheap at author"],
      ["returned", "its author did not start"],
    ]);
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
