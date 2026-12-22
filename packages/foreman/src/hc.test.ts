import { describe, expect, test } from "@effect/vitest";
import { Schema as S } from "effect";
import { placementOf, resolveOpen, stateOf, Terminal, WaitReply, workersOf } from "./hc.ts";

const terminal = (
  overrides: Partial<Terminal> & { labels?: Record<string, string> },
): Terminal => ({
  address: "t1",
  cwd: "/state/worktrees/proj/ts-1",
  state: "live",
  created_ms: 1,
  status: { state: "working" },
  ...overrides,
  labels: {
    "fm.fleet": "foreman",
    "fm.task": "ts-1",
    "fm.role": "author",
    "fm.repo": "/build/proj",
    ...overrides.labels,
  },
});

describe("a status record", () => {
  test("decodes every field hc's status carries onto the pane's report", () => {
    // Captured from `terminal.list`, with the words replaced by placeholders.
    const decoded = S.decodeSync(Terminal)({
      address: "t1",
      cwd: "/state/worktrees/proj/ts-1",
      state: "live",
      created_ms: 1,
      labels: {
        "fm.fleet": "foreman",
        "fm.task": "ts-1",
        "fm.role": "author",
        "fm.repo": "/build/proj",
      },
      status: {
        app: "opencode",
        state: "blocked",
        kind: "question",
        title: "A session title",
        msg: "Which file?",
        progress: 40,
      },
      status_ms: 2,
    });
    const [worker] = workersOf([decoded]);
    expect(worker?.roles.get("author")).toEqual({
      address: "t1",
      state: "blocked",
      since: 2,
      report: {
        app: "opencode",
        kind: "question",
        title: "A session title",
        message: "Which file?",
        progress: 40,
      },
    });
  });
});

describe("stateOf", () => {
  test("reads a live agent that has not reported yet as working", () => {
    // Reading it as settled would let a second agent into the worktree
    // before the first has started.
    expect(stateOf(terminal({ status: null }))).toBe("working");
  });

  test("reads the agent's own report", () => {
    expect(stateOf(terminal({ status: { state: "blocked" } }))).toBe("blocked");
    expect(stateOf(terminal({ status: { state: "idle" } }))).toBe("settled");
    expect(stateOf(terminal({ status: { state: "done" } }))).toBe("settled");
    expect(stateOf(terminal({ status: { state: "error" } }))).toBe("settled");
  });

  test("reads an exited program as gone, whatever it last reported", () => {
    expect(stateOf(terminal({ state: "finished", status: { state: "working" } }))).toBe("gone");
  });

  test("reads a shell kept in place of a killed agent as gone", () => {
    // herdr-app keeps the terminals it shows, so an agent the OOM killer ends
    // leaves a live shell that reports nothing and would read as starting up.
    const started = { labels: { "fm.pid": "100" }, status: null };
    expect(stateOf(terminal({ ...started, pid: 100 }))).toBe("working");
    expect(stateOf(terminal({ ...started, pid: 200 }))).toBe("gone");
  });
});

