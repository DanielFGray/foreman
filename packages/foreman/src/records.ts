import { Context, Effect, Layer, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { heavyEndedSince } from "./heavy-records.ts";
import {
  RED_TARGET_LABEL,
  Runs,
  Tasks,
  type Charge,
  type CommitRangeInput,
  type Ending,
  type HandRunInput,
  type Item as TaskItem,
  type LogEntry,
  type Role,
  type FleetEventRecord,
  type Run,
  type Usage,
} from "tasks";
import type { AgentIdentity, AgentRole } from "./fleet.ts";
import { usageWallScopeOf, type Seat, type UsageWallScope } from "./ladder.ts";
import { seatOf, type Seats } from "./reviewers.ts";
import type { Row } from "./run-step.ts";
import { EventKind, oneLine } from "./fleet-events.ts";
import { refusalOf } from "./run-fence.ts";
import { ProjectTracker, Tracker, type TrackedLog } from "./tracker.ts";
import { TrackerError } from "./errors.ts";
import { RecordsError } from "./errors.ts";

export type { Status as TaskStatus } from "tasks";

/**
 * A task as foreman reads it: the tracker's item, the runs on it oldest first,
 * the rungs charged with failing it, whether it is parked for the operator,
 * and the tip of its branch.
 *
 * The tip is not in the store. The dispatcher's observation stamps it from git,
 * because an approval is bound to the commit the reviewer read (`lap.ts`); a
 * task read any other way has none.
 */
export interface Item extends TaskItem {
  readonly runs: ReadonlyArray<Run>;
  readonly charges: ReadonlyArray<Charge>;
  /** Why the task is parked for the operator; empty when the task is free. */
  readonly parked: string | undefined;
  readonly tip: string | undefined;
}

/** The task a records write is about, and its project, which its events name. */
export type Subject = Pick<Item, "id" | "project">;

/** A fleet event as the log holds it; the UI server adds the subject's terminal. */
export interface LoggedEvent extends Omit<FleetEventRecord, "kind"> {
  readonly kind: EventKind;
}

/** The endings a release closes a task's open runs with, per role. */
export interface Endings {
  readonly author?: Ending;
  readonly review?: Ending;
}

/** The statuses of a task released to the queue: `blocked` is a remote tracker's open task with an open blocker. */
const UNCLAIMED: ReadonlySet<string> = new Set(["open", "blocked"]);

/**
 * Foreman's records of the work: the runs on each task (who worked it, on
 * which rung, how it ended, on which commit), the rungs charged with failing
 * it, and the tasks parked for the operator. Reads join the tracker's tasks
 * with these records; the one label foreman still writes is a diagnostic
 * intervention's.
 *
 * The records live in the task store's database, keyed by task id, so a
 * tracker carries only task state. A records
 * write that goes with a status move (closing runs as a task is released or
 * completed) runs both in one transaction on that connection. This is atomic
 * only for a tasks project, whose `TasksTracker` writes on the same connection,
 * which `layer` guarantees by building the two from one store.
 */
export class Records extends Context.Service<Records>()("Records", {
  make: Effect.gen(function* () {
    const tracker = yield* Tracker;
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* Runs;

    /** Runs a records write, naming the operation in its failure. */
    const as =
      (command: string) =>
      <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, RecordsError | TrackerError> =>
        effect.pipe(
          Effect.mapError((cause) =>
            cause instanceof TrackerError
              ? cause
              : new RecordsError({
                  command,
                  detail:
                    typeof cause === "object" && cause !== null && "detail" in cause
                      ? String(cause.detail)
                      : String(cause),
                }),
          ),
        );

    /** Runs records writes and status moves as one transaction. */
    const together = <A, E>(command: string, effect: Effect.Effect<A, E>) =>
      sql.withTransaction(effect).pipe(as(command));

    /** Closes the task's open runs with these endings; `commit` is the branch tip they leave. */
    const endRuns = (
      task: string,
      endings: {
        readonly author?: Ending;
        readonly review?: Ending;
        readonly commit?: string | undefined;
      },
    ) => together(`end runs of ${task}`, runs.closeOpenRuns(task, endings));

    /** The tasks with their runs and charges, oldest first, and their parks. */
    const withRuns = (
      items: ReadonlyArray<TaskItem>,
    ): Effect.Effect<ReadonlyArray<Item>, RecordsError | TrackerError> => {
      const ids = items.map((item) => item.id);
      return Effect.all([runs.runsOf(ids), runs.chargesOf(ids), runs.parksOf(ids)]).pipe(
        Effect.map(([found, charged, parked]) =>
          items.map((item): Item => ({
            ...item,
            runs: found.get(item.id) ?? [],
            charges: charged.get(item.id) ?? [],
            parked: parked.get(item.id),
            tip: undefined,
          })),
        ),
        as("read runs"),
      );
    };

    /** Drops every label of the named kinds, whatever value each carries, then adds `added`. */
    const replaceKinds = (task: string, kinds: ReadonlyArray<string>, ...added: Array<string>) =>
      tracker
        .relabel(task, (labels) => [
          ...labels.filter((label) => !kinds.includes(kindOf(label))),
          ...added,
        ])
        .pipe(Effect.asVoid);

    /**
     * One task, or nothing when the tracker has no such task.
     *
     * "There is no such task" is an answer about the world, not a failure to
     * read it, and the two must not collapse: a workspace whose task was
     * deleted is residue to surface, while a tracker that would not answer says
     * nothing at all and must leave the workspace alone.
     */
    const lookup = (task: string) =>
      tracker.lookup(task).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed(Option.none<Item>()),
            onSome: (item) => withRuns([item]).pipe(Effect.map(([found]) => Option.some(found!))),
          }),
        ),
      );

    /** One task, failing when the tracker has no such task. */
    const show = (task: string) =>
      lookup(task).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              new TrackerError({ command: `show ${task}`, detail: "no such task in the store" }),
            onSome: Effect.succeed,
          }),
        ),
      );

    /** Closes the task's open runs with these endings, `released` by default, and requeues it. */
    const releasing = (task: string, endings: Endings) =>
      runs
        .closeOpenRuns(task, {
          author: endings.author ?? "released",
          review: endings.review ?? "released",
        })
        .pipe(Effect.andThen(tracker.reopen(task)));

    /**
     * Returns a task to the queue and closes its open runs in one transaction,
     * each `released` unless `endings` names another. An exit an agent named
     * stands. A task already open stays open, and its runs still close.
     *
     * A reviewer that is over and a task that is open is exactly the shape a
     * rejection leaves, so a review run left open on a requeued task would
     * make the settle loop climb a rung for a rejection nobody gave. Closed,
     * the run is not the task's reviewer.
     */
    const release = (task: string, endings: Endings = {}) =>
      together(`release ${task}`, releasing(task, endings));

    /** The items that belong to one epic. */
    const children = (epic: string) =>
      tracker.list({ parent: epic }).pipe(Effect.flatMap(withRuns));

    /**
     * One project's tasks in a given status.
     *
     * Tasks only. An epic is a container that stays `in_progress` for as long
     * as it has children, so an unfiltered status query returns every epic in
     * the backlog as an ancient claim with no worker behind it — and the sweep
     * dutifully hands them all back.
     */
    const byStatus = (project: string, status: "in_progress" | "done") =>
      tracker.list({ project, status, type: "task" }).pipe(Effect.flatMap(withRuns));

    return {
      show,
      lookup,

      /**
       * Writes one row of the joint table (`stepOf` in `run-step.ts`) in one
       * transaction. The records go first and the status move last, because a
       * tracker may share no transaction with them: a landing whose completion
       * fails then leaves a claimed task with a landed author run, and the next
       * landing finds the branch in the checkout and completes it. Charges go
       * after a check run and before a new run, because a charge records the
       * newest run on the task when it is written.
       */
      write: ({ id: task, project }: Subject, row: Row) =>
        together(
          `write ${task}`,
          Effect.gen(function* () {
            if (row.clearPark !== undefined) {
              const parks = yield* runs.parksOf([task]);
              if (parks.get(task) !== row.clearPark) {
                return yield* new RecordsError({
                  command: `write ${task}`,
                  detail: "the park changed; read the current attention row",
                });
              }
              yield* runs.unpark(task);
            }
            if (row.close !== undefined) yield* runs.closeOpenRuns(task, row.close);
            if (row.exit !== undefined)
              yield* runs.recordExit(task, {
                run: row.exit.run,
                ending: row.exit.ending,
                commit: row.exit.commit,
                notes: Option.getOrUndefined(row.exit.notes),
                range: row.exit.range,
              });
            if (row.check !== undefined) yield* runs.recordCheck(row.check);
            if (row.landing !== undefined) yield* runs.recordLanding(row.landing);
            if (row.submission !== undefined) yield* runs.recordSubmission(row.submission);
            if (row.verdict !== undefined) yield* runs.recordVerdict(row.verdict);
            for (const rung of row.charges) yield* runs.charge(task, rung);
            if (row.park !== undefined) yield* runs.park(task, row.park);
            if (row.open !== undefined) yield* runs.openRun(row.open);
            if (row.land !== undefined) yield* runs.landAuthorRun(task, row.land === "answered");
            for (const line of row.feed) yield* runs.recordEvent({ ...line, task, project });
            if (row.move === "complete") yield* tracker.complete(task);
            if (row.move === "claim") {
              if (row.submission !== undefined) {
                const item = yield* tracker.lookup(task);
                if (Option.exists(item, (found) => found.status === "proposed"))
                  yield* tracker.reopen(task);
              }
              yield* tracker.claim(task);
            }
            if (row.move === "reopen") yield* tracker.reopen(task);
          }).pipe(Effect.asVoid),
        ),

      /**
       * The latest start of each seat, per role: the turn order of the rungs
       * inside a level (`authorFor`) and of the reviewers (`reviewerFor`).
       */
      lastStarts: Effect.all({
        author: runs.lastStarts("author"),
        review: runs.lastStarts("review"),
      }).pipe(as("read run starts")),

      /** The runs of these tasks, with their times, oldest first, in one read. */
      history: (tasks: ReadonlyArray<string>) => runs.recordsOf(tasks).pipe(as("read run history")),

      /** The folders of the heavy commands that ended at or after `since`. */
      heavyEndedSince: (since: Date) =>
        heavyEndedSince(since).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          as("read heavy runs"),
        ),

      /** The runs that wrote a commit, by hash prefix, else by the patches in `patchIds`. */
      runsOfCommit: (prefix: string, patchIds: ReadonlyArray<string>) =>
        runs.runsOfCommit(prefix, patchIds).pipe(as("read the runs of a commit")),

      /** What a run recorded of its work, or nothing when the run does not exist. */
      commitsOfRun: (id: number) => runs.commitsOfRun(id).pipe(as("read a run's commits")),

      /** Author runs with a stored commit and no recorded range: what the backfill seeds. */
      unrecordedCommits: runs.unrecordedCommits.pipe(as("read the runs without commits")),

      /** Records the commits of a run written before ranges were kept. */
      recordCommits: (id: number, range: CommitRangeInput) =>
        runs.recordCommits(id, range).pipe(as("record a run's commits")),

      /** The runs that closed at or after `since`: see `Runs.closedSince`. */
      closedSince: (since: Date) => runs.closedSince(since).pipe(as("read closed runs")),

      /**
       * The fleet's events (`docs/design/events.md`), oldest first: the newest
       * `limit` of them, or every one after the event with id `after`.
       */
      newestEvents: (limit: number) =>
        runs.newestEvents(limit).pipe(Effect.flatMap(feedEvents), as("read fleet events")),
      eventsAfter: (after: number) =>
        runs.eventsAfter(after).pipe(Effect.flatMap(feedEvents), as("read fleet events")),

      /** A run a person or agent ran outside the dispatcher, closed and with its defects: see `Runs.recordHandRun`. */
      recordHandRun: (run: HandRunInput) => runs.recordHandRun(run).pipe(as("record run")),

      /** A task with its log, for a reader showing it whole. */
      detail: (task: string) =>
        Effect.all([lookup(task), tracker.logs(task)]).pipe(
          Effect.map(([item, logs]) =>
            Option.map(item, (found): TaskDetail => ({ ...found, logs })),
          ),
        ),

      /** Unblocked, unclaimed tasks, in every project or in one. */
      ready: (project: Option.Option<string>) =>
        tracker.ready(Option.getOrUndefined(project)).pipe(Effect.flatMap(withRuns)),

      /**
       * The epics being driven that these tasks sit under, each with its
       * direct children.
       *
       * Only an epic with a task in hand can change that task's rank, so the
       * children of every other epic are not read.
       */
      epicsOver: (over: ReadonlyArray<{ readonly parent: Option.Option<string> }>) =>
        tracker.list({ status: "in_progress", type: "epic" }).pipe(
          Effect.flatMap(withRuns),
          Effect.flatMap((epics) =>
            Effect.forEach(
              epics.filter((epic) => over.some((task) => Option.contains(task.parent, epic.id))),
              (epic) =>
                tracker
                  .list({ parent: epic.id })
                  .pipe(Effect.map((items): EpicProgress => ({ epic, children: items }))),
              { concurrency: "unbounded" },
            ),
          ),
        ),

      /**
       * Every completed task in one project.
       *
       * The tracker has no limit, so the caller filters this to recent work by
       * `lastActivityAt`; nothing above this file decides what "recent" is.
       */
      landed: (project: string) => byStatus(project, "done"),

      /**
       * Claimed tasks in one project. A task under review is still
       * `in_progress`; the dispatcher splits the list by placement.
       */
      claimed: (project: string) => byStatus(project, "in_progress"),

      /**
       * Every claimed task the trackers can see, across projects.
       *
       * The reading that finds mid-pipeline work in a project whose last
       * space has closed: that project is outside the managed set, so a
       * per-project claim query never asks for it. The
       * tasks store answers for every local project in one join; other
       * trackers ride `policy.projects` the same way `ready` does.
       */
      claimedEverywhere: tracker
        .list({ status: "in_progress", type: "task" })
        .pipe(Effect.flatMap(withRuns)),

      /**
       * Every unclaimed task with a park: released to the queue and parked, as
       * a task whose blocked run waits on another task is. The store's `ready`
       * leaves out a task with an open blocker, so without this read such a
       * task is on no list while it waits. A remote tracker reports that task
       * as `blocked`, the tasks store as `open`. A task its tracker will not
       * read is left out, as `ready` leaves out a project whose tracker does
       * not answer, so one tracker cannot stop the reading of the others.
       */
      parkedOpen: runs.parkedTasks.pipe(
        Effect.flatMap((ids) =>
          Effect.forEach(ids, (id) =>
            tracker
              .lookup(id)
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(`parked ${id} left out: ${error.message}`).pipe(
                    Effect.as(Option.none<TaskItem>()),
                  ),
                ),
              ),
          ),
        ),
        Effect.map((found) =>
          found.flatMap((item) =>
            Option.isSome(item) && UNCLAIMED.has(item.value.status) ? [item.value] : [],
          ),
        ),
        Effect.flatMap(withRuns),
      ),

      children,

      /**
       * Stores the harness session id the lap's author ran in, found after it
       * started; a correction round resumes it.
       */
      recordSession: (task: string, role: AgentRole, session: string) =>
        runs.recordSession(task, role, session).pipe(as(`record session ${task}`)),

      /**
       * Counts one more correction round sent to the current author, for the
       * `rounds` statistic the model views average; the limit reads the
       * correction runs themselves (`roundsOf`).
       */
      countRound: (task: string) => runs.addRound(task).pipe(as(`count round ${task}`)),

      /**
       * Records the usage wall a harness reported on the task's open run of
       * this role (`foreman wall`); settle reads it to end the run `walled`.
       * A caller that names its run (`run`) writes only while that run is
       * open, and the answer says whether the write landed (`"stale"` if not).
       */
      recordWall: (task: string, role: AgentRole, reason: string, run?: number) =>
        runs.recordWall(task, role, reason, run).pipe(as(`record wall ${task}`)),
      /**
       * Records when the run's harness reported its turn ended, or clears it
       * (`at === null`) when the next turn starts (`foreman turn`). Fenced by
       * `run` like `recordWall`.
       */
      recordTurn: (task: string, role: AgentRole, at: Date | null, run?: number) =>
        runs.recordTurn(task, role, at, run).pipe(as(`record turn ${task}`)),
      recordUsage: (task: string, role: AgentRole, usage: Usage, run?: number) =>
        runs.recordUsage(task, role, usage, run).pipe(as(`record usage ${task}`)),

      /**
       * Appends the note of the agent launched for `run` to its task's log, if
       * that run still makes a `log` write (`refusalOf`); otherwise appends the
       * refusal's audit line instead, and answers it. The read of the runs and
       * the write are one transaction, so with a tracker in foreman's own
       * store a run taken between the two never leaves its note. A tracker on
       * another service shares no transaction: there the gap is one request.
       */
      logFromRun: (task: string, run: number, note: string) =>
        together(
          `log ${task}`,
          Effect.gen(function* () {
            const refusal = refusalOf((yield* show(task)).runs, run, "log");
            yield* tracker.log(task, refusal ?? note);
            return refusal;
          }),
        ),

      /**
       * Ends the task's open review run with a reason the reviewer did not
       * state itself; an exit the reviewer named stands.
       */
      endReview: (task: string, ending: Ending) => endRuns(task, { review: ending }),

      /** Closes the task's open runs that have an ending here, keeping the endings agents wrote. */
      endRuns,

      /**
       * Takes back a dispatch whose agent never started: deletes the open run
       * of that role, and for an author returns the task to the queue in the
       * same transaction, with the feed's `returned` event. The agent never
       * ran, so the run never happened; its `dispatched` event stays, because
       * foreman did dispatch it.
       */
      abandon: ({ id: task, project }: Subject, role: Role) =>
        together(
          `abandon ${role} of ${task}`,
          runs.deleteOpenRunOf(task, role).pipe(
            Effect.andThen(
              role === "author"
                ? runs
                    .recordEvent({
                      kind: "returned",
                      task,
                      project,
                      text: oneLine("its author did not start"),
                    })
                    .pipe(Effect.andThen(tracker.reopen(task)))
                : Effect.void,
            ),
          ),
        ),

      /**
       * Takes back a correction round whose agent never started: deletes its
       * open run. The task keeps its status, because a round claims nothing.
       */
      abandonRound: ({ id: task }: Subject) =>
        runs.deleteOpenRunOf(task, "author").pipe(as(`abandon round of ${task}`)),

      release,

      /**
       * Releases the task, as `release` does, and parks it in the operator's
       * column, in one transaction: whatever the ladder would say, a person
       * decides what comes next.
       */
      park: ({ id: task, project }: Subject, reason: string, endings: Endings = {}) =>
        together(
          `park ${task}`,
          runs.park(task, reason).pipe(
            Effect.andThen(
              runs.recordEvent({
                kind: "parked",
                task,
                project,
                text: oneLine(reason),
              }),
            ),
            Effect.andThen(releasing(task, endings)),
          ),
        ),

      /**
       * Records that a rung was tried on this task and was not enough.
       *
       * Durable rather than in foreman's memory, because this is exactly what
       * the next dispatch — possibly days later, possibly after a restart —
       * reads to decide which model gets the work. It names the rung that
       * failed, never the one that runs next: what runs next depends on which
       * rungs are configured and paid for at the moment of dispatch, and a task
       * that stated that in advance would be stranded by a config edit or a
       * spent account.
       *
       * The charge also ends the rung's attempt count (`attemptsOf`): the count
       * decides when the rung is spent, and a task lowered back onto that rung
       * must not inherit a verdict it has not earned again.
       */
      markFailure: (task: string, rung: string) =>
        runs.charge(task, rung).pipe(as(`charge ${rung} on ${task}`)),

      /**
       * Takes back the record that one rung failed this task.
       *
       * The operator's correction, and only ever theirs: foreman writes failure
       * evidence and never unwrites it. A rung is only as good as what wrote
       * it, and a crash, an OOM or a killed run all write one that nothing
       * earned — so removing the highest failure is exactly "that climb was not
       * deserved", and the work drops back to the model below.
       */
      clearFailure: (task: string, rung: string) =>
        runs.forgive(task, rung).pipe(as(`forgive ${rung} on ${task}`)),

      /** Puts a parked task back in the queue at the rung it had earned. */
      unpark: (task: string) => runs.unpark(task).pipe(as(`unpark ${task}`)),

      markDiagnostic: (task: string, intent: DiagnosticIntent) =>
        replaceKinds(task, [DIAGNOSING], `${DIAGNOSING}:${intent}`),

      clearDiagnostic: (task: string) => replaceKinds(task, [DIAGNOSING]),
    } as const;
  }),
}) {
  /**
   * Records, the run records and the tasks tracker over one store connection,
   * which the caller provides once. The services come out, and they share that
   * connection, which is what makes `together` atomic across them.
   */
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provideMerge(Runs.layerSql.pipe(Layer.provideMerge(Tasks.layerSql))),
    Layer.provideMerge(ProjectTracker),
  );
}

