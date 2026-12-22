/**
 * The pure rules of the power reading (`power-view.ts`): parsing `/proc` text,
 * walking process trees, attributing folders, rolling processes up to
 * terminals, tasks and projects, and the history buffers. No I/O: `machine.ts`
 * reads `/proc` and hands the text here.
 */
import { Option, Schema as S } from "effect";
import { worktreeTaskIds } from "./fleet.ts";
import { folderName } from "./projects.ts";
import type {
  PowerKill,
  PowerLeftover,
  LeftoverKind,
  PowerLevel,
  PowerLine,
  PowerSample,
  PowerTask,
  PowerTerminal,
} from "./power-view.ts";

/** Bytes per page in `/proc/<pid>/statm`; see the note in `machine.ts`. */
const PAGE_SIZE = 4096;

// ---- parsing ---------------------------------------------------------------

/** One process of a `/proc/<pid>/stat` read. `ticks` is user plus system time, `start` is boot-relative. */
export interface ProcRow {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
  readonly ticks: number;
  readonly start: number;
}

/**
 * A `/proc/<pid>/stat` body. The name sits in parentheses and may hold spaces
 * and parentheses, so the fields after it are counted from the last `)`.
 */
export const parseStat = (text: string): Option.Option<ProcRow> => {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return Option.none();
  const pid = Number(text.slice(0, open).trim());
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const start = Number(rest[19]);
  return [pid, ppid, utime, stime, start].every(Number.isFinite)
    ? Option.some({ pid, ppid, name: text.slice(open + 1, close), ticks: utime + stime, start })
    : Option.none();
};

/**
 * A process's program name for people, from its `/proc/<pid>/cmdline` body
 * (NUL-separated) and its kernel name `comm`. The kernel name is cut to 15
 * characters and is the file name of whatever path launched it, so a program
 * started from a versioned path (`…/claude/versions/2.1.337`) reads as its
 * version. The first word of the command line, less version folders, names
 * the program instead; `comm` stands when the command line is empty.
 */
export const programName = (cmdline: string, comm: string): string => {
  const first = cmdline.split("\0")[0] ?? "";
  const parts = first.split("/").filter((part) => part !== "");
  const named = parts.toReversed().find((part) => !VERSIONISH.test(part));
  return named ?? comm;
};

/** Path parts that name a version or a version folder, never a program. */
const VERSIONISH = /^(v?\d+(\.\d+)+([-+.][\w.]+)?|versions?|current|latest|bin)$/;

/** `MemTotal` and `MemAvailable` of `/proc/meminfo`, in bytes. */
export const parseMeminfo = (
  text: string,
): Option.Option<{ readonly total: number; readonly available: number }> => {
  const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(text)?.[1];
  const available = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text)?.[1];
  return total === undefined || available === undefined
    ? Option.none()
    : Option.some({ total: Number(total) * 1024, available: Number(available) * 1024 });
};

/** The 10 s averages of `some` and `full` in `/proc/pressure/memory`, in percent. */
export const parsePressure = (
  text: string,
): Option.Option<{ readonly some: number; readonly full: number }> => {
  const some = /^some avg10=([\d.]+)/m.exec(text)?.[1];
  const full = /^full avg10=([\d.]+)/m.exec(text)?.[1];
  return some === undefined || full === undefined
    ? Option.none()
    : Option.some({ some: Number(some), full: Number(full) });
};

/** The three load averages of `/proc/loadavg`. */
export const parseLoadavg = (
  text: string,
): Option.Option<{ readonly one: number; readonly five: number; readonly fifteen: number }> => {
  const [one, five, fifteen] = text.trim().split(/\s+/).map(Number);
  return one === undefined ||
    five === undefined ||
    fifteen === undefined ||
    ![one, five, fifteen].every(Number.isFinite)
    ? Option.none()
    : Option.some({ one, five, fifteen });
};

/** Bytes of the `Pss:` line of `/proc/<pid>/smaps_rollup`. */
export const parseSmapsPss = (text: string): Option.Option<number> => {
  const kb = /^Pss:\s+(\d+)\s+kB/m.exec(text)?.[1];
  return kb === undefined ? Option.none() : Option.some(Number(kb) * 1024);
};

