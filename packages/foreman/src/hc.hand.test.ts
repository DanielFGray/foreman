import { describe, expect, it } from "@effect/vitest";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Exit, Layer, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { Fleet, type Worker } from "./fleet.ts";
import { finishedForeman, liveHand } from "./hand-fixture.ts";
import { hcFleetOver, INTAKE, type Terminal } from "./hc.ts";
import { FleetError } from "./errors.ts";
import { unread } from "./account.ts";
import type { Seat } from "./ladder.ts";
import { Repository } from "./repository.ts";
import { scratchFor } from "./paths.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

type Request = { readonly method: string; readonly params: Record<string, unknown> };
type Calls = { readonly requests: Array<Request>; left: boolean };

/**
 * HcFleet over a fake `hc connect`. It answers `terminal.list` from `terminals`
 * with hc's label equality and live-only rule, and records every request. Other
 * methods get an empty result. The repository records whether a branch was left.
 */
const withFakeHc = <A>(
  terminals: ReadonlyArray<Terminal>,
  use: (fleet: Fleet["Service"], calls: Calls) => Effect.Effect<A, unknown>,
  repositoryOverrides: Partial<Repository["Service"]> = {},
) => {
  const state: Calls = { requests: [], left: false };
  const encode = (text: string) => Stream.make(new TextEncoder().encode(text));
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const { options } = command as unknown as {
        options: { stdin: Stream.Stream<Uint8Array> | { stream: Stream.Stream<Uint8Array> } };
      };
      const stdin = options.stdin;
      const input = "stream" in stdin ? stdin.stream : stdin;
      const request = JSON.parse(yield* Stream.mkString(Stream.decodeText(input))) as Request;
      state.requests.push(request);
      const labels = (request.params.labels as Record<string, string> | undefined) ?? {};
      const result =
        request.method === "terminal.list"
          ? {
              terminals: terminals.filter(
                (terminal) =>
                  (request.params.all === true || terminal.state === "live") &&
                  Object.entries(labels).every(([key, value]) => terminal.labels[key] === value),
              ),
            }
          : request.method === "terminal.run"
            ? { address: "t9", pid: 1 }
            : {};
      const stdout = JSON.stringify({ result });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: undefined as never,
        stdout: encode(stdout),
        stderr: encode(""),
        all: encode(stdout),
        getInputFd: () => undefined as never,
        getOutputFd: () => encode(""),
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const repository = {
    leaveBranch: () =>
      Effect.sync(() => {
        state.left = true;
      }),
    worktrees: () => Effect.succeed([]),
    removeWorktree: () => Effect.void,
    ...repositoryOverrides,
  } as unknown as Repository["Service"];
  const layer = hcFleetOver().pipe(
    Layer.provide(BunFileSystem.layer),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    Layer.provide(Layer.succeed(Repository, repository)),
  );
  // A layer per call: each test scripts its own hc.
  return Effect.gen(function* () {
    return yield* use(yield* Fleet, state);
  }).pipe(Effect.provide(layer));
};

