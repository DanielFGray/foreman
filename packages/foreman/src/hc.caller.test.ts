import { describe, expect, it } from "@effect/vitest";
import { BunFileSystem } from "@effect/platform-bun";
import { ConfigProvider, Effect, Exit, Layer, Sink, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner, type CommandLine } from "effect/process";
import { Fleet } from "./fleet.ts";
import { hcFleetOver } from "./hc.ts";
import { Repository } from "./repository.ts";

const terminal = (
  labels: Record<string, string>,
  address = "t9",
  parent: string | null = null,
) => ({
  address,
  parent,
  cwd: "/build/proj",
  state: "live",
  created_ms: 1,
  labels,
});

/**
 * Asks HcFleet whether the caller is a worker, with `env` as the environment
 * and a scripted `hc connect` that prints the next of `replies` each time it
 * runs. Answers the exit and every argument list hc was run with.
 */
const ask = (env: Record<string, string>, ...replies: ReadonlyArray<string>) => {
  const ran: Array<ReadonlyArray<CommandLine.Word>> = [];
  const encode = (text: string) => Stream.make(new TextEncoder().encode(text));
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
  const spawner = ChildProcessSpawner.make((command) => {
    ran.push(ChildProcess.isStandardCommand(command) ? command.args : []);
    const reply = replies[ran.length - 1] ?? "";
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: encode(reply),
        stderr: encode(""),
        all: encode(reply),
        getInputFd: () => Sink.drain,
        getOutputFd: () => encode(""),
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  const layer = hcFleetOver().pipe(
    Layer.provide(BunFileSystem.layer),
    Layer.provide(Repository.Default),
    Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  );
  // A layer per call: each test scripts its own hc and environment.
  return Fleet.use((fleet) => fleet.callerRole).pipe(
    Effect.provide(Layer.mergeAll(layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
    Effect.exit,
    Effect.map((exit) => ({ exit, ran })),
  );
};

describe("HcFleet.callerRole", () => {
  it.live("a process outside hc is the operator's, and hc is not asked", () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* ask({}, "");
      expect(exit).toEqual(Exit.succeed("operator"));
      expect(ran).toEqual([]);
    }),
  );

  it.live("a terminal foreman labelled as the fleet's is a worker", () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({
          result: terminal({ "fm.fleet": "foreman", "fm.task": "ts-1", "fm.role": "author" }),
        }),
      );
      expect(exit).toEqual(Exit.succeed("worker"));
      expect(ran).toEqual([["connect"]]);
    }),
  );

  it.live("an hc terminal without the fleet label is the operator's", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({ result: terminal({ where: "foreman / 1" }) }),
      );
      expect(exit).toEqual(Exit.succeed("operator"));
    }),
  );

  it.live("a helper terminal a worker started is a worker", () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({ result: terminal({}, "t9", "t5") }),
        JSON.stringify({ result: terminal({ "fm.fleet": "foreman" }, "t5", "t1") }),
      );
      expect(exit).toEqual(Exit.succeed("worker"));
      expect(ran).toEqual([["connect"], ["connect"]]);
    }),
  );

  it.live("the checkup's terminal is the checkup", () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({ result: terminal({ "fm.fleet": "foreman", "fm.checkup": "2026-12-21" }) }),
      );
      expect(exit).toEqual(Exit.succeed("checkup"));
      expect(ran).toEqual([["connect"]]);
    }),
  );

  it.live("an unlabelled helper inherits the checkup's role", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({ result: terminal({}, "t9", "t5") }),
        JSON.stringify({ result: terminal({ "fm.fleet": "foreman", "fm.checkup": "day" }, "t5") }),
      );
      expect(exit).toEqual(Exit.succeed("checkup"));
    }),
  );

  it.live("a worker's helper labelled as the checkup is a worker", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({
          result: terminal({ "fm.fleet": "foreman", "fm.checkup": "2026-12-21" }, "t9", "t5"),
        }),
        JSON.stringify({ result: terminal({ "fm.fleet": "foreman", "fm.task": "ts-1" }, "t5") }),
      );
      expect(exit).toEqual(Exit.succeed("worker"));
    }),
  );

  it.live("a task's terminal is a worker even when it also carries the checkup label", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<Record<string, string>> = [
        { "fm.fleet": "foreman", "fm.task": "ts-1", "fm.checkup": "2026-12-21" },
        {
          "fm.fleet": "foreman",
          "fm.task": "ts-1",
          "fm.role": "author",
          "fm.checkup": "2026-12-21",
        },
        { "fm.fleet": "foreman", "fm.role": "review", "fm.checkup": "2026-12-21" },
      ];
      for (const labels of cases) {
        const { exit } = yield* ask(
          { HC_TERMINAL_ID: "t9" },
          JSON.stringify({ result: terminal(labels) }),
        );
        expect(exit).toEqual(Exit.succeed("worker"));
      }
    }),
  );

  it.live("a terminal whose parents carry no fleet label is the operator's", () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({ result: terminal({}, "t9", "t5") }),
        JSON.stringify({ result: terminal({}, "t5") }),
      );
      expect(exit).toEqual(Exit.succeed("operator"));
      expect(ran).toEqual([["connect"], ["connect"]]);
    }),
  );

  it.live("a terminal hc cannot describe is an error, not the operator", () =>
    Effect.gen(function* () {
      const { exit } = yield* ask(
        { HC_TERMINAL_ID: "t9" },
        JSON.stringify({
          error: { message: 'no terminal "t9"', data: { kind: "not_found" } },
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});