describe("workersOf", () => {
  test("joins a task's terminals into one worker with a state per role", () => {
    const [worker, ...rest] = workersOf([
      terminal({ address: "t1", status: { state: "idle" } }),
      terminal({ address: "t2", labels: { "fm.role": "review" }, status: { state: "working" } }),
    ]);
    expect(rest).toEqual([]);
    expect(worker!.task).toBe("ts-1");
    expect(worker!.worktree).toBe("/state/worktrees/proj/ts-1");
    expect(worker!.repository).toBe("/build/proj");
    expect([...worker!.roles].map(([role, pane]) => [role, pane.state, pane.address])).toEqual([
      ["author", "settled", "t1"],
      ["review", "working", "t2"],
    ]);
    expect(worker!.state).toBe("working");
  });

  test("takes a role's state from its newest terminal", () => {
    // spawn ends the spent terminal only after the replacement starts.
    const [worker] = workersOf([
      terminal({ address: "t1", created_ms: 1, status: { state: "idle" } }),
      terminal({ address: "t2", created_ms: 2, status: null }),
    ]);
    expect(worker!.roles.get("author")?.state).toBe("working");
  });

  test("marks a worker over the checkout itself as having no worktree", () => {
    // close deletes the worktree, and the operator's checkout is never one.
    const [worker] = workersOf([terminal({ cwd: "/build/proj" })]);
    expect(worker!.worktree).toBeUndefined();
  });

  test("ignores terminals that carry no task", () => {
    expect(workersOf([terminal({ labels: { "fm.task": undefined as never } })])).toEqual([]);
  });

  // A coordinator starts an agent by hand with the task label and no fleet
  // label. Foreman reads it as the task's worker and owns none of it.
  const byHand = (overrides: Partial<Terminal> = {}): Terminal => ({
    address: "t3",
    cwd: "/state/worktrees/proj/ts-1",
    state: "live",
    created_ms: 1,
    status: { state: "working" },
    ...overrides,
    labels: { "fm.task": "ts-1", ...overrides.labels },
  });

  test("reads a live terminal with the task label and no fleet label as a hand worker", () => {
    const [worker, ...rest] = workersOf([byHand({ status: { state: "working" } })]);
    expect(rest).toEqual([]);
    expect(worker!.task).toBe("ts-1");
    expect(worker!.owner).toBe("hand");
    expect(worker!.state).toBe("working");
    // With no role label, a hand-started agent is the author.
    expect(worker!.roles.get("author")?.state).toBe("working");
  });

  test("a foreman terminal for the task takes precedence over a hand one", () => {
    const [worker, ...rest] = workersOf([byHand(), terminal({ address: "t2" })]);
    expect(rest).toEqual([]);
    expect(worker!.owner).toBe("foreman");
  });

  // A task foreman ran before, which a coordinator then took over by hand: the
  // finished foreman terminal must not hide the live hand agent.
  test("a live hand terminal is the worker over a finished foreman one", () => {
    const [worker, ...rest] = workersOf([terminal({ address: "t1", state: "finished" }), byHand()]);
    expect(rest).toEqual([]);
    expect(worker!.owner).toBe("hand");
    expect(worker!.state).toBe("working");
  });

  // A hand author beside a finished dispatched review: the hand terminal holds
  // only the author role, so the review stays the task's review.
  test("a hand terminal stands in only for the role it holds", () => {
    const review = terminal({
      address: "t1",
      state: "finished",
      labels: { "fm.fleet": "foreman", "fm.task": "ts-1", "fm.role": "review", "fm.run": "42" },
    });
    const [worker, ...rest] = workersOf([review, byHand()]);
    expect(rest).toEqual([]);
    expect(worker!.owner).toBe("hand");
    expect(worker!.roles.get("author")?.state).toBe("working");
    expect(worker!.roles.has("review")).toBe(true);
  });

  test("a hand terminal beats a dispatched terminal of the same role", () => {
    const author = terminal({
      address: "t1",
      state: "finished",
      labels: { "fm.fleet": "foreman", "fm.task": "ts-1", "fm.role": "author", "fm.run": "7" },
    });
    const [worker] = workersOf([author, byHand()]);
    expect(worker!.roles.get("author")?.address).toBe("t3");
  });

  // A coordinator's hand agent carries only fm.task while foreman's review of
  // the same task works: the review stays foreman's, before and after the
  // hand agent ends, so ending the hand agent never reads as a vanished review.
  test("a hand agent beside a live dispatched review is never the review, and its end leaves the review working", () => {
    const author = terminal({ address: "t1", state: "finished" });
    const review = terminal({
      address: "t2",
      created_ms: 2,
      labels: { "fm.fleet": "foreman", "fm.task": "ts-1", "fm.role": "review", "fm.run": "42" },
    });
    for (const hand of [byHand(), byHand({ state: "finished" })]) {
      const [worker, ...rest] = workersOf([author, review, hand]);
      expect(rest).toEqual([]);
      expect(worker!.owner).toBe("foreman");
      expect(worker!.roles.get("review")).toMatchObject({ address: "t2", state: "working" });
      expect(worker!.state).toBe("working");
    }
  });

  test("a finished hand terminal is not a worker", () => {
    expect(workersOf([byHand({ state: "finished" })])).toEqual([]);
  });
});

describe("placementOf", () => {
  const open = (cwd: string, space: string, labels: Record<string, string> = {}) => ({
    cwd,
    labels: { "herdr.space": space, ...labels },
  });

  test("puts the task's tab in the space already open on its checkout", () => {
    expect(
      placementOf(
        [open("/elsewhere", "sp-x"), open("/build/proj/src", "sp-proj")],
        "ts-1",
        "/build/proj",
      ),
    ).toEqual({ space: "sp-proj", tab: "fm-ts-1" });
  });

  test("does not follow another task's worker, nor a sibling with a shared prefix", () => {
    expect(
      placementOf(
        [
          open("/build/proj", "fm-ts-2", { "fm.task": "ts-2" }),
          open("/build/project-two", "sp-other"),
        ],
        "ts-1",
        "/build/proj",
      ),
    ).toEqual({ space: "fm-ts-1", tab: "fm-ts-1" });
  });
});

