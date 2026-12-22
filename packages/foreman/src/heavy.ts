/**
 * The pure rules of the heavy queue (`docs/heavy.md`): where each slot's lock
 * lives, who is next in line, what a holder or a ticket file says, the row a
 * finished run leaves, and the summary the floor draws. No I/O: `heavy-queue.ts`
 * does the locking and the process work.
 */
import { join } from "node:path";
import type { HeavyCommand, HeavyHolder, HeavyView, HeavyWaiter } from "./heavy-view.ts";

/** The lock file the operator's `heavy` script holds. Slot 0 is that file, so the two exclude each other. */
export const STOPGAP_LOCK = "heavy-run.lock";

/** Folder under the runtime directory that holds slot locks, holder files and tickets. */
export const HEAVY_FOLDER = "foreman-heavy";

/** The lock file of slot `slot` under the runtime directory `runtime`. */
export const slotFile = (runtime: string, slot: number): string =>
  slot === 0 ? join(runtime, STOPGAP_LOCK) : join(runtime, HEAVY_FOLDER, `slot-${slot}.lock`);

/**
 * The order to try `slots` slots in: those with no live holder first, so a
 * slot a holder file says is free costs one attempt, then the rest, because a
 * holder file may be missing for a lock someone else holds.
 */
export const slotOrder = (slots: number, held: ReadonlySet<number>): ReadonlyArray<number> => {
  const all = Array.from({ length: slots }, (_, slot) => slot);
  return [...all.filter((slot) => !held.has(slot)), ...all.filter((slot) => held.has(slot))];
};

/** Parses Linux's comma-separated CPU list, including ranges from Cpus_allowed_list. */
export const parseCpuList = (text: string): ReadonlyArray<number> => {
  const cpus = text.split(",").flatMap((part) => {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (range === null) return [];
    const first = Number(range[1]);
    const last = Number(range[2] ?? range[1]);
    return Number.isSafeInteger(first) && Number.isSafeInteger(last) && last >= first
      ? Array.from({ length: last - first + 1 }, (_, index) => first + index)
      : [];
  });
  return [...new Set(cpus)].sort((a, b) => a - b);
};

/** The contiguous, disjoint share of available CPUs assigned to one heavy slot. */
export const cpusForSlot = (
  cpus: ReadonlyArray<number>,
  slots: number,
  slot: number,
): ReadonlyArray<number> => {
  if (slots < 1 || slot < 0 || slot >= slots || cpus.length < slots) {
    throw new RangeError(
      `cannot assign slot ${slot} of ${slots} across ${cpus.length} available CPUs`,
    );
  }
  const base = Math.floor(cpus.length / slots);
  const extra = cpus.length % slots;
  const size = base + (slot < extra ? 1 : 0);
  const start = slot * base + Math.min(slot, extra);
  return cpus.slice(start, start + size);
};

/**
 * How a command that holds a slot is started: the environment that tells a
 * nested heavy call it already has one, and the argv that puts the command in
 * the measuring scope (the argv unchanged when no scope is available).
 */
export interface Launch {
  readonly env: Readonly<Record<string, string>>;
  readonly wrap: (argv: ReadonlyArray<string>) => ReadonlyArray<string>;
}

/** What a holder file or a ticket says about a run. */
export interface RunFacts {
  readonly pid: number;
  readonly cwd: string;
  readonly since: string;
  readonly command: string;
  readonly label: string | null;
}

export const holderText = (facts: RunFacts): string => JSON.stringify(facts);

/** The line the stopgap writes to `heavy-run.lock.holder`, so its waiters read who holds slot 0 here. */
export const stopgapLine = (facts: RunFacts): string => {
  const at = new Date(facts.since);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return `${facts.cwd} (pid ${facts.pid}, since ${clock}): ${facts.command}\n`;
};

const STOPGAP_HOLDER = /^(.*) \(pid (\d+), since ([^)]*)\): (.*)$/s;

