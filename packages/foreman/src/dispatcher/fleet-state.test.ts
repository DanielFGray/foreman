import { describe, expect, test } from "@effect/vitest";
import { DateTime } from "effect";
import type { DispatchFailure } from "./fleet-state.ts";
import { isBusy } from "./placement.ts";
import {
  decisionsOf,
  dispatchFailureDetail,
  FAILURE_CAP,
  FAILURE_CLEARED_LINE,
  FAILURE_LINE,
  failedTasks,
  failureDecisions,
  failureInLog,
  isFleetWork,
  isHeld,
  isUnread,
  landedColumn,
  nextFailure,
  ours,
  recoverable,
  reviewable,
  scopeRoster,
  waitStepOf,
  waiting,
} from "./fleet-state.ts";
import { authorRun, authoredOn, withRuns } from "../task-fixture.ts";
import { agentLog, type Item } from "../records.ts";
import type { AgentIdentity, Worker, WorkerState } from "../fleet.ts";
import type { Seat } from "../ladder.ts";
import {
  active,
  approvedTask,
  owned,
  PROJECT_PIPELINES,
  task,
  underReview,
  worker,
} from "./test-fixtures.ts";

describe("working", () => {
  // A hand-made claim has no rung or agent, so it does not represent active fleet work.
  test("counts a claim as the fleet's only when foreman authored it or holds a worker on it", () => {
    expect(isFleetWork(active(task("ts-1", [], "in_progress"), undefined))).toBe(false);
    expect(
      isFleetWork(active(authoredOn(task("ts-2", [], "in_progress"), "opus"), undefined)),
    ).toBe(true);
    expect(isFleetWork(active(task("ts-3", [], "in_progress"), worker("working", "ts-3")))).toBe(
      true,
    );
  });
});

describe("decisions", () => {
  test("surfaces an author or reviewer whose workspace is empty or gone", () => {
    const claimed = [active(authoredOn(task("ts-1", [], "in_progress"), "opencode"), undefined)];
    const reviewing = [active(underReview("ts-2"), worker("gone", "ts-2"))];

    const decisions = decisionsOf(claimed, reviewing, []);
    expect(decisions.map((decision) => decision.task.id)).toEqual(["ts-1", "ts-2"]);
  });

  // A claim made by hand or by another session is work in progress on that
  // session's own branch, which no foreman answer would continue.
  test("does not ask about a claim made outside foreman that no worker holds", () => {
    const claimed = [active(task("ts-1", [], "in_progress"), undefined)];
    expect(decisionsOf(claimed, [], [])).toEqual([]);
  });

  // A coordinator's hand-started agent is working the task, so the claim is
  // not an orphan.
  test("a hand-started agent that exited is not a vanished decision", () => {
    const claimed = [
      active(task("ts-1", [], "in_progress"), { ...worker("gone", "ts-1"), owner: "hand" }),
    ];
    expect(decisionsOf(claimed, [], [])).toEqual([]);
  });

  test("ignores a claimed or reviewing task that is still being worked", () => {
    const claimed = [
      active(authoredOn(task("ts-1", [], "in_progress"), "opencode"), worker("working", "ts-1")),
    ];
    const reviewing = [active(underReview("ts-2"), worker("working", "ts-2"))];

    expect(decisionsOf(claimed, reviewing, [])).toEqual([]);
  });

  test("surfaces a workspace whose task is in any other status", () => {
    // A failed spawn leaves the by-* label on while the task returns to the
    // queue; the status is what makes it residue rather than a vanished author.
    const ownedWorkspaces = [
      owned("ts-3", "open", []),
      owned("ts-4", "done", []),
      owned("ts-5", "canceled", []),
    ];

    const decisions = decisionsOf([], [], ownedWorkspaces);
    expect(decisions.map((decision) => decision.task.id)).toEqual(["ts-3", "ts-4", "ts-5"]);
  });

  // A role proves the claim happened and was given up, because dispatch labels
  // the pane only when it spawns. Settle sweeps those itself; a workspace with
  // no role is the one case foreman cannot prove is spent.
  test("asks only about residue it cannot prove is spent", () => {
    const ownedWorkspaces = [
      owned("ts-3", "open", [], ["author"]),
      owned("ts-4", "open", [], ["author", "review"], "claude"),
      owned("ts-5", "open", []),
    ];

    const decisions = decisionsOf([], [], ownedWorkspaces);
    expect(decisions.map((decision) => decision.task.id)).toEqual(["ts-5"]);
  });

  // The reviewer's pane closes the moment its verdict is written, so until the
  // checkout is clean the task has a review-by-* label and no worker — the
  // exact shape of a vanished reviewer. A held project would otherwise turn
  // every review it had passed into a question whose only answer is "wait".
  test("does not mistake a finished review waiting on a held project for a vanished one", () => {
    const approved = active(approvedTask("ts-2"), undefined);
    const reviewing = active(underReview("ts-4"), undefined);

    const decisions = decisionsOf([], [approved, reviewing], []);
    expect(decisions.map((decision) => decision.task.id)).toEqual(["ts-4"]);
  });

  test("keeps claimed and reviewing workspaces out of the orphaned kind", () => {
    const ownedWorkspaces = [
      owned("ts-1", "in_progress", []),
      owned("ts-2", "in_progress", [], [], "claude"),
    ];

    expect(decisionsOf([], [], ownedWorkspaces)).toEqual([]);
  });
});

