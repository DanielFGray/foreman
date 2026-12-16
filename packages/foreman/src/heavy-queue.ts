/**
 * The heavy queue's I/O (`docs/heavy.md`): the slot locks, the tickets, the
 * cgroup scope that measures a run's peak memory, and the record it leaves.
 * The rules it follows are the pure ones in `heavy.ts`.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duration, Effect, Fiber, Ref } from "effect";
import { HeavyError } from "./errors.ts";
import {
  HEAVY_FOLDER,
  STOPGAP_LOCK,
  cpusForSlot,
  heavyRow,
  holderText,
  parseHolder,
  parseCpuList,
  parseTicket,
  peakFile,
  scopeUnit,
  slotFile,
  slotOrder,
  stopgapLine,
  ticketName,
  turnOf,
  viewOf,
  waitingMessage,
  type HeavyRunRow,
  type Launch,
  type RunFacts,
  type Ticket,
} from "./heavy.ts";
import type { HeavyView } from "./heavy-view.ts";
import { recentHeavyRuns } from "./heavy-records.ts";
import { Repository } from "./repository.ts";

/** Set in the environment of a command that holds a slot: a heavy call inside it runs at once. */
export const HELD_ENV = "FOREMAN_HEAVY_HELD";
/** The operator's stopgap script sets this; honouring it keeps a gate that calls either from waiting on itself. */
export const STOPGAP_HELD_ENV = "HEAVY_RUN_LOCK_HELD";

const POLL = Duration.millis(200);
const SAMPLE = Duration.millis(250);
/** `flock -E`: the exit status that means the lock was busy, so any other failure is not read as a wait. */
const BUSY = 75;

/** Whether this process runs inside a command that holds a slot. */
export const heavyHeld = (): boolean =>
  process.env[HELD_ENV] !== undefined || process.env[STOPGAP_HELD_ENV] !== undefined;

/** The directory the lock files live in. */
export const runtimeDir = () => process.env["XDG_RUNTIME_DIR"] ?? "/tmp";

const queueDir = (runtime: string) => join(runtime, HEAVY_FOLDER, "queue");
const holderFile = (runtime: string, slot: number) =>
  join(runtime, HEAVY_FOLDER, `slot-${slot}.holder`);
const stopgapHolderFile = (runtime: string) => join(runtime, `${STOPGAP_LOCK}.holder`);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** What is running and waiting now, read from the files beside the locks. */
export const readQueue = (runtime: string, slots: number, runs: ReadonlyArray<HeavyRunRow>) => {
  const folder = join(runtime, HEAVY_FOLDER);
  const indexes = new Set(Array.from({ length: slots }, (_, slot) => slot));
  for (const name of safeList(folder)) {
    const found = /^slot-(\d+)\.holder$/.exec(name);
    if (found !== null) indexes.add(Number(found[1]));
  }
  const holders = [...indexes].flatMap((slot) => {
    const ours = parseHolder(readText(holderFile(runtime, slot)) ?? "");
    const facts =
      ours !== undefined && alive(ours.pid)
        ? ours
        : slot === 0
          ? parseHolder(readText(stopgapHolderFile(runtime)) ?? "")
          : undefined;
    return facts === undefined ? [] : [{ slot, ...facts }];
  });
  return viewOf({ slots, holders, tickets: readTickets(runtime), alive, runs });
};

/**
 * What the floor draws: the holders, the waiters and the recorded runs. A
 * store that does not answer gives no recorded runs, never a failed factory.
 */
export const heavyReading = (slots: number) =>
  recentHeavyRuns().pipe(
    Effect.orElseSucceed(() => [] as ReadonlyArray<HeavyRunRow>),
    Effect.map((runs) => readQueue(runtimeDir(), slots, runs)),
  );

const safeList = (directory: string): ReadonlyArray<string> => {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
};

const readTickets = (runtime: string): ReadonlyArray<Ticket> =>
  safeList(queueDir(runtime)).flatMap((name) => {
    const ticket = parseTicket(name, readText(join(queueDir(runtime), name)) ?? "");
    return ticket === undefined ? [] : [ticket];
  });

export interface HeavyRequest {
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly label: string | null;
  readonly runtime: string;
  /** The slot count, read again at each attempt so a change applies to a waiter. */
  readonly slots: Effect.Effect<number>;
  /** Where the waiting message goes. */
  readonly say: (text: string) => void;
  /** Writes the run's record. A failure here never changes the command's result. */
  readonly record: (row: HeavyRunRow) => Effect.Effect<void, unknown>;
}

/**
 * Waits for a slot, runs `body` holding it, and records the run with the
 * exit status `exitOf` reads from its result.
 *
 * A heavy call inside a command that already holds a slot runs `body` at once,
 * with no scope and no record: a second cgroup scope would move that subtree
 * out of the outer one and the outer peak would under-report.
 */