/**
 * An epic being driven, and its direct children: how close it is to done.
 *
 * The children are the tracker's items without their run records: progress
 * reads each child's id and status, and joining the runs, charges and parks of
 * every child of every driven epic is most of what reading an epic cost.
 */
export interface EpicProgress {
  readonly epic: Item;
  readonly children: ReadonlyArray<Pick<TaskItem, "id" | "status">>;
}

/** One task as a reader shows it whole: the item and its log. */
export interface TaskDetail extends Item {
  readonly logs: ReadonlyArray<TrackedLog>;
}

/**
 * Stable audit entry for one agent attempt on a task.
 *
 * Names the rung rather than the harness, because two rungs can share a
 * harness and differ only in model — `opencode` would say nothing about which
 * one ran. The model herdr observed is preferred over the one foreman asked
 * for, so a harness that ignored the request is visible in the log rather than
 * hidden behind foreman's intention.
 */
export const agentLog = (role: AgentRole, rung: Seat, agent: AgentIdentity): string =>
  `${agentLogHead(role)}${rung.name} (${agent.model ?? rung.model ?? rung.harness})`;

const agentLogHead = (role: AgentRole): string => `foreman: ${role} assigned to `;

/** Whether a log line is one `agentLog` wrote: a dispatch that started. */
export const isAgentLog = (message: string): boolean =>
  (["author", "review"] as const).some((role) => message.startsWith(agentLogHead(role)));