describe("dispatch failures", () => {
  /** The tally map a reading holds for tasks that each failed with the given details in turn. */
  const tallies = (failures: Record<string, ReadonlyArray<string>>) =>
    new Map(
      Object.entries(failures).flatMap(([id, details]) => {
        const tally = details.reduce<DispatchFailure | undefined>(
          (prior, detail) => nextFailure(prior, detail).failure,
          undefined,
        );
        return tally === undefined ? [] : [[id, tally] as const];
      }),
    );

  test("counts the first failure as news and the second identical one as a decision", () => {
    const first = nextFailure(undefined, "open: already exists");
    expect(first.report).toBe("first");
    expect(first.failure).toEqual({ detail: "open: already exists", count: 1, tries: 1 });

    const second = nextFailure(first.failure, "open: already exists");
    expect(second.report).toBe("held");
    expect(second.failure).toEqual({ detail: "open: already exists", count: 2, tries: 2 });

    // Past the decision nothing changes to report.
    const third = nextFailure(second.failure, "open: already exists");
    expect(third.report).toBe("quiet");
    expect(third.failure.count).toBe(3);
  });

  test("a changed error restarts the identical count but not the run's tries", () => {
    const first = nextFailure(undefined, "open: already exists");
    const changed = nextFailure(first.failure, "spawn: already runs an author");

    expect(changed.report).toBe("first");
    expect(changed.failure).toEqual({
      detail: "spawn: already runs an author",
      count: 1,
      tries: 2,
    });
  });

  test("failures whose text differs every try are held at the cap", () => {
    const run = Array.from({ length: FAILURE_CAP }, (_, at) => `open: /tmp/wt-${at} exists`).reduce<
      ReadonlyArray<ReturnType<typeof nextFailure>>
    >((reports, detail) => [...reports, nextFailure(reports.at(-1)?.failure, detail)], []);

    expect(run.map(({ report }) => report)).toEqual([
      ...Array.from({ length: FAILURE_CAP - 1 }, () => "first"),
      "held",
    ]);
    expect(run.slice(0, -1).some(({ failure }) => isHeld(failure))).toBe(false);
    expect(run.at(-1)?.failure).toMatchObject({
      detail: `open: /tmp/wt-${FAILURE_CAP - 1} exists`,
    });
    expect(isHeld(run.at(-1)!.failure)).toBe(true);
  });

  test("failedTasks names only the tasks whose run of failures holds them", () => {
    const failures = tallies({
      "ts-1": ["open", "open"],
      "ts-2": ["spawn"],
      "ts-3": ["a", "b", "c"],
      "ts-4": ["a", "b"],
    });

    expect(failedTasks(failures).map(([task]) => task)).toEqual(["ts-1", "ts-3"]);
  });

  test("two failed opens of one task give it a decision row that carries the error", () => {
    const rows = failureDecisions(
      failedTasks(tallies({ "ts-1": ["open: already exists", "open: already exists"] })),
      new Map([["ts-1", task("ts-1", [], "open")]]),
    );

    expect(rows.map((row) => row.task.id)).toEqual(["ts-1"]);
    expect(rows[0]?.cause).toEqual({
      _tag: "DispatchFailed",
      detail: dispatchFailureDetail("open: already exists"),
    });
  });

  test("a failed task the store no longer answers for has no decision row", () => {
    expect(failureDecisions(failedTasks(tallies({ "ts-1": ["open", "open"] })), new Map())).toEqual(
      [],
    );
  });
});