describe("a live hand terminal over a finished foreman one", () => {
  it.live("the roster reads the coordinator's agent as the task's worker", () =>
    Effect.gen(function* () {
      const roster: ReadonlyArray<Worker> = yield* withFakeHc(
        [finishedForeman, liveHand],
        (fleet) => fleet.roster,
      );
      expect(roster.map((worker) => [worker.task, worker.owner])).toEqual([["ts-1", "hand"]]);
    }),
  );

  it.live("spawn refuses the role the coordinator's agent is working, and starts nothing", () =>
    Effect.gen(function* () {
      const { refused, started } = yield* withFakeHc([finishedForeman, liveHand], (fleet, calls) =>
        Effect.gen(function* () {
          const [worker] = yield* fleet.roster;
          const refused = yield* Effect.exit(
            fleet.spawn(worker!, { kind: "claude", model: undefined, prompt: "x", role: "author" }),
          );
          return {
            refused,
            started: calls.requests.some((request) => request.method === "terminal.run"),
          };
        }),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      expect(JSON.stringify(refused)).toContain("hand-started author in t2");
      expect(started).toBe(false);
    }),
  );

  it.live(
    "spawn names the task, the role, the run, the checkout and the task's temp folder in the agent's environment, labels the terminal with the run, and keeps its git off optional locks",
    () =>
      Effect.gen(function* () {
        const calls = yield* withFakeHc([finishedForeman], (fleet, calls) =>
          Effect.gen(function* () {
            const [worker] = yield* fleet.roster;
            yield* Effect.exit(
              fleet.spawn(worker!, {
                kind: "claude",
                model: undefined,
                prompt: "x",
                role: "review",
                run: 42,
              }),
            );
            return calls;
          }),
        );
        const run = calls.requests.find((request) => request.method === "terminal.run");
        expect(run?.params.env).toMatchObject({
          FOREMAN_TASK: "ts-1",
          FOREMAN_ROLE: "review",
          FOREMAN_RUN: "42",
          GIT_OPTIONAL_LOCKS: "0",
          FOREMAN_CHECKOUT: "/build/proj",
          TMPDIR: scratchFor("ts-1"),
        });
        expect(run?.params.labels).toMatchObject({
          "fm.task": "ts-1",
          "fm.role": "review",
          "fm.run": "42",
        });
        expect(existsSync(scratchFor("ts-1"))).toBe(true);
      }),
  );

  it.live("close deletes the task's temp folder once its agents have ended", () =>
    Effect.gen(function* () {
      mkdirSync(scratchFor("ts-1"), { recursive: true });
      writeFileSync(`${scratchFor("ts-1")}/test.log`, "x");
      yield* withFakeHc([finishedForeman], (fleet) =>
        fleet.close({ task: "ts-1", repository: "/build/proj" }),
      );
      expect(existsSync(scratchFor("ts-1"))).toBe(false);
    }),
  );

  it.live("close keeps the temp folder while a hand-started agent still works the task", () =>
    Effect.gen(function* () {
      mkdirSync(scratchFor("ts-1"), { recursive: true });
      yield* withFakeHc([finishedForeman, liveHand], (fleet) =>
        fleet.close({ task: "ts-1", repository: "/build/proj" }),
      );
      expect(existsSync(scratchFor("ts-1"))).toBe(true);
    }),
  );

  it.live(
    "close leaves the coordinator's workspace alone: no end of its terminal, no branch left",
    () =>
      Effect.gen(function* () {
        const calls = yield* withFakeHc([finishedForeman, liveHand], (fleet, state) =>
          fleet.close({ task: "ts-1", repository: "/build/proj" }).pipe(Effect.as(state)),
        );
        const ended = calls.requests
          .filter(
            (request) => request.method === "terminal.kill" || request.method === "terminal.rm",
          )
          .map((request) => request.params.terminal);
        expect(ended).not.toContain("t2");
        expect(calls.left).toBe(false);
      }),
  );
});

describe("Fleet.terminals", () => {
  it.live("lists this machine's live terminals with the pids their trees start from", () =>
    Effect.gen(function* () {
      const terminals = yield* withFakeHc(
        [
          { ...liveHand, address: "t2", pid: 100, foreground: { pid: 140 } },
          { ...liveHand, address: "t3", pid: 200 },
          { ...liveHand, address: "other/t4", pid: 300 },
          { ...finishedForeman, address: "t5", pid: 400 },
        ],
        (fleet) => fleet.terminals,
      );
      expect(
        terminals.map((terminal) => [terminal.address, terminal.task, terminal.roots]),
      ).toEqual([
        ["t2", "ts-1", [100, 140]],
        ["t3", "ts-1", [200]],
      ]);
    }),
  );
});

describe("Fleet.say", () => {
  it.live("sends the text to the named role's live terminal, not to the task's other agent", () =>
    Effect.gen(function* () {
      const author: Terminal = { ...finishedForeman, address: "t1", state: "live" };
      const reviewer: Terminal = {
        ...author,
        address: "t3",
        created_ms: 3,
        labels: { ...author.labels, "fm.role": "review" },
      };
      const sent = yield* withFakeHc([author, reviewer], (fleet, calls) =>
        Effect.gen(function* () {
          const [worker] = yield* fleet.roster;
          yield* fleet.say(worker!, "review", "look again at the tests");
          return calls.requests
            .filter((request) => request.method === "terminal.send")
            .map((request) => [request.params.terminal, request.params.text]);
        }),
      );
      expect(sent).toEqual([["t3", "look again at the tests"]]);
    }),
  );
});

describe("intake over a fake hc", () => {
  const liveIntake: Terminal = {
    address: "t2",
    cwd: "/build/proj",
    state: "live",
    labels: { [INTAKE]: "proj", "herdr.space": "s1" },
    created_ms: 1,
  };
  const codex: Seat = {
    name: "sol",
    harness: "codex",
    model: "gpt-6.1-sol",
    thinking: "high",
    unmetered: false,
    spends: unread("openai", "test", false),
  };
  const held = Effect.fail(new FleetError({ operation: "intake", detail: "rung sol is on break" }));

  const intakeWith = (terminals: ReadonlyArray<Terminal>, seat: Effect.Effect<Seat, FleetError>) =>
    withFakeHc(terminals, (fleet, calls) =>
      Effect.exit(
        fleet.intake({
          project: "proj",
          checkout: "/build/proj",
          seat,
          instructions: "Be an intake agent.",
          words: "more",
        }),
      ).pipe(Effect.map((exit) => ({ exit, calls }))),
    );

  it.live("words reach a live intake agent when its rung is held, and the rung is not read", () =>
    Effect.gen(function* () {
      let read = false;
      const { exit, calls } = yield* intakeWith(
        [liveIntake],
        Effect.suspend(() => {
          read = true;
          return held;
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(read).toBe(false);
      expect(
        calls.requests.find((request) => request.method === "terminal.send")?.params,
      ).toMatchObject({ terminal: "t2", text: "more" });
      expect(calls.requests.some((request) => request.method === "terminal.run")).toBe(false);
    }),
  );

  it.live("a new agent is not started when its rung is held, and the reason is the error", () =>
    Effect.gen(function* () {
      const { exit, calls } = yield* intakeWith([], held);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("rung sol is on break");
      expect(calls.requests.some((request) => request.method === "terminal.run")).toBe(false);
    }),
  );

  it.live("a new agent starts on the seat's harness and model, not claude", () =>
    Effect.gen(function* () {
      const { exit, calls } = yield* intakeWith([], Effect.succeed(codex));
      expect(Exit.isSuccess(exit)).toBe(true);
      const run = calls.requests.find((request) => request.method === "terminal.run");
      expect(run?.params.argv).toEqual(
        expect.arrayContaining(["codex", "--model", "gpt-6.1-sol", "model_reasoning_effort=high"]),
      );
    }),
  );
});

describe("opening a task's worktree", () => {
  const options = {
    task: "ts-123456",
    repository: "/build/repo",
    branch: "foreman/ts-123456",
    directory: "/home/.herdr/worktrees/repo/foreman-ts-123456",
    earlier: "/data/worktrees/proj/ts-123456",
    onto: undefined,
  };
  const scripted = (listed: ReadonlyArray<{ path: string; branch: string | undefined }>) => {
    const log = { listings: 0, restored: [] as string[] };
    const overrides = {
      worktrees: () =>
        Effect.sync(() => {
          log.listings += 1;
          return listed.map((worktree) => ({ ...worktree, prunable: false }));
        }),
      restoreBranch: (path: string) => Effect.sync(() => void log.restored.push(path)),
    } as unknown as Partial<Repository["Service"]>;
    return { log, overrides };
  };

  it.live("lists once, and puts a detached worktree at the earlier path back on its branch", () =>
    Effect.gen(function* () {
      const { log, overrides } = scripted([
        { path: "/build/repo", branch: "main" },
        { path: options.earlier, branch: undefined },
      ]);
      const worker = yield* withFakeHc([], (fleet) => fleet.open(options), overrides);
      expect(worker.directory).toBe(options.earlier);
      expect(log).toEqual({ listings: 1, restored: [options.earlier] });
    }),
  );

  it.live("refuses another branch's worktree at the shared path, and touches nothing", () =>
    Effect.gen(function* () {
      const { log, overrides } = scripted([
        { path: "/build/repo", branch: "main" },
        { path: options.directory, branch: "foreman-ts-123456" },
      ]);
      const exit = yield* Effect.exit(withFakeHc([], (fleet) => fleet.open(options), overrides));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(log).toEqual({ listings: 1, restored: [] });
    }),
  );
});

describe("the morning checkup", () => {
  const options = { checkout: "/work/foreman", day: "2026-01-02", instructions: "ask" };

  it.live("starts Claude in the checkout, labelled as foreman's and as no task's", () =>
    Effect.gen(function* () {
      const { result, run } = yield* withFakeHc([], (fleet, calls) =>
        Effect.gen(function* () {
          const result = yield* fleet.checkup(options);
          return { result, run: calls.requests.find((r) => r.method === "terminal.run")!.params };
        }),
      );
      expect(result).toEqual({ address: "t9", started: true });
      expect((run.argv as Array<string>)[0]).toBe("claude");
      expect(run.cwd).toBe("/work/foreman");
      // With no `fm.task` it is no worker, so it holds no slot.
      expect(run.labels).toEqual({
        "fm.fleet": "foreman",
        "fm.checkup": "2026-01-02",
        "herdr.space": "fm-checkup",
        "herdr.tab": "fm-checkup",
      });
    }),
  );

  it.live("starts no second checkup the same day, finished ones included", () =>
    Effect.gen(function* () {
      const earlier = {
        ...finishedForeman,
        address: "t4",
        labels: { "fm.fleet": "foreman", "fm.checkup": "2026-01-02" },
      };
      const { result, roster, methods } = yield* withFakeHc([earlier], (fleet, calls) =>
        Effect.gen(function* () {
          const result = yield* fleet.checkup(options);
          const methods = calls.requests.map((request) => request.method);
          return { result, methods, roster: yield* fleet.roster };
        }),
      );
      expect(result).toEqual({ address: "t4", started: false });
      expect(methods).not.toContain("terminal.run");
      expect(roster).toEqual([]);
    }),
  );

  it.live("opens in the space of a terminal already in the checkout", () =>
    Effect.gen(function* () {
      const open = { ...liveHand, cwd: "/work/foreman", labels: { "herdr.space": "s1" } };
      const labels = yield* withFakeHc([open], (fleet, calls) =>
        Effect.gen(function* () {
          yield* fleet.checkup(options);
          return calls.requests.find((r) => r.method === "terminal.run")!.params.labels;
        }),
      );
      expect(labels).toMatchObject({ "herdr.space": "s1", "herdr.tab": "fm-checkup" });
    }),
  );
});
