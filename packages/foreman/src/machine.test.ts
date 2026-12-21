import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Option, PlatformError, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { LiveTerminal } from "./fleet.ts";
import { Machine } from "./machine.ts";
import { until } from "./test-wait.ts";

/** A `/proc` that holds only what a test puts in it; the test may change it between readings. */
const fakeProc = () => {
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const notFound = (method: string, path: string) =>
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
    });
  const fs = FileSystem.makeNoop({
    readFileString: (path) => {
      const hit = files.get(path);
      return hit === undefined
        ? Effect.fail(notFound("readFileString", path))
        : Effect.succeed(hit);
    },
    readLink: (path) => {
      const hit = links.get(path);
      return hit === undefined ? Effect.fail(notFound("readLink", path)) : Effect.succeed(hit);
    },
    readDirectory: (path) =>
      path === "/proc"
        ? Effect.succeed([
            ...new Set([...files.keys()].flatMap((file) => file.split("/")[2] ?? [])),
            "self",
          ])
        : Effect.fail(notFound("readDirectory", path)),
  });
  /** One process: its stat line (`ticks` of CPU), and optionally its PSS in kB, else a resident page count. */
  const process = (
    pid: number,
    name: string,
    ppid: number,
    memory: { readonly pssKb: number } | { readonly pages: number },
    cwd?: string,
    ticks = 0,
  ) => {
    const fields = Array<string>(20).fill("0");
    fields[0] = "S";
    fields[1] = String(ppid);
    fields[11] = String(ticks);
    fields[19] = "7";
    files.set(`/proc/${pid}/stat`, `${pid} (${name}) ${fields.join(" ")}\n`);
    if ("pssKb" in memory)
      files.set(`/proc/${pid}/smaps_rollup`, `Rss: 1 kB\nPss: ${memory.pssKb} kB\n`);
    else files.set(`/proc/${pid}/statm`, `100 ${memory.pages} 0 0 0 0 0\n`);
    if (cwd !== undefined) links.set(`/proc/${pid}/cwd`, cwd);
  };
  return { fs, files, process };
};

/** A spawner that answers every command with one exit code and output, and counts the calls. */
const fakeJournal = (reply: {
  readonly code: number;
  readonly out: string;
  readonly err?: string;
}) => {
  const calls: string[] = [];
  const encode = (text: string) => Stream.make(new TextEncoder().encode(text));
  const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(reply.code));
  const spawner = ChildProcessSpawner.make(() => {
    calls.push("journalctl");
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: encode(reply.out),
        stderr: encode(reply.err ?? ""),
        all: encode(reply.out),
        getInputFd: () => Sink.drain,
        getOutputFd: () => encode(""),
        unref: Effect.succeed(Effect.void),
      }),
    );
  });
  return { spawner, calls };
};

const machineOver = (proc: ReturnType<typeof fakeProc>, journal: ReturnType<typeof fakeJournal>) =>
  Machine.make.pipe(
    Effect.provideService(FileSystem.FileSystem, proc.fs),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, journal.spawner),
  );

const quiet = fakeJournal({ code: 1, out: "" });

describe("Machine.available", () => {
  const read = (meminfo: string | undefined) => {
    const proc = fakeProc();
    if (meminfo !== undefined) proc.files.set("/proc/meminfo", meminfo);
    return machineOver(proc, quiet).pipe(Effect.flatMap((m) => m.available));
  };

  it.live("reads MemAvailable as bytes", () =>
    Effect.gen(function* () {
      expect(
        yield* read("MemTotal: 1000 kB\nMemAvailable:    8137080 kB\nBuffers: 1 kB\n"),
      ).toEqual(Option.some(8137080 * 1024));
    }),
  );

  it.live("a meminfo without MemAvailable, or none, is none", () =>
    Effect.gen(function* () {
      expect(yield* read("MemTotal: 1000 kB\n")).toEqual(Option.none());
      expect(yield* read(undefined)).toEqual(Option.none());
    }),
  );
});