describe("the failure tally in a task log", () => {
  const failed = (detail: string) => ({ message: FAILURE_LINE + detail });

  test("counts the identical failures at the end of the log", () => {
    expect(failureInLog([{ message: "filed" }, failed("open"), failed("open")])).toEqual({
      detail: "open",
      count: 2,
      tries: 2,
    });
  });

  test("a retry or a started dispatch ends the run; a different error restarts it", () => {
    expect(failureInLog([failed("open"), failed("open"), { message: FAILURE_CLEARED_LINE }])).toBe(
      undefined,
    );
    expect(
      failureInLog([
        failed("open"),
        failed("open"),
        {
          message: agentLog(
            "author",
            { name: "cheap", harness: "h" } as Seat,
            { model: "haiku" } as AgentIdentity,
          ),
        },
        failed("open"),
      ]),
    ).toEqual({ detail: "open", count: 1, tries: 1 });
    expect(failureInLog([failed("open"), failed("spawn")])).toEqual({
      detail: "spawn",
      count: 1,
      tries: 2,
    });
  });

  test("ordinary notes neither end nor extend the run", () => {
    const note = { message: "the cause is still there" };
    expect(failureInLog([failed("open"), note, failed("open")])).toEqual({
      detail: "open",
      count: 2,
      tries: 2,
    });
    expect(failureInLog([failed("open"), failed("open"), note])).toEqual({
      detail: "open",
      count: 2,
      tries: 2,
    });
  });
});

describe("work handed back for review", () => {
  test("sends a reviewer only at a branch that holds commits", () => {
    const written = active(authoredOn(task("ts-111111", []), "opencode"), undefined);
    const empty = active(authoredOn(task("ts-222222", []), "opencode"), undefined);
    const { review, unbacked } = reviewable(
      [written, empty],
      new Set(["ts-111111"]),
      PROJECT_PIPELINES,
    );

    expect(review.map(({ task }) => task.id)).toEqual(["ts-111111"]);
    expect(unbacked.map(({ task }) => task.id)).toEqual(["ts-222222"]);
  });

  test("reviews an empty branch whose author claims the trunk already satisfies it", () => {
    // The one ending that closes a task the backlog outlived. Read as
    // stopped, it returns to the queue and buys the same discovery again a
    // rung up, forever.
    const claimed = active(
      withRuns(authoredOn(task("ts-444444", []), "opencode"), [
        authorRun("opencode", { open: false, ending: "already-done" }),
      ]),
      undefined,
    );
    const { review, unbacked } = reviewable([claimed], new Set(), PROJECT_PIPELINES);

    expect(review.map(({ task }) => task.id)).toEqual(["ts-444444"]);
    expect(unbacked).toEqual([]);
  });

  test("reviews an empty branch whose task's deliverable is a research report", () => {
    // A research task's product is in its log, so its branch is legitimately
    // empty; read as unbacked it would be returned for having no commits.
    const report = active(authoredOn(task("ts-555555", ["research"]), "opencode"), undefined);
    const { review, unbacked } = reviewable([report], new Set(), PROJECT_PIPELINES);

    expect(review.map(({ task }) => task.id)).toEqual(["ts-555555"]);
    expect(unbacked).toEqual([]);
  });

  test("leaves work foreman did not author alone, committed or not", () => {
    // A task under review with no author run is not fleet work. Without a by-* label the
    // branch is not foreman's to review, land or return to its queue.
    const theirs = active(task("ts-333333", []), undefined);
    const { review, unbacked } = reviewable([theirs], new Set(["ts-333333"]), PROJECT_PIPELINES);

    expect(review).toEqual([]);
    expect(unbacked).toEqual([]);
  });
});

describe("scoping the roster to this daemon's checkouts", () => {
  const CHECKOUTS = new Set(["/checkout/foreman"]);
  const inRepo = (id: string, repository: string | undefined): Worker => ({
    ...worker("working", id),
    repository,
  });

  test("keeps only workspaces whose worktree is in a managed checkout", () => {
    const own = inRepo("ts-111111", "/checkout/foreman");
    const foreign = inRepo("ts-222222", "/checkout/elsewhere");

    expect(ours([own, foreign], CHECKOUTS)).toEqual([own]);
  });

  test("a foreign daemon's live workspace fills none of this daemon's slots", () => {
    // Two foremen against different configs are not competing for the same
    // slots, so a foreign workspace must not appear in the roster slots are
    // counted from — at --slots 1 it fills the only one and nothing dispatches.
    expect(ours([inRepo("ts-222222", "/checkout/elsewhere")], CHECKOUTS)).toEqual([]);
  });

  test("a workspace with no worktree belongs to nobody", () => {
    // Foreman never opens one, so a workspace in its label namespace without a
    // worktree was made by hand and has no checkout to be scoped by.
    expect(ours([inRepo("ts-333333", undefined)], CHECKOUTS)).toEqual([]);
  });

  test("scopes before the store is asked, so a deleted task is still classifiable", () => {
    // The task's project would answer this too, right up until the task is
    // deleted — which is exactly when a workspace needs to be told from residue.
    const own = inRepo("ts-444444", "/checkout/foreman");
    expect(ours([own], CHECKOUTS)).toEqual([own]);
    expect(scopeRoster([own], new Map()).workers).toEqual([]);
  });
});