/** A holder file's facts: foreman's JSON, or the stopgap's one line. Undefined when it is neither. */
export const parseHolder = (text: string): RunFacts | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("{")) return factsOf(trimmed);
  const line = STOPGAP_HOLDER.exec(trimmed);
  return line === null
    ? undefined
    : { cwd: line[1]!, pid: Number(line[2]), since: line[3]!, command: line[4]!, label: null };
};

const factsOf = (text: string): RunFacts | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const { pid, cwd, since, command, label } = value as Record<string, unknown>;
    return Number.isInteger(pid) &&
      typeof cwd === "string" &&
      typeof since === "string" &&
      typeof command === "string" &&
      (label === null || typeof label === "string")
      ? { pid: pid as number, cwd, since, command, label }
      : undefined;
  } catch {
    return undefined;
  }
};

/** A waiter's ticket. `name` sorts oldest first. */
export interface Ticket extends RunFacts {
  readonly name: string;
}

/**
 * The ticket file name: a zero-padded millisecond stamp, then the pid, then a
 * random suffix. Check blocks run inside one serve, so a pid alone is not
 * unique.
 */
export const ticketName = (ms: number, pid: number, suffix: string): string =>
  `${String(ms).padStart(13, "0")}-${pid}-${suffix}`;

export const parseTicket = (name: string, text: string): Ticket | undefined => {
  const facts = factsOf(text);
  return facts === undefined ? undefined : { name, ...facts };
};

/** Where a waiter stands in line. */
export interface Turn {
  /** 1-based among the waiters whose process still lives. */
  readonly position: number;
  readonly total: number;
  /** Only the oldest live ticket may take a slot, so a newcomer cannot pass a waiter. */
  readonly mayTry: boolean;
  /** Tickets of dead processes, for the waiter to remove. */
  readonly dead: ReadonlyArray<string>;
}

