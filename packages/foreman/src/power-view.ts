/**
 * The power reading: how much of the machine's RAM each terminal, task and
 * project holds, what runs outside any terminal, and how hard the machine is
 * pressed. Schemas only, with no I/O, so a page or a mod can read them;
 * `power.ts` holds the pure rules and `machine.ts` takes the reading.
 *
 * Memory is PSS (proportional set size): a page that n processes share counts
 * 1/n in each, so the figures add up to what the machine really spends. Where
 * PSS cannot be read, RSS stands in. Times are epoch milliseconds. CPU 100 is
 * one busy core.
 */
import { Schema as S } from "effect";

/** One process of a terminal's tree. */
export const PowerProcess = S.Struct({
  pid: S.Int,
  /** The kernel's name for it (`comm`), at most 15 characters. */
  name: S.String,
  pss: S.Finite,
});
export type PowerProcess = typeof PowerProcess.Type;

/**
 * A live terminal of this host and its process tree, each process counted in
 * the nearest terminal above it. `cpu` is null until two readings of the same
 * Machine exist.
 */
export const PowerTerminal = S.Struct({
  address: S.String,
  /** The task whose agent it is (`fm.task`), or whose worktree it stands in; null for a hand terminal. */
  task: S.NullOr(S.String),
  /** The project whose checkout holds its folder, or null when none does. */
  project: S.NullOr(S.String),
  pss: S.Finite,
  cpu: S.NullOr(S.Finite),
  processes: S.Int,
  /** The three processes of the tree that hold most. */
  top: S.Array(PowerProcess),
});
export type PowerTerminal = typeof PowerTerminal.Type;

/**
 * What a project line holds: its terminals plus its leftovers. A terminal
 * with no project counts in none.
 */
export const PowerLine = S.Struct({ project: S.String, pss: S.Finite, cpu: S.NullOr(S.Finite) });
export type PowerLine = typeof PowerLine.Type;

/** What a task holds: its terminals plus the leftovers in its worktree. */
export const PowerTask = S.Struct({
  task: S.String,
  project: S.NullOr(S.String),
  pss: S.Finite,
  cpu: S.NullOr(S.Finite),
});
export type PowerTask = typeof PowerTask.Type;

/** Whether ending a leftover is safe: see `PowerLeftover.kind`. */
export const LeftoverKind = S.Literals(["heavy", "orphan", "running"]);
export type LeftoverKind = typeof LeftoverKind.Type;

/**
 * A process in no live terminal's tree whose folder is a project checkout or
 * a foreman worktree: the work left running after its terminal ended.
 */
export const PowerLeftover = S.Struct({
  pid: S.Int,
  name: S.String,
  cwd: S.String,
  pss: S.Finite,
  project: S.NullOr(S.String),
  /** The task whose worktree the folder is, or null for a project's own checkout. */
  task: S.NullOr(S.String),
  /**
   * `orphan`: its folder was removed, so ending it is safe. `heavy`: a heavy
   * run or its child, which ends by itself. `running`: anything else (a
   * service, the plugin host); only its owner can say it is done.
   */
  kind: LeftoverKind,
  /** When the process started, or null when the machine's boot time is unknown. */
  since: S.NullOr(S.Finite),
});
export type PowerLeftover = typeof PowerLeftover.Type;

/** One point of the graph: the mean of the readings in its step. */
export const PowerSample = S.Struct({
  at: S.Finite,
  /** Bytes in use (total minus available). */
  used: S.Finite,
  /** Memory pressure `some avg10`, percent of time some task stalled; 0 where the kernel gives none. */
  some: S.Finite,
  /** Memory pressure `full avg10`, percent of time all tasks stalled; 0 where the kernel gives none. */
  full: S.Finite,
});
export type PowerSample = typeof PowerSample.Type;

/**
 * Points spaced at least `stepMs` apart, oldest first. A reading that comes
 * slower than a step gives one point per reading.
 */
export const PowerLevel = S.Struct({ stepMs: S.Int, points: S.Array(PowerSample) });
export type PowerLevel = typeof PowerLevel.Type;

/**
 * A kernel kill for lack of memory. The kernel's log names the process and
 * its size, not its folder, and the process is gone. `how` says where the
 * project, task and terminal came from: `seen` when an earlier reading of this
 * Machine saw that pid under that name, `name only` when nothing better
 * exists (then all three are null: unknown, not none).
 */
export const PowerKill = S.Struct({
  at: S.Finite,
  pid: S.Int,
  name: S.String,
  /** Anonymous plus file resident bytes the kernel reported, or null. */
  bytes: S.NullOr(S.Finite),
  project: S.NullOr(S.String),
  task: S.NullOr(S.String),
  terminal: S.NullOr(S.String),
  how: S.Literals(["seen", "name only"]),
});
export type PowerKill = typeof PowerKill.Type;

/** The machine: its RAM, its memory pressure (the brownout signal), its load and its CPU. */
export const PowerMachine = S.Struct({
  total: S.Finite,
  /** Null where the kernel offers no pressure file. */
  psi: S.NullOr(S.Struct({ some: S.Finite, full: S.Finite })),
  load: S.NullOr(S.Struct({ one: S.Finite, five: S.Finite, fifteen: S.Finite })),
  /** Percent of all cores busy since the last reading; null on the first. */
  cpu: S.NullOr(S.Finite),
  /** The `cpu` of recent readings, oldest first; empty until one reading measures CPU. */
  cpuHistory: S.Array(S.Finite),
});
export type PowerMachine = typeof PowerMachine.Type;

export const Power = S.Struct({
  machine: PowerMachine,
  /** Biggest first. */
  terminals: S.Array(PowerTerminal),
  projects: S.Array(PowerLine),
  tasks: S.Array(PowerTask),
  leftovers: S.Array(PowerLeftover),
  /**
   * Used memory and pressure over time at the 5 s, 1 min, 10 min and 1 h
   * steps. A measurement of this process, not state: a restart starts empty.
   */
  history: S.Array(PowerLevel),
  /** Kills in the last hour, newest first; null when the kernel log could not be read. */
  kills: S.NullOr(S.Array(PowerKill)),
});
export type Power = typeof Power.Type;