/**
 * Whether a task's deliverable is a report rather than code.
 *
 * The report lives in the task's own log, so the branch is legitimately empty
 * and the reviewer reads evidence instead of a diff. `research` is set when the
 * task is filed and survives every attempt; the `already-done` exit is the
 * author's claim about one attempt.
 */
export const isResearch = (item: { readonly labels: ReadonlyArray<string> }): boolean =>
  item.labels.includes(RESEARCH);

/**
 * Whether a task was filed to make a red landing target green. The red is its
 * job, so its landing is proved however red the target is, and a merge that
 * is still red is its own failure.
 */
export const fixesRedTarget = (item: { readonly labels: ReadonlyArray<string> }): boolean =>
  item.labels.includes(RED_TARGET_LABEL);

/**
 * Salvage work in a project's own checkout, which only the operator starts.
 *
 * The queue holds work the fleet may pick up by itself. An onboarding run is
 * not that: it stands in a directory a person is using, so it happens when they
 * ask for it and never because a slot came free. The label keeps it out of the
 * queue for as long as the task exists, including after a failed attempt.
 */
export const isOnboarding = (item: { readonly labels: ReadonlyArray<string> }): boolean =>
  item.labels.includes(ONBOARD);

/**
 * Which rungs have already failed this task.
 *
 * The durable half of choosing an author: the ladder reads these as a floor and
 * picks a rung from the lowest level above theirs that can run. Evidence rather
 * than a pointer, so retiring a model or spending its allowance moves the work
 * on instead of naming a rung nothing can dispatch.
 *
 * Not derivable from the author run. A task pinned by hand has never been authored and
 * has no author run to read at all, and who authored last does not say who
 * authors next: a reviewer's rejection fails the rung, while an agent that
 * stopped without finishing leaves it standing until its attempts run out.
 */