describe("resolveOpen", () => {
  const options = {
    branch: "foreman/ts-1",
    directory: "/state/proj/ts-1",
    repository: "/build/proj",
  };
  const worktree = (path: string, branch: string | undefined, prunable = false) => ({
    path,
    branch,
    prunable,
  });

  test("adopts the worktree git has out for the branch, wherever it is", () => {
    expect(resolveOpen([worktree("/elsewhere", "foreman/ts-1")], options)).toEqual({
      kind: "adopt",
      path: "/elsewhere",
    });
  });

  test("puts a worktree at foreman's path back on its branch rather than colliding with it", () => {
    expect(resolveOpen([worktree("/state/proj/ts-1", undefined)], options)).toEqual({
      kind: "restore",
      path: "/state/proj/ts-1",
    });
  });

  test("puts a detached worktree at the earlier path back on its branch", () => {
    const earlier = { ...options, earlier: "/old/proj/ts-1" };
    expect(resolveOpen([worktree("/old/proj/ts-1", undefined)], earlier)).toEqual({
      kind: "restore",
      path: "/old/proj/ts-1",
    });
  });

  test("adopts the branch's worktree at neither of foreman's paths", () => {
    const earlier = { ...options, earlier: "/old/proj/ts-1" };
    expect(
      resolveOpen(
        [worktree("/old/proj/ts-1", undefined), worktree("/anywhere", "foreman/ts-1")],
        earlier,
      ),
    ).toEqual({ kind: "adopt", path: "/anywhere" });
  });

  test("leaves another branch's worktree at the shared path alone", () => {
    expect(resolveOpen([worktree("/state/proj/ts-1", "foreman-ts-1")], options)).toEqual({
      kind: "occupied",
      path: "/state/proj/ts-1",
    });
  });

  test("creates only where git has nothing live registered", () => {
    expect(resolveOpen([worktree("/state/proj/ts-1", "foreman/ts-1", true)], options)).toEqual({
      kind: "create",
      path: "/state/proj/ts-1",
    });
  });

  test("switches the checkout itself onto the branch when the workspace is the repository", () => {
    const inCheckout = { ...options, directory: "/build/proj" };
    expect(resolveOpen([worktree("/build/proj", "trunk")], inCheckout)).toEqual({
      kind: "switch",
      path: "/build/proj",
    });
    // Once the checkout has the branch out, a later open adopts it.
    expect(resolveOpen([worktree("/build/proj", "foreman/ts-1")], inCheckout)).toEqual({
      kind: "adopt",
      path: "/build/proj",
    });
  });
});

describe("decoding hc wait", () => {
  // The turn end, exit and check-in are copied from `hc wait --json` output
  // against a live terminal. The blocked one is hand-written: no terminal could
  // be made to report `blocked` here, so its `reason` is not observed.
  test("reads a turn that ended", () => {
    const reply = S.decodeUnknownSync(S.fromJsonString(WaitReply))(
      '{"children":[],"ended":true,"exit_code":null,"reason":"status","signal":null,"status":"done","terminal":"t12","turn":16}',
    );
    expect(reply).toEqual({
      terminal: "t12",
      ended: true,
      reason: "status",
      status: "done",
      turn: 16,
      exit_code: null,
    });
  });

  test("reads an agent that is blocked on a person", () => {
    const reply = S.decodeUnknownSync(S.fromJsonString(WaitReply))(
      '{"children":[],"ended":true,"exit_code":null,"reason":"status","signal":null,"status":"blocked","terminal":"t12","turn":17}',
    );
    expect(reply).toMatchObject({ reason: "status", status: "blocked", ended: true });
  });

  test("reads a program that exited with its code", () => {
    const reply = S.decodeUnknownSync(S.fromJsonString(WaitReply))(
      '{"children":[],"ended":true,"exit_code":7,"reason":"exit","signal":null,"status":null,"terminal":"t69","turn":0}',
    );
    expect(reply).toMatchObject({ reason: "exit", exit_code: 7, ended: true });
  });

  test("reads a check-in as not ended", () => {
    const reply = S.decodeUnknownSync(S.fromJsonString(WaitReply))(
      '{"children":[],"ended":false,"exit_code":null,"reason":"timeout","signal":null,"status":null,"terminal":"t8","turn":0}',
    );
    expect(reply).toMatchObject({ reason: "timeout", ended: false });
  });

  test("reads a missing terminal as hc's error, not as a turn", () => {
    const reply = S.decodeUnknownSync(S.fromJsonString(WaitReply))(
      '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"tZZZ\\""}}',
    );
    expect(reply).toEqual({
      error: { kind: "not_found", message: 'no terminal "tZZZ"' },
    });
  });
});