/** Resident bytes from a `/proc/<pid>/statm` body: the stand-in where PSS is unreadable. */
export const parseStatmRss = (text: string): Option.Option<number> => {
  const field = text.trim().split(/\s+/)[1];
  return field === undefined || !/^\d+$/.test(field)
    ? Option.none()
    : Option.some(Number(field) * PAGE_SIZE);
};

/** The machine's CPU time from the `cpu` line of `/proc/stat`, in clock ticks. */
export interface MachineTicks {
  readonly busy: number;
  readonly total: number;
}

/**
 * The `cpu` line of `/proc/stat`: `user nice system idle iowait irq softirq
 * steal …`. Guest time is already counted in user time, so only the first
 * eight columns add up; idle and iowait are the time not busy.
 */
export const parseMachineTicks = (text: string): Option.Option<MachineTicks> => {
  const line = /^cpu\s+(.*)$/m.exec(text)?.[1];
  const columns = line?.trim().split(/\s+/).slice(0, 8).map(Number) ?? [];
  if (columns.length < 4 || !columns.every(Number.isFinite)) return Option.none();
  const total = columns.reduce((sum, column) => sum + column, 0);
  return Option.some({ busy: total - (columns[3] ?? 0) - (columns[4] ?? 0), total });
};

/** Percent of all cores busy between two readings; null when no time passed. */
export const machineCpu = (before: MachineTicks, now: MachineTicks): number | null =>
  now.total > before.total ? ((now.busy - before.busy) / (now.total - before.total)) * 100 : null;

/** Boot time (epoch seconds) from `/proc/stat`. */
export const parseBtime = (text: string): Option.Option<number> => {
  const seconds = /^btime\s+(\d+)/m.exec(text)?.[1];
  return seconds === undefined ? Option.none() : Option.some(Number(seconds));
};

/** A kill the kernel logged, before it is matched to anything. */
export interface Kill {
  readonly at: number;
  readonly pid: number;
  readonly name: string;
  readonly bytes: number | null;
}

const JournalLine = S.fromJsonString(
  S.Struct({ __REALTIME_TIMESTAMP: S.String, MESSAGE: S.String }),
);
const decodeJournalLine = S.decodeUnknownOption(JournalLine);

/** The kills in `journalctl -o json` output: one JSON object per line, others skipped. */
export const parseOomLines = (text: string): ReadonlyArray<Kill> =>
  text.split("\n").flatMap((line): ReadonlyArray<Kill> => {
    const entry = decodeJournalLine(line);
    if (Option.isNone(entry)) return [];
    const found =
      /Killed process (\d+) \((.*?)\) total-vm:\S+, anon-rss:(\d+)kB, file-rss:(\d+)kB/.exec(
        entry.value.MESSAGE,
      );
    if (found === null) return [];
    return [
      {
        at: Math.floor(Number(entry.value.__REALTIME_TIMESTAMP) / 1000),
        pid: Number(found[1]),
        name: found[2] ?? "",
        bytes: (Number(found[3]) + Number(found[4])) * 1024,
      },
    ];
  });

// ---- process trees ----------------------------------------------------------

export type ProcTable = ReadonlyMap<number, ProcRow>;

/**
 * Which root each process belongs to: the nearest root on its way up the
 * parent chain, so a terminal started inside another's tree takes its own
 * processes and nothing is counted twice. A root that is not in the table has
 * exited and owns nothing; of two roots with one pid the first wins.
 */
export const ownersOf = (
  table: ProcTable,
  roots: ReadonlyArray<{ readonly pid: number; readonly id: string }>,
): ReadonlyMap<number, string> => {
  const rootIds = new Map<number, string>();
  for (const root of roots) if (!rootIds.has(root.pid)) rootIds.set(root.pid, root.id);
  const owners = new Map<number, string>();
  for (const pid of table.keys()) {
    let at = pid;
    // The step bound ends a walk through a parent cycle from a torn read.
    for (let step = 0; step <= table.size; step++) {
      const id = rootIds.get(at);
      if (id !== undefined) {
        owners.set(pid, id);
        break;
      }
      const parent = table.get(at)?.ppid;
      if (parent === undefined || parent === 0) break;
      at = parent;
    }
  }
  return owners;
};

// ---- folders ----------------------------------------------------------------