export const turnOf = (
  tickets: ReadonlyArray<Ticket>,
  mine: string,
  alive: (pid: number) => boolean,
): Turn => {
  const ordered = [...tickets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const live = ordered.filter((ticket) => ticket.name === mine || alive(ticket.pid));
  const position = live.findIndex((ticket) => ticket.name === mine) + 1;
  return {
    position,
    total: live.length,
    mayTry: position === 1,
    dead: ordered.filter((ticket) => !live.includes(ticket)).map((ticket) => ticket.name),
  };
};

const runLine = (facts: RunFacts) =>
  `${facts.cwd} (pid ${facts.pid}, since ${facts.since}): ${facts.command}${facts.label === null ? "" : ` [${facts.label}]`}`;

/** What a waiter prints to stderr: its place in line and what holds each slot. */
export const waitingMessage = (input: {
  readonly position: number;
  readonly total: number;
  readonly slots: number;
  readonly running: ReadonlyArray<HeavyHolder>;
}): string =>
  [
    `heavy: waiting, position ${input.position} of ${input.total}; ${input.running.length} of ${input.slots} slot${input.slots === 1 ? "" : "s"} busy:`,
    ...input.running.map((holder) => `  slot ${holder.slot}: ${runLine(holder)}`),
  ].join("\n");

/** The task whose worktree is on `branch`, or null when the branch is not a foreman task's. */
export const taskOfBranch = (branch: string | undefined): string | null =>
  branch?.startsWith("foreman/") ? branch.slice("foreman/".length) : null;

export const scopeUnit = (id: string): string => `foreman-heavy-${id}`;

/**
 * Where a scope's `memory.peak` is, by the unit name. The scope is started
 * under the user's service manager, so the path follows from the uid and the
 * unit alone and needs no pid.
 */
export const peakFile = (uid: number, unit: string): string =>
  `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}.scope/memory.peak`;

/** The row a finished run leaves in `heavy_runs`. */
export interface HeavyRunRow {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly exitCode: number;
  readonly wallMinutes: number;
  readonly waitedMinutes: number;
  /** Null when the run had no cgroup scope to read a peak from. */
  readonly peakBytes: number | null;
  readonly cwd: string;
  readonly project: string | null;
  readonly task: string | null;
  readonly command: string;
  readonly label: string | null;
  /** The tree the command ran on (`Repository.treeOf`); null where git could not say. */
  readonly tree: string | null;
  /**
   * The command's directory within its checkout (`git rev-parse --show-prefix`,
   * `""` at the root); null where git could not say. One tree holds many
   * directories, so a reuse matches on it.
   */
  readonly prefix: string | null;
  /** True for a row that reuses an earlier green run and ran nothing. */
  readonly reused: boolean;
}

export const heavyRow = (input: {
  readonly startedAt: Date;
  readonly endedAt: Date;
  readonly waitedMs: number;
  readonly exitCode: number;
  readonly peakBytes: number | null;
  readonly cwd: string;
  readonly project: string | null;
  readonly task: string | null;
  readonly argv: ReadonlyArray<string>;
  readonly label: string | null;
  readonly tree: string | null;
  readonly prefix: string | null;
}): HeavyRunRow => ({
  startedAt: input.startedAt.toISOString(),
  endedAt: input.endedAt.toISOString(),
  exitCode: input.exitCode,
  wallMinutes: (input.endedAt.getTime() - input.startedAt.getTime()) / 60_000,
  waitedMinutes: input.waitedMs / 60_000,
  peakBytes: input.peakBytes,
  cwd: input.cwd,
  project: input.project,
  task: input.task,
  command: input.argv.join(" "),
  label: input.label,
  tree: input.tree,
  prefix: input.prefix,
  reused: false,
});

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * Each command's recent runs as one line: the newest `perCommand` runs give
 * the p50 time and the largest peak. Commands are ordered by their latest end.
 */
export const summarizeRuns = (
  runs: ReadonlyArray<HeavyRunRow>,
  perCommand = 20,
): ReadonlyArray<HeavyCommand> => {
  const byCommand = new Map<string, Array<HeavyRunRow>>();
  for (const run of runs) byCommand.set(run.command, [...(byCommand.get(run.command) ?? []), run]);
  return [...byCommand]
    .map(([command, all]): HeavyCommand => {
      const recent = [...all]
        .sort((a, b) => (a.endedAt < b.endedAt ? 1 : a.endedAt > b.endedAt ? -1 : 0))
        .slice(0, perCommand);
      const peaks = recent.flatMap((run) => (run.peakBytes === null ? [] : [run.peakBytes]));
      const last = recent[0]!;
      return {
        command,
        project: last.project,
        runs: recent.length,
        p50Minutes: median(recent.map((run) => run.wallMinutes)),
        maxPeakBytes: peaks.length === 0 ? null : Math.max(...peaks),
        lastExit: last.exitCode,
        lastAt: last.endedAt,
      };
    })
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0));
};

/**
 * Whether a heavy command in one of `folders` ran inside `directory`: in it,
 * or in a folder below it.
 */
export const heavyUnder = (folders: ReadonlyArray<string>, directory: string): boolean =>
  folders.some((folder) => folder === directory || folder.startsWith(`${directory}/`));

/** The queue as the floor reads it, from the slot holders, the tickets and the recorded runs. */
export const viewOf = (input: {
  readonly slots: number;
  readonly holders: ReadonlyArray<RunFacts & { readonly slot: number }>;
  readonly tickets: ReadonlyArray<Ticket>;
  readonly alive: (pid: number) => boolean;
  readonly runs: ReadonlyArray<HeavyRunRow>;
}): HeavyView => ({
  slots: input.slots,
  running: input.holders
    .filter((holder) => input.alive(holder.pid))
    .map((holder): HeavyHolder => ({ ...holder }))
    .sort((a, b) => a.slot - b.slot),
  waiting: [...input.tickets]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .filter((ticket) => input.alive(ticket.pid))
    .map(({ name: _name, ...facts }): HeavyWaiter => facts),
  commands: summarizeRuns(input.runs),
});