export const failuresOf = (item: {
  readonly charges: ReadonlyArray<Charge>;
}): ReadonlyArray<string> => [
  ...new Set(item.charges.filter((one) => !one.forgiven).map((one) => one.rung)),
];

/** Event rows with their kinds read; a kind the feed does not know is a defect. */
const feedEvents = (rows: ReadonlyArray<FleetEventRecord>) =>
  Effect.forEach(rows, (row) =>
    S.decodeUnknownEffect(EventKind)(row.kind).pipe(
      Effect.map((kind): LoggedEvent => ({ ...row, kind })),
      Effect.orDie,
    ),
  );

/**
 * Whether the task is parked for the operator, whatever the ladder would say.
 *
 * The one durable way into the operator's column. Everything else there is
 * derived from the failures and the config, so it clears itself when a rung is
 * added or an allowance resets; this one is a decision and only a decision
 * removes it.
 */
export const needsYou = (item: { readonly parked: string | undefined }): boolean =>
  item.parked !== undefined;

/**
 * How many author runs on the named rungs ended without an exit (`stopped` or
 * `vanished`) since any of them was last charged.
 *
 * The escalation passes a whole level (`levelPeers`), because peers share the
 * work and so share its count. `0` when none of the rungs has been tried, or
 * when every such run came before a charge: a charge ends the count. The count
 * is what the escalation reads on a dispatch days later.
 */