export const withHeavySlot = <A, E>(
  request: HeavyRequest,
  body: (launch: Launch) => Effect.Effect<A, E>,
  exitOf: (result: A) => number,
): Effect.Effect<A, E | HeavyError, Repository> =>
  heavyHeld()
    ? body({ env: {}, wrap: (argv) => argv })
    : Effect.scoped(
        Effect.gen(function* () {
          const queued = Date.now();
          const taken = yield* waitForSlot(request);
          const startedAt = new Date();
          const id = `${process.pid}-${randomBytes(3).toString("hex")}`;
          const unit = scopeUnit(id);
          const scoped = yield* Effect.promise(scopeAvailable);
          const cpuList = yield* Effect.try({
            try: () => {
              const status = readFileSync("/proc/self/status", "utf8");
              const allowed = /^Cpus_allowed_list:\s*(.+)$/m.exec(status)?.[1] ?? "";
              return cpusForSlot(parseCpuList(allowed), taken.slots, taken.slot).join(",");
            },
            catch: (cause) =>
              new HeavyError({
                detail: `cannot assign CPUs to heavy slot ${taken.slot}: ${String(cause)}`,
              }),
          });
          const launch: Launch = {
            env: { [HELD_ENV]: "1", [STOPGAP_HELD_ENV]: "1" },
            wrap: (argv) => [
              ...(scoped
                ? [
                    "systemd-run",
                    "--user",
                    "--scope",
                    "--quiet",
                    "-p",
                    "MemoryAccounting=yes",
                    `--unit=${unit}`,
                    "--",
                  ]
                : []),
              "taskset",
              "-c",
              cpuList,
              ...argv,
            ],
          };
          const peak = yield* Ref.make<number | null>(null);
          const sampler = yield* Effect.forkChild(
            scoped ? samplePeak(process.getuid?.() ?? 0, unit, peak) : Effect.void,
          );
          const exitCode = yield* Ref.make(130);
          const repository = yield* Repository;
          const facts = yield* repository.heavyFacts(request.cwd);
          // Taken when the command starts, after any wait: this is the tree it runs on.
          const tree = (yield* repository.treeOf(request.cwd)) ?? null;
          const finish = Effect.gen(function* () {
            yield* Fiber.interrupt(sampler);
            const final = scoped ? readPeak(peakFile(process.getuid?.() ?? 0, unit)) : undefined;
            const seen = yield* Ref.get(peak);
            const peakBytes = final === undefined ? seen : Math.max(final, seen ?? 0);
            yield* request
              .record(
                heavyRow({
                  startedAt,
                  endedAt: new Date(),
                  waitedMs: startedAt.getTime() - queued,
                  exitCode: yield* Ref.get(exitCode),
                  peakBytes,
                  cwd: request.cwd,
                  project: facts.project,
                  task: facts.task,
                  argv: request.argv,
                  label: request.label,
                  tree,
                  prefix: facts.prefix,
                }),
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(`heavy: could not record the run: ${String(error)}`),
                ),
              );
          });
          return yield* body(launch).pipe(
            Effect.tap((result) => Ref.set(exitCode, exitOf(result))),
            Effect.ensuring(finish),
          );
        }),
      );

/** Takes a ticket, waits its turn, and returns the slot's holder, released when the scope closes. */
const waitForSlot = (request: HeavyRequest) =>
  Effect.gen(function* () {
    const { runtime } = request;
    const since = new Date().toISOString();
    const facts: RunFacts = {
      pid: process.pid,
      cwd: request.cwd,
      since,
      command: request.argv.join(" "),
      label: request.label,
    };
    yield* Effect.try({
      try: () => mkdirSync(queueDir(runtime), { recursive: true }),
      catch: (cause) =>
        new HeavyError({ detail: `cannot make ${queueDir(runtime)}: ${String(cause)}` }),
    });
    const name = ticketName(Date.now(), process.pid, randomBytes(3).toString("hex"));
    const ticketPath = join(queueDir(runtime), name);
    yield* Effect.acquireRelease(
      Effect.sync(() => writeFileSync(ticketPath, holderText(facts))),
      () => Effect.sync(() => rmSync(ticketPath, { force: true })),
    );

    let said = "";
    for (;;) {
      const slots = yield* request.slots;
      const turn = turnOf(readTickets(runtime), name, alive);
      for (const dead of turn.dead) rmSync(join(queueDir(runtime), dead), { force: true });
      const view = readQueue(runtime, slots, []);
      if (turn.mayTry) {
        const taken = yield* tryEach(
          runtime,
          slotOrder(slots, new Set(view.running.map((holder) => holder.slot))),
        );
        if (taken !== undefined) {
          yield* Effect.acquireRelease(Effect.succeed(taken), (lock) => lock.release(runtime));
          rmSync(ticketPath, { force: true });
          writeFileSync(holderFile(runtime, taken.slot), holderText(facts));
          if (taken.slot === 0) writeFileSync(stopgapHolderFile(runtime), stopgapLine(facts));
          return { ...taken, slots };
        }
      }
      const message = waitingMessage({
        position: turn.position,
        total: turn.total,
        slots,
        running: view.running,
      });
      if (message !== said) request.say(message);
      said = message;
      yield* Effect.sleep(POLL);
    }
  });