/** What the folders attribute to: project checkouts, and the folder foreman keeps worktrees under. */
export interface Places {
  readonly projects: ReadonlyArray<{ readonly name: string; readonly directory: string }>;
  readonly checkouts: string;
  /** The folder task worktrees are made in, `<worktrees>/<repo>/foreman-<task>`. */
  readonly worktrees: string;
}

export interface Attribution {
  readonly project: string;
  readonly task: string | null;
}

const within = (path: string, directory: string): boolean =>
  path === directory || path.startsWith(`${directory}/`);

const trimmed = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/**
 * The project, and for a task worktree the task, that a folder belongs to:
 * `<worktrees>/<repo>/foreman-<task>` (`<repo>` is a checkout's folder name),
 * `<checkouts>/worktrees/<project>/<task>` (made before the shared folder),
 * `<checkouts>/verify/<project>`, or the deepest project checkout that holds
 * it. Null for any other folder.
 */
export const attributePath = (cwd: string, places: Places): Attribution | null => {
  const path = trimmed(cwd);
  const shared = trimmed(places.worktrees);
  if (path.startsWith(`${shared}/`)) {
    const [repo, name] = path.slice(shared.length + 1).split("/");
    const owner = places.projects.find(({ directory }) => folderName(directory) === repo);
    const task =
      owner === undefined || name === undefined
        ? undefined
        : worktreeTaskIds(name, owner.name).at(-1);
    if (owner !== undefined && task !== undefined) return { project: owner.name, task };
  }
  const checkouts = trimmed(places.checkouts);
  for (const kind of ["worktrees", "verify"] as const) {
    const root = `${checkouts}/${kind}`;
    if (!path.startsWith(`${root}/`)) continue;
    const [project, task] = path.slice(root.length + 1).split("/");
    if (project === undefined || project === "") return null;
    return {
      project,
      task: kind === "worktrees" && task !== undefined && task !== "" ? task : null,
    };
  }
  let best: { readonly name: string; readonly length: number } | null = null;
  for (const { name, directory } of places.projects) {
    const held = trimmed(directory);
    if (within(path, held) && (best === null || held.length > best.length))
      best = { name, length: held.length };
  }
  return best === null ? null : { project: best.name, task: null };
};

/** A leftover as read, before its size and age are added. */
export interface LeftoverFound {
  readonly pid: number;
  readonly cwd: string;
  readonly project: string;
  readonly task: string | null;
  readonly kind: LeftoverKind;
}

/** The suffix the kernel adds to a `/proc/<pid>/cwd` link whose folder was removed. */
const DELETED_SUFFIX = " (deleted)";

/**
 * The processes in no terminal's tree whose folder is a project or a worktree.
 * `cwds` holds the folder of each process that was asked; `skip` holds the
 * reader's own tree, which is never a leftover; `heavy` holds the pids of the
 * heavy runs that hold a slot, whose trees are `heavy` leftovers.
 *
 * Each leftover has a kind that says whether ending it is safe: `heavy` (a
 * heavy run or a child of one: it ends by itself), `orphan` (its folder was
 * removed, so nothing can use it) or `running` (anything else: a service, the
 * program the operator runs, a dev server; only its owner can say it is done).
 */
export const leftoversOf = (
  table: ProcTable,
  owners: ReadonlyMap<number, string>,
  cwds: ReadonlyMap<number, string>,
  places: Places,
  skip: ReadonlySet<number>,
  heavy: ReadonlyArray<number> = [],
): ReadonlyArray<LeftoverFound> => {
  const heavyTree = ownersOf(
    table,
    heavy.map((pid) => ({ pid, id: "heavy" })),
  );
  return [...cwds].flatMap(([pid, link]) => {
    if (owners.has(pid) || skip.has(pid) || !table.has(pid)) return [];
    const removed = link.endsWith(DELETED_SUFFIX);
    const cwd = removed ? link.slice(0, -DELETED_SUFFIX.length) : link;
    const where = attributePath(cwd, places);
    if (where === null) return [];
    const kind: LeftoverKind = heavyTree.has(pid) ? "heavy" : removed ? "orphan" : "running";
    return [{ pid, cwd, ...where, kind }];
  });
};

// ---- CPU --------------------------------------------------------------------

