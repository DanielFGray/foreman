/**
 * The factory: every project's work as a front end draws it, one box per
 * project with a lane per stage and a token per task, and a link between two
 * boxes for each project whose tasks wait for another's. Schemas only, with
 * no I/O, so a page or a mod can read them; `factory.ts` builds the value.
 */
import { Schema as S } from "effect";
import { BOARD_COLUMNS } from "./board-columns.ts";
import { HeavyView } from "./heavy-view.ts";
import { WireRef } from "./pipeline.ts";
import { Power } from "./power-view.ts";
import { DispatcherStatus } from "./published-schema.ts";
import { ChangesSummary } from "./task-changes-view.ts";

/** A box's lanes, left to right: tasks a blocker holds, then the board's columns. */
export const FACTORY_LANES = ["blocked", ...BOARD_COLUMNS] as const;
export type FactoryLane = (typeof FACTORY_LANES)[number];

/** What a token's colour says: its placement's state, or `blocked` and `landed`. */
export const TOKEN_STATES = [
  "blocked",
  "waiting",
  "running",
  "ended",
  "parked",
  "gone",
  "idle",
  "landed",
] as const;

/** A task another task waits for: its id, title, project and status. */
export const FactoryBlocker = S.Struct({
  key: S.String,
  label: S.String,
  project: S.String,
  status: S.String,
});
export type FactoryBlocker = typeof FactoryBlocker.Type;

export const FactoryToken = S.Struct({
  key: S.String,
  label: S.String,
  project: S.String,
  parent: S.NullOr(S.String),
  lane: S.Literals(FACTORY_LANES),
  state: S.Literals(TOKEN_STATES),
  /** The block the task stands at, or null for a blocked or landed task. */
  node: S.NullOr(S.String),
  /**
   * The wire the task arrived at `node` by: the `from` and `port` of a wire
   * of the project's drawing that enters `node`. Null when none does.
   */
  via: S.NullOr(WireRef),
  /** The unfinished tasks it waits for; empty outside the blocked lane. */
  waitsFor: S.Array(FactoryBlocker),
  /** The row actions it takes, as `foreman <action> <key>` names them. */
  actions: S.Array(S.String),
  url: S.NullOr(S.String),
  /** The hc terminal of the task's live agent, or null while it has none. */
  terminal: S.NullOr(S.String),
  /** ISO instant the task's open run started, or null: where its elapsed time counts from. */
  startedAt: S.NullOr(S.String),
  /**
   * What the task has changed since its base, committed and uncommitted
   * (`task-changes.ts`), or null for a task that has no work placed or whose
   * changes could not be read. The `TaskChanges` call lists the files.
   */
  changes: S.NullOr(ChangesSummary),
});
export type FactoryToken = typeof FactoryToken.Type;

/**
 * Why a pipeline stage is not moving, as the floor draws it. `no-power`: every
 * seat the stage's block may use is on a spent account, which `accounts` names
 * and `freeAt` (ISO, or null when unknown) says when it can run again. `no-input`:
 * no task stands at the stage. `output-full`: tasks stand at the stage but the
 * stage after it (`waitsOn`) cannot take them. `working`: a task stands at the
 * stage and it has power.
 */
export const Stall = S.Union([
  S.Struct({ _tag: S.Literal("working") }),
  S.Struct({
    _tag: S.Literal("no-power"),
    accounts: S.Array(S.String),
    freeAt: S.NullOr(S.String),
  }),
  S.Struct({ _tag: S.Literal("no-input") }),
  S.Struct({ _tag: S.Literal("output-full"), waitsOn: S.Literals(["author", "review"]) }),
]);
export type Stall = typeof Stall.Type;

/**
 * One project. `column` and `row` place it on the floor: a box sits one
 * column right of every box it waits for. Only registered projects have a box.
 */
export const FactoryBox = S.Struct({
  project: S.String,
  column: S.Int,
  row: S.Int,
  /** The project's registered checkout. */
  directory: S.String,
  /** Why the project's pipeline cannot run, or empty when it runs. */
  stopped: S.Array(S.String),
  /** Why the project's tracker did not answer, or null. */
  unreachable: S.NullOr(S.String),
  tokens: S.Array(FactoryToken),
  /** Why each stage of the project's line stands still (`Stall`). */
  stalls: S.Struct({ queue: Stall, author: Stall, review: Stall }),
});
export type FactoryBox = typeof FactoryBox.Type;

/** `count` tasks of project `from` wait for tasks of project `to`. */
export const FactoryLink = S.Struct({ from: S.String, to: S.String, count: S.Int });
export type FactoryLink = typeof FactoryLink.Type;

/**
 * What an alert is about, so the floor can mark it where it stands: `task`
 * (the key is a token on the floor), `line` (the project's line) or `floor`
 * (the whole factory, or a row the floor does not draw).
 */
export const ALERT_SCOPES = ["task", "line", "floor"] as const;

/** Something that needs the operator, with the actions that answer it. */
export const FactoryAlert = S.Struct({
  scope: S.Literals(ALERT_SCOPES),
  key: S.NullOr(S.String),
  project: S.NullOr(S.String),
  text: S.String,
  detail: S.NullOr(S.String),
  actions: S.Array(S.String),
  protectedHold: S.optional(S.String),
});
export type FactoryAlert = typeof FactoryAlert.Type;

/** One account's usage windows, for the quota meters. */
export const FactoryMeter = S.Struct({
  /** The account's name, derived from the harnesses' logins (`anthropic subscription`). */
  account: S.String,
  plan: S.NullOr(S.String),
  unreadable: S.NullOr(S.String),
  windows: S.Array(
    S.Struct({ window: S.String, usedPercent: S.Finite, resetsAt: S.NullOr(S.String) }),
  ),
});
export type FactoryMeter = typeof FactoryMeter.Type;

export const FactoryView = S.Struct({
  observedAt: S.NullOr(S.String),
  dispatcher: S.NullOr(DispatcherStatus),
  paused: S.Boolean,
  slots: S.Int,
  /** Agents running now, against `slots`. */
  running: S.Int,
  availableMemory: S.NullOr(S.Finite),
  /**
   * RAM as power: what each terminal, task and project line holds, the
   * leftovers, memory pressure and kills (`power-view.ts`). Null when unread.
   */
  power: S.NullOr(Power),
  lanes: S.Array(S.Literals(FACTORY_LANES)),
  boxes: S.Array(FactoryBox),
  links: S.Array(FactoryLink),
  alerts: S.Array(FactoryAlert),
  meters: S.Array(FactoryMeter),
  /** The machine-wide heavy queue: what holds each slot, who waits, and what past runs cost. */
  heavy: HeavyView,
});
export type FactoryView = typeof FactoryView.Type;
