import { BunServices } from "@effect/platform-bun";
import { Clock, Context, Effect, FileSystem, Layer, Option, Ref, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { LiveTerminal } from "./fleet.ts";
import {
  HISTORY_POINTS,
  HISTORY_STEPS,
  attributeOom,
  attributePath,
  cpuPercents,
  emptyHistory,
  historyView,
  leftoversOf,
  machineCpu,
  ownersOf,
  parseBtime,
  parseLoadavg,
  parseMachineTicks,
  parseMeminfo,
  parseOomLines,
  parsePressure,
  parseSmapsPss,
  parseStat,
  programName,
  parseStatmRss,
  pushCpu,
  pushSample,
  rollUp,
  type CpuMark,
  type HistoryLevel,
  type Kill,
  type MachineTicks,
  type Places,
  type ProcRow,
  type Seen,
} from "./power.ts";
import type { Power } from "./power-view.ts";

/**
 * What the machine still has free, and what each terminal holds of it.
 *
 * Linux `/proc` is the source. `power` walks every live terminal's process
 * tree and reads each process's PSS, so a page that processes share is counted
 * once in total. Foreman shows these figures; it never refuses a dispatch over
 * them.
 *
 * Everything this service remembers is a measurement cache, not state: the
 * previous CPU sample, the graph's history, the machine's CPU points, the
 * processes it saw (to name a killed one) and the last kernel-log read. A
 * restart starts them empty and nothing depends on them.
 */
export class Machine extends Context.Service<Machine>()("Machine", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const before = yield* Ref.make<{
      readonly at: number;
      readonly marks: ReadonlyMap<number, CpuMark>;
      readonly ticks: Option.Option<MachineTicks>;
    } | null>(null);
    const history = yield* Ref.make<ReadonlyArray<HistoryLevel>>(
      emptyHistory(HISTORY_STEPS, HISTORY_POINTS),
    );
    const cpuHistory = yield* Ref.make<ReadonlyArray<number>>([]);
    const seen = yield* Ref.make<ReadonlyMap<number, Seen & { readonly at: number }>>(new Map());
    const journal = yield* Ref.make<{
      readonly at: number;
      readonly kills: Option.Option<ReadonlyArray<Kill>>;
    } | null>(null);

    const text = (path: string) => fs.readFileString(path).pipe(Effect.option);

    /**
     * Bytes the kernel still has for new work (`MemAvailable`), or none when
     * `/proc/meminfo` is unreadable or names no such field.
     */
    const available: Effect.Effect<Option.Option<number>> = text("/proc/meminfo").pipe(
      Effect.map((body) =>
        body.pipe(
          Option.flatMap(parseMeminfo),
          Option.map((memory) => memory.available),
        ),
      ),
    );

    /** Every process's stat, in one pass over `/proc`. A process that ends mid-pass is skipped. */
    const processTable = fs.readDirectory("/proc").pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.filter((entry) => /^\d+$/.test(entry)),
          (pid) => text(`/proc/${pid}/stat`).pipe(Effect.map(Option.flatMap(parseStat))),
          { concurrency: READ_CONCURRENCY },
        ),
      ),
      Effect.map(
        (rows) =>
          new Map(
            rows.flatMap((row) =>
              Option.isSome(row) ? [[row.value.pid, row.value] as const] : [],
            ),
          ),
      ),
    );

    /** A process's PSS, else its resident set where `smaps_rollup` is unreadable (another user's process). */
    const pssOf = (pid: number) =>
      text(`/proc/${pid}/smaps_rollup`).pipe(
        Effect.map(Option.flatMap(parseSmapsPss)),
        Effect.filterOrElse(Option.isSome, () =>
          text(`/proc/${pid}/statm`).pipe(Effect.map(Option.flatMap(parseStatmRss))),
        ),
      );

    /**
     * Kernel OOM kills of the last hour, read at most once a minute: the log
     * changes rarely and reading it spawns a process. An exit with no output
     * and no complaint is "nothing logged"; a journal that cannot be run or
     * read is none, so the view says unknown rather than empty.
     */
    const killsNow = (now: number) =>
      Effect.gen(function* () {
        const last = yield* Ref.get(journal);
        if (last !== null && now - last.at < KILLS_EVERY_MS) return last.kills;
        const kills = yield* Effect.scoped(
          Effect.gen(function* () {
            const process = yield* spawner.spawn(
              ChildProcess.make("journalctl", [
                "-k",
                "--since=-1h",
                "-g",
                "Out of memory: Killed process",
                "-o",
                "json",
                "--no-pager",
              ]),
            );
            const [exitCode, stdout, stderr] = yield* Effect.all(
              [
                process.exitCode,
                Stream.decodeText(process.stdout).pipe(Stream.mkString),
                Stream.decodeText(process.stderr).pipe(Stream.mkString),
              ],
              { concurrency: 3 },
            );
            return Number(exitCode) === 0 || (stdout === "" && stderr.trim() === "")
              ? Option.some(parseOomLines(stdout))
              : Option.none<ReadonlyArray<Kill>>();
          }),
        ).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<Kill>>()));
        yield* Ref.set(journal, { at: now, kills });
        return kills;
      });

    /**
     * What every live terminal of this machine holds, and what runs outside
     * them. One pass over `/proc`: each process's `stat` once, the folder of
     * each process outside a terminal once, and PSS only for the processes
     * that are counted. None when `/proc/meminfo` cannot be read (not Linux);
     * a process that cannot be read counts as 0 and never fails the reading.
     */
    const power = (
      terminals: ReadonlyArray<LiveTerminal>,
      places: Places,
      heavyRuns: ReadonlyArray<number> = [],
    ): Effect.Effect<Option.Option<Power>> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const memory = Option.flatMap(yield* text("/proc/meminfo"), parseMeminfo);
        if (Option.isNone(memory)) return Option.none<Power>();
        const [pressure, loadavg, stat, table] = yield* Effect.all([
          text("/proc/pressure/memory").pipe(Effect.map(Option.flatMap(parsePressure))),
          text("/proc/loadavg").pipe(Effect.map(Option.flatMap(parseLoadavg))),
          text("/proc/stat"),
          processTable,
        ]);

        const placed = terminals.map((terminal) => {
          const where =
            attributePath(terminal.cwd, places) ??
            (terminal.repository === undefined ? null : attributePath(terminal.repository, places));
          return {
            address: terminal.address,
            task: terminal.task ?? where?.task ?? null,
            project: where?.project ?? null,
          };
        });
        const owners = ownersOf(
          table,
          terminals.flatMap((terminal) =>
            terminal.roots.map((pid) => ({ pid, id: terminal.address })),
          ),
        );
        const mine = new Set(ownersOf(table, [{ pid: process.pid, id: "self" }]).keys());

        // Kernel threads have no folder worth reading; every other unowned
        // process is asked once, and an unreadable link (another user's) is skipped.
        const asked = [...table.values()].filter(
          (row) => !owners.has(row.pid) && row.pid !== 2 && row.ppid !== 2,
        );
        const cwds = new Map(
          (yield* Effect.forEach(
            asked,
            (row) =>
              fs
                .readLink(`/proc/${row.pid}/cwd`)
                .pipe(Effect.option, Effect.map(Option.map((cwd) => [row.pid, cwd] as const))),
            { concurrency: READ_CONCURRENCY },
          )).flatMap((found) => (Option.isSome(found) ? [found.value] : [])),
        );
        const leftovers = leftoversOf(table, owners, cwds, places, mine, heavyRuns);

        // Names people read: every process the reading shows, from its command line.
        const shown = [...owners.keys(), ...leftovers.map((found) => found.pid)];
        const named = new Map(
          (yield* Effect.forEach(
            shown,
            (pid) =>
              text(`/proc/${pid}/cmdline`).pipe(
                Effect.map(
                  Option.flatMap((cmdline) => {
                    const row = table.get(pid);
                    return row === undefined
                      ? Option.none()
                      : Option.some([
                          pid,
                          { ...row, name: programName(cmdline, row.name) },
                        ] as const);
                  }),
                ),
              ),
            { concurrency: READ_CONCURRENCY },
          )).flatMap((found) => (Option.isSome(found) ? [found.value] : [])),
        );
        const shownTable = new Map([...table, ...named]);

        const counted = [...owners.keys(), ...leftovers.map((found) => found.pid)];
        const pss = new Map(
          (yield* Effect.forEach(
            counted,
            (pid) => pssOf(pid).pipe(Effect.map(Option.map((bytes) => [pid, bytes] as const))),
            { concurrency: READ_CONCURRENCY },
          )).flatMap((found) => (Option.isSome(found) ? [found.value] : [])),
        );

        const ticks = Option.flatMap(stat, parseMachineTicks);
        const previous = yield* Ref.get(before);
        const cpu =
          previous === null
            ? null
            : cpuPercents(previous.marks, table, now - previous.at, CLOCK_TICKS_PER_SECOND);
        const machineBusy =
          previous !== null && Option.isSome(previous.ticks) && Option.isSome(ticks)
            ? machineCpu(previous.ticks.value, ticks.value)
            : null;
        yield* Ref.set(before, { at: now, marks: marksOf(table.values()), ticks });

        const rolled = rollUp({
          terminals: placed,
          owners,
          table: shownTable,
          pss,
          cpu,
          leftovers,
          btime: Option.getOrNull(Option.flatMap(stat, parseBtime)),
          hz: CLOCK_TICKS_PER_SECOND,
        });

        yield* Ref.update(cpuHistory, (points) => pushCpu(points, machineBusy));

        yield* Ref.update(history, (levels) =>
          pushSample(levels, {
            at: now,
            used: memory.value.total - memory.value.available,
            some: Option.match(pressure, { onNone: () => 0, onSome: (psi) => psi.some }),
            full: Option.match(pressure, { onNone: () => 0, onSome: (psi) => psi.full }),
          }),
        );

        const terminalOf = new Map(placed.map((terminal) => [terminal.address, terminal]));
        yield* Ref.update(seen, (earlier) => {
          const kept = new Map([...earlier].filter(([, found]) => found.at > now - SEEN_FOR_MS));
          for (const [pid, address] of owners) {
            const terminal = terminalOf.get(address);
            kept.set(pid, {
              name: table.get(pid)?.name ?? "",
              project: terminal?.project ?? null,
              task: terminal?.task ?? null,
              terminal: address,
              at: now,
            });
          }
          for (const found of leftovers) {
            kept.set(found.pid, {
              name: table.get(found.pid)?.name ?? "",
              project: found.project,
              task: found.task,
              terminal: null,
              at: now,
            });
          }
          return kept;
        });

        const known = yield* Ref.get(seen);
        const kills = (yield* killsNow(now)).pipe(
          Option.map((found) => attributeOom([...found].reverse(), known)),
        );
        return Option.some<Power>({
          machine: {
            total: memory.value.total,
            psi: Option.getOrNull(pressure),
            load: Option.getOrNull(loadavg),
            cpu: machineBusy,
            cpuHistory: yield* Ref.get(cpuHistory),
          },
          ...rolled,
          history: historyView(yield* Ref.get(history)),
          kills: Option.getOrNull(kills),
        });
      });

    return { available, power } as const;
  }),
}) {
  static readonly Default = Layer.effect(this, this.make).pipe(Layer.provide(BunServices.layer));
}

/** Files read at once in one pass: enough to hide latency, few enough not to stall the tick. */
const READ_CONCURRENCY = 32;

/** The kernel log is asked once a minute. */
const KILLS_EVERY_MS = 60_000;

/** How long a process stays remembered after it was last seen: the window the kernel log is asked for. */
const SEEN_FOR_MS = 3_600_000;

/**
 * `/proc` times (`utime`, `stime`, `starttime`) count in USER_HZ, which the
 * kernel fixes at 100 on every Linux port that has a `/proc`.
 */
const CLOCK_TICKS_PER_SECOND = 100;

const marksOf = (rows: Iterable<ProcRow>): ReadonlyMap<number, CpuMark> =>
  new Map([...rows].map(({ pid, ticks, start }) => [pid, { ticks, start }]));
