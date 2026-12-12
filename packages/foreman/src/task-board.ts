/**
 * The task board: what a front end shows and does with one project's tasks,
 * over foreman's own ports. The plugin host provides it to plugins as the
 * `Tracker` plugin service (`packages/foreman-plugins/src/foreman-tracker.ts`),
 * so a plugin never reads `~/.tasks` or runs a tracker's CLI.
 *
 * Every read and write goes through `ProjectTracker`, which routes by project
 * to the adapter its tracker has. What a project's tracker can do is read off
 * that adapter (`Tracker.supports`), never listed here. A dispatch is
 * `dispatchQueued`, the verb `foreman dispatch` runs: the operator's override,
 * which does not obey the step modes. `hold` says what a dispatch would
 * override, from the policy's own mode lookup, so a front end can ask first.
 */
import { Context, Effect, FileSystem, Layer, Option, Schema as S, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import {
  ItemType,
  Status,
  TASK_EVENTS,
  TASK_MACHINE,
  TaskEvent,
  transition,
  type Item,
} from "tasks";
import { dispatchQueued } from "./commands.ts";
import { Dispatcher, holdNotice, holdOf } from "./dispatcher/index.ts";
import { Fleet } from "./fleet.ts";
import { Paths } from "./paths.ts";
import type { Quota } from "./quota.ts";
import type { Logins } from "./logins.ts";
import { readPolicy } from "./policy-file.ts";
import { projectSet } from "./projects.ts";
import { TrackerError } from "./errors.ts";
import { uiServicesOn } from "./host.ts";
import { Tracker, type Support, type TaskEdit } from "./tracker.ts";

/** A board call failed: the tracker, the policy file or the dispatcher said why, or the policy refused. */
export class BoardError extends S.TaggedError<BoardError>()("BoardError", {
  detail: S.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** One task as the board shows it. */
export const BoardTask = S.Struct({
  id: S.String,
  project: S.String,
  type: ItemType,
  title: S.String,
  description: S.String,
  /** Empty when the task has none. */
  definitionOfDone: S.String,
  status: Status,
  /** 1 is high, 3 is low. */
  priority: S.Number,
  labels: S.Array(S.String),
  /** The epic the task sits under. */
  epic: S.Option(S.String),
  /** The status moves the task's status allows. A project's tracker may support fewer (`supports`). */
  moves: S.Array(TaskEvent),
});
export type BoardTask = typeof BoardTask.Type;

/** The task as the board shows it. */
export const boardTaskOf = (item: Item): BoardTask => ({
  id: item.id,
  project: item.project,
  type: item.type,
  title: item.title,
  description: item.description,
  definitionOfDone: Option.getOrElse(item.definitionOfDone, () => ""),
  status: item.status,
  priority: item.priority,
  labels: item.labels,
  epic: item.parent,
  moves: movesFrom(item.status),
});

/** The status moves the task machine takes from `status`; a derived `blocked` status takes none. */
export const movesFrom = (status: Status): ReadonlyArray<TaskEvent> =>
  status === "blocked"
    ? []
    : TASK_EVENTS.filter((event) => Option.isSome(transition(TASK_MACHINE, status, event)));

export interface NewTask {
  readonly project: string;
  readonly title: string;
  readonly description: string;
  readonly labels: ReadonlyArray<string>;
}

export class TaskBoard extends Context.Service<TaskBoard>()("TaskBoard", {
  make: Effect.gen(function* () {
    const tracker = yield* Tracker;
    const paths = yield* Paths;
    const files = yield* FileSystem.FileSystem;
    const fleet = yield* Fleet;
    // A dispatch builds the one-shot Dispatcher the UI server's row actions
    // build, from what this layer was built with.
    const needs = yield* Effect.context<DispatcherNeeds>();

    const failing = Effect.mapError(
      (error: { readonly message: string }) => new BoardError({ detail: error.message }),
    );

    /** The registered projects that take new work, by name. */
    const projects = readPolicy(paths.policy).pipe(
      Effect.provideService(FileSystem.FileSystem, files),
      failing,
      Effect.map(({ policy }) =>
        projectSet(policy)
          .filter((project) => !project.removing)
          .map((project) => project.name),
      ),
    );

    /** What `project`'s tracker can change, read off its adapter. */
    const supports = (project: string): Effect.Effect<Support, BoardError> =>
      tracker.supports(project).pipe(failing);

    /** `project`'s tasks and epics, read anew from its tracker. */
    const tasks = (project: string) =>
      tracker.refresh(project).pipe(
        Effect.andThen(tracker.list({ project })),
        Effect.map((items) => items.map(boardTaskOf)),
        failing,
      );

    /** The task's log, oldest first. */
    const logs = (task: string) =>
      tracker.logs(task).pipe(
        Effect.map((entries) =>
          [...entries].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
        ),
        failing,
      );

    const create = (task: NewTask) => tracker.add(task).pipe(failing);

    const edit = (task: string, change: TaskEdit) => tracker.edit(task, change).pipe(failing);

    const setPriority = (task: string, priority: number) =>
      tracker.setPriority(task, priority).pipe(failing);

    /** Replaces the task's labels. */
    const setLabels = (task: string, labels: ReadonlyArray<string>) =>
      tracker.relabel(task, () => labels).pipe(Effect.asVoid, failing);

    /** One status move, through the tracker's own write for it. */
    const writes = {
      open: tracker.reopen,
      start: tracker.claim,
      done: tracker.complete,
      cancel: tracker.cancel,
      propose: tracker.propose,
      draft: tracker.draft,
    } satisfies Record<TaskEvent, (task: string) => Effect.Effect<void, TrackerError>>;
    const move = (task: string, event: TaskEvent) => writes[event](task).pipe(failing);

    /**
     * Starts the task's author now: the verb `foreman dispatch` runs, the
     * operator's override. It ignores the step modes and pauses (a full fleet
     * still refuses); `hold` is how a front end learns what it overrides.
     */
    const dispatch = (task: string) =>
      Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        const started = yield* dispatchQueued(dispatcher, fleet, task, Option.none());
        return { rung: started.rung };
      }).pipe(Effect.provide(Dispatcher.Default), Effect.provideContext(needs), failing);

    /**
     * What the policy holds a queued task's next step with, as a sentence
     * ("the author step is ask for this task"), or none when its steps are on
     * or the task is not queued. Read through the dispatcher's own mode lookup
     * (`holdOf`), the one the tick plans with.
     */
    const hold = (task: string) =>
      Effect.gen(function* () {
        const dispatcher = yield* Dispatcher;
        yield* dispatcher.read;
        const state = yield* SubscriptionRef.get(dispatcher.state);
        return Option.fromNullishOr(state.queue.find((queued) => queued.id === task)).pipe(
          Option.flatMap((queued) => Option.fromNullishOr(holdOf(state, queued))),
          Option.map(holdNotice),
        );
      }).pipe(Effect.provide(Dispatcher.Default), Effect.provideContext(needs), failing);

    return {
      projects,
      supports,
      tasks,
      logs,
      create,
      edit,
      setPriority,
      setLabels,
      move,
      dispatch,
      hold,
    };
  }),
}) {
  /** Over the services of a host that runs on `fleet`; a test passes a fleet and logins of its own. */
  static readonly layerOn = <E, R, QE, QR, SE, SR, LE, LR>(
    fleet: Layer.Layer<Fleet, E, R>,
    quota: Layer.Layer<Quota, QE, QR>,
    sql: Layer.Layer<SqlClient.SqlClient, SE, SR>,
    logins: Layer.Layer<Logins, LE, LR>,
  ) => Layer.effect(this, this.make).pipe(Layer.provide(uiServicesOn(fleet, quota, sql, logins)));
}

/** What `Dispatcher.Default` needs, less what the board itself has in hand. */
type DispatcherNeeds = Layer.Services<typeof Dispatcher.Default>;