interface Taken {
  readonly slot: number;
  readonly release: (runtime: string) => Effect.Effect<void>;
}

const tryEach = (runtime: string, order: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    for (const slot of order) {
      const lock = yield* tryLock(runtime, slot);
      if (lock !== undefined) return lock;
    }
    return undefined;
  });

/**
 * Tries slot `slot` without blocking. A child process holds the lock: it runs
 * `flock -n` over a shell that prints a marker and then blocks reading its
 * stdin, so the lock is released when this process closes the pipe or dies,
 * and the command it protects never inherits the lock's descriptor.
 */
const tryLock = (runtime: string, slot: number): Effect.Effect<Taken | undefined, HeavyError> =>
  Effect.tryPromise({
    try: async () => {
      const file = slotFile(runtime, slot);
      mkdirSync(join(runtime, HEAVY_FOLDER), { recursive: true });
      const holder = Bun.spawn(
        ["flock", "-n", "-E", String(BUSY), file, "sh", "-c", "echo held; read _"],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
      const reader = holder.stdout.getReader();
      const first = await reader.read();
      reader.releaseLock();
      if (!first.done && new TextDecoder().decode(first.value).startsWith("held")) {
        return {
          slot,
          release: (dir: string) =>
            Effect.promise(async () => {
              rmSync(holderFile(dir, slot), { force: true });
              if (slot === 0) {
                const line = parseHolder(readText(stopgapHolderFile(dir)) ?? "");
                if (line?.pid === process.pid) rmSync(stopgapHolderFile(dir), { force: true });
              }
              void holder.stdin.end();
              await holder.exited;
            }),
        } satisfies Taken;
      }
      const code = await holder.exited;
      if (code === BUSY) return undefined;
      throw new Error(`flock exited ${code}: ${(await new Response(holder.stderr).text()).trim()}`);
    },
    catch: (cause) => new HeavyError({ detail: `cannot lock slot ${slot}: ${String(cause)}` }),
  });

let scopeProbe: Promise<boolean> | undefined;

/**
 * Whether the user's service manager will make a measuring scope. Probed by
 * running one, never inferred from a failed run's exit status, which is the
 * command's. Without one the command runs directly and its peak is unknown.
 */
const scopeAvailable = (): Promise<boolean> => {
  scopeProbe ??= (async () => {
    try {
      // Probed under the env a run will get, not the inherited one, so the
      // probe and the wrapped run cannot disagree about what systemd-run sees.
      const probe = Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", "true"], {
        stdout: "ignore",
        stderr: "ignore",
        env: { ...process.env },
      });
      return (await probe.exited) === 0;
    } catch {
      return false;
    }
  })();
  return scopeProbe;
};

const readPeak = (path: string): number | undefined => {
  const text = readText(path);
  const value = text === undefined ? NaN : Number(text.trim());
  return Number.isFinite(value) ? value : undefined;
};

/** Keeps the largest `memory.peak` seen: the scope is removed when its last process exits. */
const samplePeak = (uid: number, unit: string, peak: Ref.Ref<number | null>) =>
  Effect.gen(function* () {
    const path = peakFile(uid, unit);
    for (;;) {
      const value = existsSync(path) ? readPeak(path) : undefined;
      if (value !== undefined) yield* Ref.update(peak, (seen) => Math.max(seen ?? 0, value));
      yield* Effect.sleep(SAMPLE);
    }
  });

/**
 * Runs `argv` with the terminal's stdio and returns its exit status, as a
 * signal's 128 plus its number. An interrupt ends the command with SIGTERM.
 */
export const runInherited = (
  argv: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<number, HeavyError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn([...argv], {
          cwd,
          env: { ...process.env, ...env },
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      catch: (cause) => new HeavyError({ detail: `cannot start ${argv[0]}: ${String(cause)}` }),
    }),
    (child) =>
      Effect.promise(async () => {
        const code = await child.exited;
        return child.signalCode === null ? code : 128 + (SIGNALS[child.signalCode] ?? 0);
      }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await child.exited;
        }
      }),
  );

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/**
 * Runs `argv` capturing its output instead of inheriting the terminal, and
 * returns the exit status and both streams joined. A caller that reads what a
 * command said (a schedule's failure signature) takes this; one that shows
 * the output live takes `runInherited`. An interrupt ends the command with
 * SIGTERM, as `runInherited` does.
 */
export const runCaptured = (
  argv: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<{ readonly code: number; readonly output: string }, HeavyError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn([...argv], {
          cwd,
          env: { ...process.env, ...env },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: (cause) => new HeavyError({ detail: `cannot start ${argv[0]}: ${String(cause)}` }),
    }),
    (child) =>
      Effect.promise(async () => {
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        const code = await child.exited;
        return {
          code: child.signalCode === null ? code : 128 + (SIGNALS[child.signalCode] ?? 0),
          output: [stdout, stderr]
            .filter((stream) => stream.trim() !== "")
            .join("\n")
            .trim(),
        };
      }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await child.exited;
        }
      }),
  );

export type { HeavyView };