export const attemptsOf = (
  item: { readonly runs: ReadonlyArray<Run>; readonly charges: ReadonlyArray<Charge> },
  rungs: ReadonlyArray<string>,
): number => {
  const after = Math.max(
    -1,
    ...item.charges
      .filter((one) => rungs.includes(one.rung))
      .map((one) => Option.getOrElse(one.run, () => -1)),
  );
  return item.runs.filter(
    (run) =>
      run.role === "author" &&
      Option.exists(run.rung, (rung) => rungs.includes(rung)) &&
      run.id > after &&
      (Option.contains(run.ending, "stopped") || Option.contains(run.ending, "vanished")),
  ).length;
};

/**
 * Every label foreman writes is `<kind>:<value>`, so reading one is a split.
 *
 * The separator is the split boundary. Rung names contain hyphens, so only a
 * character that appears in no name splits kind from value without guessing
 * where the model's name ends.
 */
export const kindOf = (label: string): string => label.split(":")[0] ?? label;

/** What a label of this kind says, or nothing when the kind differs. */
export const valueOf = (label: string, kind: string): string | undefined => {
  const [head, ...rest] = label.split(":");
  return head === kind && rest.length > 0 ? rest.join(":") : undefined;
};

const valuesOfKind = (labels: ReadonlyArray<string>, kind: string): ReadonlyArray<string> =>
  labels.flatMap((label) => {
    const value = valueOf(label, kind);
    return value === undefined ? [] : [value];
  });

