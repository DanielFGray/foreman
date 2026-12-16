import { afterEach, beforeEach, describe, expect, test } from "@effect/vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { HELD_ENV, STOPGAP_HELD_ENV, readQueue, withHeavySlot as slot } from "./heavy-queue.ts";
import { Repository } from "./repository.ts";
import { parseCpuList, ticketName, type HeavyRunRow } from "./heavy.ts";
import { quiet, until } from "./test-wait.ts";

// Real flock on a scratch runtime directory: the stopgap's lock name is made
// there, never in the operator's own runtime directory.
let runtime: string;
const saved = {
  held: process.env[HELD_ENV],
  stopgap: process.env[STOPGAP_HELD_ENV],
};

beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "foreman-heavy-"));
  delete process.env[HELD_ENV];
  delete process.env[STOPGAP_HELD_ENV];
});

afterEach(() => {
  rmSync(runtime, { recursive: true, force: true });
  for (const [name, value] of [
    [HELD_ENV, saved.held],
    [STOPGAP_HELD_ENV, saved.stopgap],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const HOLD_MS = 500;

/**
 * One run that holds its slot while `hold` runs (`HOLD_MS` unless a test gives
 * a gate to release) and logs when it started and ended.
 */
const run = (
  slots: number,
  name: string,
  log: Array<string>,
  rows: Array<HeavyRunRow> = [],
  // fixed wait: a run that holds its slot for a set time, for tests that need no gate.
  hold: Effect.Effect<void> = Effect.sleep(HOLD_MS),
) =>
  withHeavySlot(
    {
      argv: [name],
      cwd: runtime,
      label: null,
      runtime,
      slots: Effect.succeed(slots),
      say: (text) => log.push(`${name} says ${text}`),
      record: (row) => Effect.sync(() => void rows.push(row)),
    },
    () =>
      Effect.gen(function* () {
        log.push(`${name} start ${Date.now()}`);
        yield* hold;
        log.push(`${name} end ${Date.now()}`);
        return 0;
      }),
    (code) => code,
  );

/** Where in the log `name` started or ended: -1 until it has. Order is the log's, not the clock's. */
const at = (log: ReadonlyArray<string>, name: string, kind: "start" | "end") =>
  log.findIndex((line) => line.startsWith(`${name} ${kind} `));

/** `withHeavySlot` with a real Repository: the scratch runtime is no checkout, so git facts come back null. */
const withHeavySlot = <A, E>(...args: Parameters<typeof slot<A, E>>) =>
  slot(...args).pipe(Effect.provide(Repository.Default));

const startedBy = (log: ReadonlyArray<string>, name: string) => () => at(log, name, "start") >= 0;
const waitingBy = (log: ReadonlyArray<string>, name: string) => () =>
  log.some((line) => line.startsWith(`${name} says`));

/** Forks a run; the fiber ends when the run does. */
const start = (...args: Parameters<typeof run>) => Effect.runFork(run(...args));
const gate = () => Effect.runSync(Deferred.make<void>());
const open = (held: Deferred.Deferred<void>) =>
  Effect.runPromise(Deferred.succeed(held, undefined));
const finish = (...fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) =>
  Effect.runPromise(Fiber.awaitAll(fibers));

const startOrder = (log: ReadonlyArray<string>) =>
  log.filter((line) => line.includes(" start ")).map((line) => line.split(" ")[0]);

describe("withHeavySlot", () => {
  test("with one slot the second run waits for the first and says who runs", async () => {
    const log: Array<string> = [];
    const held = gate();
    const a = start(1, "a", log, [], Deferred.await(held));
    await until(startedBy(log, "a"), "a to start");
    const b = start(1, "b", log);
    await until(waitingBy(log, "b"), "b to say it waits");
    await quiet();
    expect(at(log, "b", "start")).toBe(-1);
    await open(held);
    await finish(a, b);
    expect(at(log, "b", "start")).toBeGreaterThan(at(log, "a", "end"));
    const said = log.find((line) => line.startsWith("b says"))!;
    expect(said).toContain("position 1 of 1");
    expect(said).toContain("a");
  });

  test("with two slots both run at once", async () => {
    const log: Array<string> = [];
    const held = gate();
    const a = start(2, "a", log, [], Deferred.await(held));
    await until(startedBy(log, "a"), "a to start");
    const b = start(2, "b", log);
    await until(startedBy(log, "b"), "b to start beside a");
    expect(at(log, "a", "end")).toBe(-1);
    await open(held);
    await finish(a, b);
  });

  test("wraps concurrent slot commands with disjoint CPU shares", async () => {
    const allowed = parseCpuList(
      /^Cpus_allowed_list:\s*(.+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? "",
    );
    expect(allowed.length).toBeGreaterThanOrEqual(2);

    const held = gate();
    const wrapped = new Map<string, ReadonlyArray<string>>();
    const startWrapped = (name: string) =>
      Effect.runFork(
        withHeavySlot(
          {
            argv: ["bun", "test"],
            cwd: runtime,
            label: null,
            runtime,
            slots: Effect.succeed(2),
            say: () => {},
            record: () => Effect.void,
          },
          (launch) =>
            Effect.gen(function* () {
              wrapped.set(name, launch.wrap(["bun", "test"]));
              yield* Deferred.await(held);
              return 0;
            }),
          (code) => code,
        ),
      );
    const a = startWrapped("a");
    const b = startWrapped("b");
    await until(() => wrapped.size === 2, "both slot commands to be wrapped");
    await open(held);
    await finish(a, b);

    const shares = [...wrapped.values()].map((argv) => {
      const taskset = argv.indexOf("taskset");
      expect(taskset).toBeGreaterThanOrEqual(0);
      expect(argv.slice(taskset, taskset + 2)).toEqual(["taskset", "-c"]);
      expect(argv.slice(taskset + 3)).toEqual(["bun", "test"]);
      return parseCpuList(argv[taskset + 2]!);
    });
    expect(shares).toHaveLength(2);
    expect(new Set(shares.flat()).size).toBe(allowed.length);
    expect(shares.flat().sort((left, right) => left - right)).toEqual([...allowed]);
  });

  test("a held slot leaves the wrapped argv unchanged", async () => {
    process.env[HELD_ENV] = "1";
    const argv = ["bun", "test"];
    const wrapped = await Effect.runPromise(
      withHeavySlot(
        {
          argv,
          cwd: runtime,
          label: null,
          runtime,
          slots: Effect.succeed(2),
          say: () => {},
          record: () => Effect.void,
        },
        (launch) => Effect.succeed(launch.wrap(argv)),
        () => 0,
      ),
    );
    expect(wrapped).toBe(argv);
  });

  test("waiters take the slot in the order they arrived", async () => {
    const log: Array<string> = [];
    const held = gate();
    const a = start(1, "a", log, [], Deferred.await(held));
    await until(startedBy(log, "a"), "a to start");
    const waiters: Array<Fiber.Fiber<unknown, unknown>> = [];
    for (const name of ["b", "c", "d"]) {
      // A ticket is named by the millisecond it was made, then the process: two
      // from one process in one millisecond have no order. Real waiters are
      // processes of their own.
      const arrived = Date.now();
      await until(() => Date.now() > arrived, "the clock to move");
      waiters.push(start(1, name, log));
      await until(waitingBy(log, name), `${name} to say it waits`);
    }
    await open(held);
    await finish(a, ...waiters);
    expect(startOrder(log)).toEqual(["a", "b", "c", "d"]);
  });

  test("a ticket of a dead process does not hold the line", async () => {
    mkdirSync(join(runtime, "foreman-heavy", "queue"), { recursive: true });
    writeFileSync(
      join(runtime, "foreman-heavy", "queue", ticketName(1, 2_000_000_000, "dead")),
      JSON.stringify({ pid: 2_000_000_000, cwd: "/", since: "t", command: "x", label: null }),
    );
    const log: Array<string> = [];
    await Effect.runPromise(run(1, "a", log));
    expect(log.some((line) => line.startsWith("a end"))).toBe(true);
  });

  test("a run records one row and leaves no holder or ticket behind", async () => {
    const rows: Array<HeavyRunRow> = [];
    await Effect.runPromise(run(1, "a", [], rows));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "a", exitCode: 0, cwd: runtime });
    expect(rows[0]!.wallMinutes).toBeGreaterThan(0);
    const view = readQueue(runtime, 1, []);
    expect(view.running).toEqual([]);
    expect(view.waiting).toEqual([]);
  });

  test("while it runs the holder is readable", async () => {
    const during = await Effect.runPromise(
      withHeavySlot(
        {
          argv: ["bun", "test"],
          cwd: runtime,
          label: "gate",
          runtime,
          slots: Effect.succeed(1),
          say: () => {},
          record: () => Effect.void,
        },
        () => Effect.sync(() => readQueue(runtime, 1, []).running.length),
        () => 0,
      ),
    );
    expect(during).toBe(1);
  });

  test("a call inside a held slot runs at once and records nothing", async () => {
    process.env[HELD_ENV] = "1";
    const rows: Array<HeavyRunRow> = [];
    const log: Array<string> = [];
    const held = gate();
    const a = start(1, "a", log, rows, Deferred.await(held));
    const b = start(1, "b", log, rows);
    await until(startedBy(log, "b"), "b to start beside a");
    expect(at(log, "a", "end")).toBe(-1);
    await open(held);
    await finish(a, b);
    expect(rows).toEqual([]);
  });

  test("honours the stopgap's held marker too", async () => {
    process.env[STOPGAP_HELD_ENV] = "1";
    const rows: Array<HeavyRunRow> = [];
    await Effect.runPromise(run(1, "a", [], rows));
    expect(rows).toEqual([]);
  });

  test("slot 0 is the stopgap's lock file, so a holder there makes a run wait", async () => {
    const lock = join(runtime, "heavy-run.lock");
    // The holder keeps the lock until its stdin closes.
    const holder = Bun.spawn(["flock", lock, "sh", "-c", "read line"], {
      stdin: "pipe",
      stdout: "ignore",
    });
    await until(
      async () => (await Bun.$`flock -n ${lock} true`.nothrow().quiet()).exitCode !== 0,
      "the holder to take the lock",
    );
    const log: Array<string> = [];
    const a = start(1, "a", log);
    await quiet();
    expect(at(log, "a", "start")).toBe(-1);
    holder.stdin.end();
    await finish(a);
    expect(at(log, "a", "start")).toBeGreaterThanOrEqual(0);
    await holder.exited;
  });
});