describe("joining the scoped roster to the store", () => {
  test("drops a workspace whose task the store no longer has", () => {
    // It has no status to settle and no claim to release, and as residue it
    // must not eat a slot nothing will ever free. observe surfaces it as an
    // orphan instead.
    const { owned, workers } = scopeRoster([worker("blocked", "ts-333333")], new Map());

    expect(owned).toEqual([]);
    expect(workers).toEqual([]);
  });

  test("joins each kept workspace to its task with the role's state", () => {
    const reviewing = underReview("ts-444444");

    const { owned } = scopeRoster(
      [worker("working", reviewing.id)],
      new Map([[reviewing.id, reviewing]]),
    );

    expect(owned).toEqual([
      { task: reviewing, worker: worker("working", reviewing.id), kind: "claude" },
    ]);
  });
});

describe("unread branches", () => {
  const branch = (merged: boolean, status: string | undefined) => ({ merged, status });

  test("names only the branches that have fallen out of every mechanism", () => {
    // Finished, and yet the commits never reached the checkout: the landing
    // stopped part way, and nothing reaches a done task to finish it.
    expect(isUnread(branch(false, "done"))).toBe(true);
    // Somebody decided this work should not happen, and the commits outlived
    // the decision. Shown, but never recovered automatically.
    expect(isUnread(branch(false, "canceled"))).toBe(true);
    // The task was deleted outright, which is why git is asked and not the task store.
    expect(isUnread(branch(false, undefined))).toBe(true);
  });

  test("leaves alone every branch something still reaches", () => {
    // Back in the queue. Not abandoned — next in line, and the queue already
    // works oldest first. Dispatching a reviewer here reads a half-written
    // diff and takes the verdict on it.
    expect(isUnread(branch(false, "open"))).toBe(false);
    // A claim: worked, or vanished and therefore already a decision, and
    // reclaimed back to the queue once it goes stale.
    expect(isUnread(branch(false, "in_progress"))).toBe(false);
    // Merged, so the commits are in and the sweep takes the ref. An untouched
    // branch is merged by definition, so nothing empty reaches the column.
    expect(isUnread(branch(true, "done"))).toBe(false);
  });
});

describe("recovering an unread branch", () => {
  const row = (task: string, status: string | undefined, activity: Date | undefined) => ({
    project: "amux",
    branch: `foreman/${task}`,
    task,
    title: `Task ${task}`,
    status,
    activity,
  });

  test("recovers finished work whose landing never completed, and nothing else", () => {
    // Done says somebody meant to keep this, and unmerged commits behind it
    // mean a landing that stopped part way — foreman's own doing, so foreman
    // corrects it without asking.
    expect(recoverable(row("ts-1", "done", new Date()))).toBe(true);
    // A cancellation is a decision a person made. Reviewing it automatically
    // spends a rung relitigating that decision.
    expect(recoverable(row("ts-2", "canceled", new Date()))).toBe(false);
    // No id left to dispatch against.
    expect(recoverable(row("ts-3", undefined, undefined))).toBe(false);
  });

  test("orders by how long the work has waited, unreachable first", () => {
    const rows = [
      row("ts-new", "done", new Date("2026-08-16T00:00:00Z")),
      row("ts-old", "done", new Date("2026-08-10T00:00:00Z")),
      row("ts-gone", undefined, undefined),
    ].sort((first, second) => waiting(first) - waiting(second));

    // A branch whose task is gone has no activity to read and leads: it is the
    // one nothing recovers on its own, so it must not sit under the rows
    // foreman is already working off.
    expect(rows.map((entry) => entry.task)).toEqual(["ts-gone", "ts-old", "ts-new"]);
    // One per tick, oldest first: submitting this one is what makes the next
    // tick find a different oldest.
    expect(rows.find(recoverable)?.task).toBe("ts-old");
  });
});