/** The label prefix foreman uses to store a caller's task reference. */
export const REF = "ref:";

/** The caller's task reference, if its label is present. */
export const callerReference = (labels: ReadonlyArray<string>): string | undefined =>
  labels.find((label) => label.startsWith(REF))?.slice(REF.length);

/**
 * How big a slice is, as the coordinator judged it when filing: `size:1` one
 * file or rule, `size:2` one package, `size:3` crosses packages. Larger is
 * allowed. An integer, so the trials record can compare sizes by order. A task
 * with no size label starts above the bottom level (`startFloorFor`), so the
 * label is read as absent rather than defaulted here.
 */
export const SIZE = "size";

/** The positive integer a label of this kind carries, or nothing. */
export const countOf = (
  item: { readonly labels: ReadonlyArray<string> },
  kind: string,
): number | undefined => {
  const values = valuesOfKind(item.labels, kind)
    .map(Number)
    .filter((value) => Number.isInteger(value) && value >= 0);
  return values.length === 0 ? undefined : Math.max(...values);
};

/** The label that marks a task as a defect in shipped code rather than new work. */
export const BUG = "bug";

/**
 * The label kind marking a task a schedule filed, by schedule name:
 * `schedule:<name>`. The schedule's own tasks are how the cadence finds the
 * window it counts landed work from, and they are not work the pattern repeats.
 */