/** What a CPU figure needs from the earlier reading of one process. */
export interface CpuMark {
  readonly ticks: number;
  readonly start: number;
}

/**
 * CPU percent of each process present in both readings, 100 being one core.
 * A process whose start time changed is a reused pid and has no figure.
 */
export const cpuPercents = (
  before: ReadonlyMap<number, CpuMark>,
  table: ProcTable,
  elapsedMs: number,
  hz: number,
): ReadonlyMap<number, number> => {
  const percents = new Map<number, number>();
  if (elapsedMs <= 0) return percents;
  for (const row of table.values()) {
    const mark = before.get(row.pid);
    if (mark === undefined || mark.start !== row.start) continue;
    percents.set(row.pid, ((row.ticks - mark.ticks) / hz / (elapsedMs / 1000)) * 100);
  }
  return percents;
};

// ---- roll-up ----------------------------------------------------------------

export interface RollUpInput {
  readonly terminals: ReadonlyArray<{
    readonly address: string;
    readonly task: string | null;
    readonly project: string | null;
  }>;
  /** The terminal address each owned pid belongs to (`ownersOf`). */
  readonly owners: ReadonlyMap<number, string>;
  readonly table: ProcTable;
  /** Bytes by pid; a pid with none counts 0. */
  readonly pss: ReadonlyMap<number, number>;
  /** Null when there is no earlier reading to measure against. */
  readonly cpu: ReadonlyMap<number, number> | null;
  readonly leftovers: ReadonlyArray<LeftoverFound>;
  /** Boot time in epoch seconds, or null when unknown. */
  readonly btime: number | null;
  /** Clock ticks per second, the unit of `ProcRow.start`. */
  readonly hz: number;
}

const byPss = <T extends { readonly pss: number }>(rows: ReadonlyArray<T>): ReadonlyArray<T> =>
  [...rows].sort((a, b) => b.pss - a.pss);

/**
 * Every process counted once: into its terminal, and through the terminal into
 * its task and its project; a leftover counts into its project and task
 * directly. Terminals with no project count in no line.
 */
export const rollUp = (
  input: RollUpInput,
): {
  readonly terminals: ReadonlyArray<PowerTerminal>;
  readonly projects: ReadonlyArray<PowerLine>;
  readonly tasks: ReadonlyArray<PowerTask>;
  readonly leftovers: ReadonlyArray<PowerLeftover>;
} => {
  const pidsOf = new Map<string, number[]>();
  for (const [pid, address] of input.owners) {
    pidsOf.set(address, [...(pidsOf.get(address) ?? []), pid]);
  }
  const terminals = byPss(
    input.terminals.map((terminal): PowerTerminal => {
      const pids = pidsOf.get(terminal.address) ?? [];
      const processes = pids.map((pid) => ({
        pid,
        name: input.table.get(pid)?.name ?? "",
        pss: input.pss.get(pid) ?? 0,
      }));
      return {
        ...terminal,
        pss: processes.reduce((sum, found) => sum + found.pss, 0),
        cpu:
          input.cpu === null
            ? null
            : pids.reduce((sum, pid) => sum + (input.cpu?.get(pid) ?? 0), 0),
        processes: pids.length,
        top: byPss(processes).slice(0, 3),
      };
    }),
  );
  const leftovers = byPss(
    input.leftovers.map((found): PowerLeftover => ({
      pid: found.pid,
      name: input.table.get(found.pid)?.name ?? "",
      cwd: found.cwd,
      pss: input.pss.get(found.pid) ?? 0,
      project: found.project,
      task: found.task,
      kind: found.kind,
      since:
        input.btime === null
          ? null
          : input.btime * 1000 + ((input.table.get(found.pid)?.start ?? 0) * 1000) / input.hz,
    })),
  );
  const holders = [
    ...terminals.map(({ project, task, pss, cpu }) => ({ project, task, pss, cpu })),
    ...leftovers.map(({ project, task, pss }) => ({
      project,
      task,
      pss,
      cpu: input.cpu === null ? null : 0,
    })),
  ];
  const sum = (rows: ReadonlyArray<(typeof holders)[number]>) => ({
    pss: rows.reduce((total, row) => total + row.pss, 0),
    cpu: input.cpu === null ? null : rows.reduce((total, row) => total + (row.cpu ?? 0), 0),
  });
  const projects = [
    ...new Set(holders.flatMap(({ project }) => (project === null ? [] : [project]))),
  ];
  const tasks = [...new Set(holders.flatMap(({ task }) => (task === null ? [] : [task])))];
  return {
    terminals,
    projects: byPss(
      projects.map((project) => ({
        project,
        ...sum(holders.filter((held) => held.project === project)),
      })),
    ),
    tasks: byPss(
      tasks.map((task) => {
        const held = holders.filter((row) => row.task === task);
        return {
          task,
          project: held.find((row) => row.project !== null)?.project ?? null,
          ...sum(held),
        };
      }),
    ),
    leftovers,
  };
};