describe("the landed column", () => {
  const at = (item: Item, when: Date): Item => ({ ...item, lastActivityAt: when });
  const now = DateTime.fromDateUnsafe(new Date("2026-08-21T12:00:00Z"));

  test("orders by when each task landed, newest first", () => {
    // The task store groups done tasks by project in config order. The column orders them by landing time.
    const landed = [
      at(task("ts-old", [], "done", 1, "other"), new Date("2026-08-19T09:00:00Z")),
      at(task("ts-new", [], "done"), new Date("2026-08-21T11:00:00Z")),
      at(task("ts-mid", [], "done", 1, "other"), new Date("2026-08-20T18:00:00Z")),
    ];

    expect(landedColumn(landed, now, 7).map((item) => item.id)).toEqual([
      "ts-new",
      "ts-mid",
      "ts-old",
    ]);
  });

  test("keeps only what landed inside the window", () => {
    const landed = [
      at(task("ts-stale", [], "done"), new Date("2026-08-13T00:00:00Z")),
      at(task("ts-fresh", [], "done"), new Date("2026-08-21T11:00:00Z")),
    ];

    expect(landedColumn(landed, now, 7).map((item) => item.id)).toEqual(["ts-fresh"]);
  });
});

describe("a pane whose run is over", () => {
  // opencode kept reporting `working` after its run finished, which held the
  // only slot and left the run open for good.
  const stuck = (id: string): Worker => ({
    ...worker("working", id),
    roles: new Map([["author", { state: "working" as const, since: undefined }]]),
  });

  test("does not hold a slot once its run named an exit", () => {
    const named = withRuns(task("ts-555555", []), [authorRun("opencode", { ending: "done" })]);

    const { workers, owned } = scopeRoster([stuck(named.id)], new Map([[named.id, named]]));

    expect(workers.filter(isBusy)).toEqual([]);
    expect(owned.map((entry) => entry.worker.state)).toEqual(["settled"]);
  });

  test("does not hold a slot once its run closed", () => {
    const closed = authoredOn(task("ts-666666", []), "opencode", true);

    const { workers } = scopeRoster([stuck(closed.id)], new Map([[closed.id, closed]]));

    expect(workers.filter(isBusy)).toEqual([]);
  });

  test("holds its slot while its run is open and unnamed", () => {
    const running = authoredOn(task("ts-777777", []), "opencode");

    const { workers } = scopeRoster([stuck(running.id)], new Map([[running.id, running]]));

    expect(workers.filter(isBusy).map((entry) => entry.task)).toEqual([running.id]);
  });
});

describe("what a wait on a task's agents does next", () => {
  const author = (state: WorkerState, owner: Worker["owner"] = "foreman"): Worker => ({
    ...worker(state),
    owner,
    roles: new Map([["author", { state, since: undefined }]]),
  });
  const writing = authoredOn(task("ts-123456", []), "opencode");

  test("an author whose turn ended with its run open and unnamed is still at work", () => {
    expect(waitStepOf(author("settled"), writing, undefined)).toBe("idle");
  });

  test("a working pane waits on its turn", () => {
    expect(waitStepOf(author("working"), writing, undefined)).toBe("turn");
  });

  test("an exit, a closed run, a block or a vanish ends the wait", () => {
    const named = withRuns(task("ts-123456", []), [authorRun("opencode", { ending: "done" })]);
    expect(waitStepOf(author("settled"), named, undefined)).toBe("done");
    const closed = authoredOn(task("ts-123456", []), "opencode", true);
    expect(waitStepOf(author("settled"), closed, undefined)).toBe("done");
    expect(waitStepOf(author("blocked"), writing, undefined)).toBe("done");
    expect(waitStepOf(author("gone"), writing, undefined)).toBe("done");
    expect(waitStepOf(undefined, writing, undefined)).toBe("done");
  });

  test("a correction turn sent after the author's run closed is waited on", () => {
    const closed = authoredOn(task("ts-123456", []), "opencode", true);
    expect(waitStepOf(author("working"), closed, "author")).toBe("turn");
  });

  test("a hand worker has no run, so its pane decides", () => {
    const claimed = task("ts-123456", []);
    expect(waitStepOf(author("working", "hand"), claimed, undefined)).toBe("turn");
    expect(waitStepOf(author("settled", "hand"), claimed, undefined)).toBe("done");
  });

  test("a role names the one agent waited on", () => {
    expect(waitStepOf(author("settled"), writing, "review")).toBe("done");
    expect(waitStepOf(author("settled"), writing, "author")).toBe("idle");
  });
});