export const SCHEDULE = "schedule";
export const scheduleLabel = (name: string): string => `${SCHEDULE}:${name}`;

/**
 * The label kind carrying a failure signature on the task a schedule's failed
 * firing filed: `failure:<exit>:<key>`. The next firing that fails the same
 * way finds the open task with this label and logs on it, instead of filing
 * another one (`failureSignature` in `src/schedule-failure.ts` reads the key).
 */
export const FAILURE = "failure";
export const failureLabel = (signature: string): string => `${FAILURE}:${signature}`;

/**
 * The label kind marking the one task foreman files in a project that keeps
 * no `scripts/verify`, asking for one: `setup:verify`. Any task carrying it,
 * in any status, means the project was asked, so foreman files it once.
 */
export const SETUP = "setup";
export const VERIFY_REQUEST_LABEL = `${SETUP}:verify`;

export const DIAGNOSING = "diagnosing";
export const ONBOARD = "onboard";

/**
 * The label marking a task whose deliverable is a report, not code.
 *
 * Set when the task is filed and never cleared: it says what kind of work this
 * is, so an empty branch that reaches review is a report to read rather than an
 * author that wrote nothing.
 */
export const RESEARCH = "research";

/**
 * The labels a drive-by papercut carries: the task whose branch holds its fix
 * (`fixed-in:<task>`) and that fix commit (`fix:<sha>`). The papercut waits
 * `proposed` so it is not dispatched before the work it rides on lands;
 * landing settles it then (docs/design/landing.md, "Papercuts").
 */