describe("Machine.power", () => {
  const places = {
    projects: [{ name: "app", directory: "/work/app" }],
    checkouts: "/data",
    worktrees: "/wt",
  };
  const agent: LiveTerminal = {
    address: "t1",
    cwd: "/data/worktrees/app/ts-1",
    task: "ts-1",
    repository: "/work/app",
    roots: [100],
  };
  const hand: LiveTerminal = {
    address: "t2",
    cwd: "/work/app",
    task: undefined,
    repository: undefined,
    roots: [300],
  };

  /** Two terminals, and a `bun --watch` left in the first one's worktree after its terminal's tree ended. */
  const world = () => {
    const proc = fakeProc();
    proc.files.set("/proc/meminfo", "MemTotal: 16000000 kB\nMemAvailable: 4000000 kB\n");
    proc.files.set(
      "/proc/pressure/memory",
      "some avg10=3.00 avg60=0 avg300=0 total=0\nfull avg10=1.00 avg60=0 avg300=0 total=0\n",
    );
    proc.files.set("/proc/loadavg", "1.00 2.00 3.00 1/1 1\n");
    proc.files.set("/proc/stat", "btime 1000\n");
    proc.process(100, "claude", 1, { pssKb: 600 }, "/data/worktrees/app/ts-1");
    proc.process(101, "bun", 100, { pages: 25 }, "/data/worktrees/app/ts-1");
    proc.process(200, "bun", 1, { pssKb: 3500 }, "/data/worktrees/app/ts-1/packages");
    proc.process(300, "zsh", 1, { pssKb: 8 }, "/work/app");
    proc.process(400, "sshd", 1, { pssKb: 99 }, "/");
    return proc;
  };

  it.live("rolls PSS up to terminals, the task and the project, and names the leftover", () =>
    Effect.gen(function* () {
      const power = yield* machineOver(world(), quiet).pipe(
        Effect.flatMap((m) => m.power([agent, hand], places)),
      );
      const view = Option.getOrThrow(power);
      expect(view.machine).toEqual({
        total: 16000000 * 1024,
        psi: { some: 3, full: 1 },
        load: { one: 1, five: 2, fifteen: 3 },
        cpu: null,
        cpuHistory: [],
      });
      // 101 has no smaps_rollup, so its 25 resident pages stand in for PSS.
      expect(view.terminals.map((t) => [t.address, t.pss, t.processes, t.cpu])).toEqual([
        ["t1", 600 * 1024 + 25 * 4096, 2, null],
        ["t2", 8 * 1024, 1, null],
      ]);
      expect(view.leftovers).toEqual([
        {
          pid: 200,
          name: "bun",
          cwd: "/data/worktrees/app/ts-1/packages",
          pss: 3500 * 1024,
          project: "app",
          task: "ts-1",
          kind: "running",
          since: 1000 * 1000 + 70,
        },
      ]);
      expect(view.tasks).toEqual([
        { task: "ts-1", project: "app", pss: (600 + 3500) * 1024 + 25 * 4096, cpu: null },
      ]);
      expect(view.projects.map((line) => [line.project, line.pss])).toEqual([
        ["app", (600 + 3500 + 8) * 1024 + 25 * 4096],
      ]);
    }),
  );

  it.live("the second reading measures CPU from the ticks used between them", () =>
    Effect.gen(function* () {
      const proc = world();
      proc.files.set("/proc/stat", "cpu  100 0 100 700 100 0 0 0\nbtime 1000\n");
      const both = yield* Effect.gen(function* () {
        const m = yield* machineOver(proc, quiet);
        const first = yield* m.power([agent], places);
        // Elapsed time is the real clock's: wait for it to be non-zero.
        const read = Date.now();
        yield* until(() => Date.now() > read, "the clock to move");
        proc.process(100, "claude", 1, { pssKb: 600 }, "/data/worktrees/app/ts-1", 50);
        proc.files.set("/proc/stat", "cpu  250 0 150 850 150 0 0 0\nbtime 1000\n");
        return [first, yield* m.power([agent], places)] as const;
      });
      expect(Option.getOrThrow(both[0]).terminals[0]?.cpu).toBeNull();
      expect(Option.getOrThrow(both[0]).machine.cpu).toBeNull();
      const cpu = Option.getOrThrow(both[1]).terminals[0]?.cpu;
      expect(cpu).toBeGreaterThan(0);
      expect(Option.getOrThrow(both[1]).machine.cpu).toBeCloseTo(50);
    }),
  );

  it.live("the machine keeps a CPU history: one point per reading that measures CPU", () =>
    Effect.gen(function* () {
      const proc = world();
      proc.files.set("/proc/stat", "cpu  100 0 100 700 100 0 0 0\nbtime 1000\n");
      const m = yield* machineOver(proc, quiet);
      const first = Option.getOrThrow(yield* m.power([], places));
      const read = Date.now();
      yield* until(() => Date.now() > read, "the clock to move");
      proc.files.set("/proc/stat", "cpu  250 0 150 850 150 0 0 0\nbtime 1000\n");
      const second = Option.getOrThrow(yield* m.power([], places));
      const read2 = Date.now();
      yield* until(() => Date.now() > read2, "the clock to move");
      proc.files.set("/proc/stat", "cpu  450 0 150 950 150 0 0 0\nbtime 1000\n");
      const third = Option.getOrThrow(yield* m.power([], places));
      expect(first.machine.cpuHistory).toEqual([]);
      expect(second.machine.cpuHistory).toEqual([second.machine.cpu]);
      expect(third.machine.cpuHistory).toEqual([second.machine.cpu, third.machine.cpu]);
    }),
  );

  it.live("history grows by a reading, and a machine with no meminfo reads as none", () =>
    Effect.gen(function* () {
      const proc = world();
      const [first, second, none] = yield* Effect.gen(function* () {
        const m = yield* machineOver(proc, quiet);
        const first = yield* m.power([], places);
        const second = yield* m.power([], places);
        proc.files.delete("/proc/meminfo");
        return [first, second, yield* m.power([], places)] as const;
      });
      const points = (reading: typeof first) =>
        Option.getOrThrow(reading).history.map((level) => level.points.length);
      // Two readings inside one step average into one point at every level.
      expect(points(first)).toEqual([1, 1, 1, 1]);
      expect(points(second)).toEqual([1, 1, 1, 1]);
      expect(Option.getOrThrow(first).history[0]?.points[0]?.used).toBe(12000000 * 1024);
      expect(none).toEqual(Option.none());
    }),
  );

  describe("kernel kills", () => {
    const line = JSON.stringify({
      __REALTIME_TIMESTAMP: "1796409960222252",
      MESSAGE:
        "Out of memory: Killed process 101 (bun) total-vm:1kB, anon-rss:2000kB, file-rss:48kB, shmem-rss:0kB, UID:1000",
    });

    it.live(
      "a kill of a process this reading saw takes its task, and the log is read once a minute",
      () =>
        Effect.gen(function* () {
          const journal = fakeJournal({ code: 0, out: `${line}\n` });
          const view = yield* Effect.gen(function* () {
            const m = yield* machineOver(world(), journal);
            yield* m.power([agent], places);
            return Option.getOrThrow(yield* m.power([agent], places));
          });
          expect(view.kills).toEqual([
            {
              at: 1796409960222,
              pid: 101,
              name: "bun",
              bytes: 2048 * 1024,
              project: "app",
              task: "ts-1",
              terminal: "t1",
              how: "seen",
            },
          ]);
          expect(journal.calls).toEqual(["journalctl"]);
        }),
    );

    it.live("no entries is an empty list, and a journal that fails is unknown", () =>
      Effect.gen(function* () {
        const kills = (journal: ReturnType<typeof fakeJournal>) =>
          machineOver(world(), journal).pipe(
            Effect.flatMap((m) => m.power([], places)),
            Effect.map((power) => Option.getOrThrow(power).kills),
          );
        expect(yield* kills(fakeJournal({ code: 1, out: "" }))).toEqual([]);
        expect(
          yield* kills(fakeJournal({ code: 1, out: "", err: "Failed to open journal" })),
        ).toBeNull();
      }),
    );
  });
});