// ---- history ----------------------------------------------------------------

/** A graph point with the count of readings averaged into it. */
export interface HistoryPoint extends PowerSample {
  readonly n: number;
}

export interface HistoryLevel {
  readonly stepMs: number;
  readonly capacity: number;
  readonly points: ReadonlyArray<HistoryPoint>;
}

/** The graph's steps in milliseconds: 5 s, 1 min, 10 min, 1 h. */
export const HISTORY_STEPS = [5_000, 60_000, 600_000, 3_600_000];

/** Points kept per step. */
export const HISTORY_POINTS = 60;

export const emptyHistory = (
  steps: ReadonlyArray<number>,
  capacity: number,
): ReadonlyArray<HistoryLevel> => steps.map((stepMs) => ({ stepMs, capacity, points: [] }));

/**
 * A reading into each level: readings in the same step of the clock average
 * into one point, and a later step starts a new one. Bucketing by the clock,
 * not by count, keeps the spacing true when a wake ends a poll early.
 */
export const pushSample = (
  history: ReadonlyArray<HistoryLevel>,
  sample: PowerSample,
): ReadonlyArray<HistoryLevel> =>
  history.map((level): HistoryLevel => {
    const last = level.points.at(-1);
    const bucket = (at: number) => Math.floor(at / level.stepMs);
    if (last !== undefined && bucket(last.at) === bucket(sample.at)) {
      const n = last.n + 1;
      const mean = (before: number, now: number) => (before * last.n + now) / n;
      const merged: HistoryPoint = {
        at: sample.at,
        used: mean(last.used, sample.used),
        some: mean(last.some, sample.some),
        full: mean(last.full, sample.full),
        n,
      };
      return { ...level, points: [...level.points.slice(0, -1), merged] };
    }
    return { ...level, points: [...level.points, { ...sample, n: 1 }].slice(-level.capacity) };
  });

/**
 * The machine's CPU points the window bar's sparkline draws: one per reading
 * that measured CPU, the newest CPU_POINTS kept. Per reading, not per clock
 * step, so a point is one reading's busy share.
 */
export const CPU_POINTS = 30;

export const pushCpu = (
  history: ReadonlyArray<number>,
  cpu: number | null,
): ReadonlyArray<number> => (cpu === null ? history : [...history, cpu].slice(-CPU_POINTS));

export const historyView = (history: ReadonlyArray<HistoryLevel>): ReadonlyArray<PowerLevel> =>
  history.map(({ stepMs, points }) => ({
    stepMs,
    points: points.map(({ at, used, some, full }) => ({ at, used, some, full })),
  }));

// ---- kills ------------------------------------------------------------------

/** What an earlier reading knew of a process. */
export interface Seen {
  readonly name: string;
  readonly project: string | null;
  readonly task: string | null;
  readonly terminal: string | null;
}

/**
 * Kills matched to what earlier readings saw: the same pid under the same
 * name takes its project, task and terminal. Anything else is by name only.
 */
export const attributeOom = (
  kills: ReadonlyArray<Kill>,
  seen: ReadonlyMap<number, Seen>,
): ReadonlyArray<PowerKill> =>
  kills.map((kill): PowerKill => {
    const earlier = seen.get(kill.pid);
    return earlier !== undefined && earlier.name === kill.name
      ? {
          ...kill,
          project: earlier.project,
          task: earlier.task,
          terminal: earlier.terminal,
          how: "seen",
        }
      : { ...kill, project: null, task: null, terminal: null, how: "name only" };
  });