export const FIXED_IN = "fixed-in";
export const fixedInLabel = (task: string): string => `${FIXED_IN}:${task}`;
export const FIX = "fix";

/**
 * The accounts a task's agents have stopped on a usage wall: the providers of
 * the seats whose runs ended `walled` since the task last landed, an author's
 * or a reviewer's.
 *
 * A usage wall stops the metered account or the unmetered workspace pool.
 * Landing ends it because the wall describes current allowance, not evidence
 * about the task.
 */
export const walledBy = (
  item: { readonly runs: ReadonlyArray<Run> },
  seats: Seats,
): ReadonlyArray<UsageWallScope> => {
  const scopes = sinceLanded(item)
    .filter((run) => Option.contains(run.ending, "walled"))
    .flatMap((run) => {
      const seat = seatOf(seats, run);
      return seat === undefined ? [] : [usageWallScopeOf(seat)];
    });
  return [
    ...new Map(
      scopes.map((scope) => [
        scope._tag === "Account" ? `account:${scope.account}` : `workspace:${scope.account}`,
        scope,
      ]),
    ).values(),
  ];
};

/**
 * The task's runs after the author run foreman last landed, oldest first: the
 * work on it since it was last done. A task never landed has all its runs.
 */
export const sinceLanded = (item: { readonly runs: ReadonlyArray<Run> }): ReadonlyArray<Run> => {
  const landed = Math.max(-1, ...item.runs.filter((run) => run.landed).map((run) => run.id));
  return item.runs.filter((run) => run.id > landed);
};

export type DiagnosticIntent = "diagnose" | "review";

export const diagnosticIntent = (item: {
  readonly labels: ReadonlyArray<string>;
}): DiagnosticIntent | undefined => {
  const intent = valuesOfKind(item.labels, DIAGNOSING)[0];
  return intent === "diagnose" || intent === "review" ? intent : undefined;
};
