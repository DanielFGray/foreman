import { protectedDetails, protectedHoldOf } from "./protected-hold.ts";
import { DateTime, Match, Option } from "effect";
import { VIEWS, type Action, type ViewName } from "./view-names.ts";
import type {
  Active,
  Climbing,
  DecisionCause,
  FleetState,
  Held,
  Provider,
  StaleRow,
  Unreviewed,
} from "./dispatcher/index.ts";
import { reviewedBy } from "./lap.ts";
import { blockOf } from "./pipeline.ts";
import { exhausted, type Allowance } from "./quota.ts";
import { idleText } from "./dispatcher/idle.ts";
import { breakLabel, holdLabel, idleLabel, resetsLabel, usedLabel } from "./format.ts";
import { askOf, type Worker } from "./fleet.ts";
import { diagnosticIntent, failuresOf, needsYou, type EpicProgress, type Item } from "./records.ts";

/**
 * The dashboard as data: every line, every legal action, no renderer.
 *
 * The screen this feeds is a list of rows with a preview each, so everything
 * here is a total function from the dispatcher's last reading to strings. That
 * is the whole reason the module exists apart from the driver: the rules about
 * which key reaches which row are the part worth testing, and none of them
 * need a terminal to answer.
 */

const COLUMNS = [
  "queue",
  "working",
  "review",
  "landed",
  "decisions",
  "yours",
  "held",
  "unreviewed",
  "stale",
  "orphans",
  "target",
  "quota",
  "idle",
] as const;
export type ColumnName = (typeof COLUMNS)[number];

export type DecisionKind =
  | "author vanished"
  | "reviewer vanished"
  | "orphaned workspace"
  | "dispatch failed"
  | "exit gone"
  | "landing returned"
  | "answered from a decision";

/**
 * Which kind of decision a row is, from the task's status.
 *
 * Status decides, not labels. A workspace left behind by a failed spawn still
 * carries its by-* label while its task sits back in the queue, so naming from
 * the labels alone would call it an author that vanished; the task's status —
 * neither claimed nor under review — is what makes it residue. A dispatch
 * failure, a lost exit and a returned landing are the kinds status cannot
 * name: a failed task and a returned one are ordinary queue work, and a task
 * whose last exit the drawing lost is an ordinary claim, so the cause itself
 * is what marks the row.
 */
export const decisionKind = (
  task: Item,
  cause: DecisionCause | undefined = undefined,
): DecisionKind =>
  cause?._tag === "DispatchFailed"
    ? "dispatch failed"
    : cause?._tag === "Answered"
      ? "answered from a decision"
      : cause?._tag === "ExitGone"
        ? "exit gone"
        : cause?._tag === "LandingReturned"
          ? "landing returned"
          : reviewedBy(task) !== undefined
            ? "reviewer vanished"
            : task.status === "in_progress"
              ? "author vanished"
              : "orphaned workspace";

/**
 * Whether an open review run has no live reviewer behind it, so it is stale.
 *
 * The world records whether a reviewer was dispatched, not whether that
 * reviewer is still alive. A task that is open — waiting in the queue — with an
 * open review run is stale by definition, because a real review keeps the
 * task `in_progress` at its review step with its reviewer beside it; the run
 * only survives on an open task when the review is already over. A workspace
 * that is gone, or a reviewer that settled, is nobody behind the run. Only the
 * operator can say the run is stale, and this is the only place that asks.
 */
export const staleReview = (
  task: Pick<Item, "runs"> & { readonly status?: string },
  worker: Worker | undefined,
): boolean =>
  reviewedBy(task) !== undefined &&
  (task.status === undefined || task.status === "open") &&
  (worker === undefined ||
    (worker.owner === "foreman" && (worker.state === "gone" || worker.state === "settled")));

/** One selectable line in any column, with the targets its actions need. */
export interface ColumnRow {
  readonly column: ColumnName;
  readonly key: string;
  readonly label: string;

  /**
   * The second line of the row, where a name alone does not answer the
   * question the row raises.
   *
   * The exceptional states all have one: which agent went away, what is
   * holding a project, what a dispatch failed on. Packing that onto the name's
   * line is what made the reason the half a narrow pane truncated away.
   */
  readonly detail: string | undefined;
  /** The full task, for rows that came out of a claimed status. */
  readonly task: Item | undefined;
  /** The queued task, which has never been claimed and so never has a status. */
  readonly ready: Item | undefined;
  readonly worker: Worker | undefined;
  readonly project: string | undefined;
  /** The hold's reason, for rows whose actions depend on what is holding it. */
  readonly reason: Held["reason"] | undefined;
  /** The branch behind an unreviewed row, whose commits nothing is reading. */
  readonly unreviewed: Unreviewed | undefined;
  /** The overtaken branch behind a stale row, whose review could not land. */
  readonly stale: StaleRow | undefined;
  /** The account behind a quota row, whose every window the preview reads. */
  readonly provider: Provider | undefined;
  /** The project's preview script, on a row whose task has a worktree for it to serve. */
  readonly preview: string | undefined;
  /** What makes a decision row one when the task's status cannot say (`DecisionCause`). */
  readonly cause: DecisionCause | undefined;
  readonly hasWork: boolean;
  readonly committed: boolean;
}

/**
 * Which keys mean something in which column.
 *
 * Landed is history and takes no action; a queue task can only climb, because
 * releasing a task that was never claimed has nothing to undo. The same key
 * does not change meaning between columns.
 *
 * The two corrections — `descend` and `unassign` — are offered wherever their
 * records could have been written, and a row without one ignores the key
 * rather than doing nothing to a claim. `descend` only reaches a row with a
 * park or a charge: with nothing written against the task there is nothing to
 * take back. `unassign` only reaches a row whose
 * open review run has no live reviewer behind it.
 *
 * An ordinary park has no answer action. A protected park takes a decision on its patch.
 * A task waits there because a question about it is unanswered, and a single
 * key to put it back would hand the next agent the same unanswered question —
 * the exact failure the column exists to prevent. It leaves when the operator
 * writes the decision into the task and then runs `descend`, which removes the
 * park. The two corrections do reach it: a task parked at the operator is
 * exactly the sort of judgement that can turn out to have been written without
 * being earned, and no other column shows a parked task to take it back from.
 */
const ACTIONS: Record<ColumnName, ReadonlyArray<Action>> = {
  queue: ["complete", "intervene", "descend", "unassign"],
  working: ["focus", "preview", "kill", "intervene", "descend", "release"],
  review: ["focus", "preview", "kill", "intervene", "descend", "release"],
  landed: [],
  decisions: ["retry", "takeOver", "intervene", "release", "close", "unassign"],
  yours: ["approve", "return", "intervene", "descend", "unassign"],
  // The fix is reopening a space for the project — an edit outside the
  // screen. Restoring resumes the pipeline as-is because everything is
  // derived from the world.
  held: ["onboard"],
  unreviewed: ["adopt"],
  stale: ["intervene", "descend", "release"],
  // No task remains to retry, release, or lower — the store has forgotten it.
  // Closing the workspace is the only thing left that is true.
  orphans: ["close"],
  // A red target is the project's own failure, older than every task on it:
  // nothing an action on the row can do changes it. Foreman files the task
  // that makes it green.
  target: [],
  // The quota view is a reading, not a set of commands: an account that is
  // spent is spent until it resets, and the way past it is to move a task to a
  // rung on another account — which is a key on that task, in the queue, not
  // on the row naming the account.
  quota: [],
  // The remedy is outside the screen: queue work, unblock it, or wait.
  idle: [],
};

/**
 * Which decisions allow which answers, because the answers differ.
 *
 * A vanished author or reviewer can be retried, taken over, or released. An
 * orphaned workspace has no claim to undo — releasing would reopen a done or
 * canceled task — so it is only ever closed, or, when it carries an open review
 * run no reviewer is behind, unassigned.
 */
const DECISION_ACTIONS: Record<DecisionKind, ReadonlyArray<Action>> = {
  "author vanished": ["retry", "takeOver", "intervene", "release"],
  "reviewer vanished": ["retry", "takeOver", "intervene", "release"],
  "orphaned workspace": ["intervene", "close", "unassign"],
  // Only retry ends the run of failures in the task's log, so the task is
  // offered again. Release changes nothing on a task the queue already holds,
  // and an intervention neither ends the run nor runs without a branch's work.
  "dispatch failed": ["retry"],
  // No retry: nothing says which block the task would go to. The operator
  // releases it to the queue, or sends an agent at it by hand.
  "exit gone": ["release", "intervene"],
  // The branch is approved but will not land. An agent can merge the trunk into
  // it, or the operator can drop the branch and start over or stop.
  "landing returned": ["intervene", "requeueFresh", "cancel"],
  // The question is closed, so only taking the answer back is left.
  "answered from a decision": ["overrule"],
};

/** The commands that are meaningful for this exact row, not just its column. */
export const actionsFor = (
  column: ColumnName,
  row: ColumnRow | undefined,
): ReadonlyArray<Action> => {
  if (!row) return [];
  if (column === "yours" && protectedHoldOf(row.ready?.parked) !== undefined) {
    return ["approve", "return"];
  }
  // An epic has no branch and no worker, so every action is meaningless on it.
  if (row.task?.type === "epic") return [];
  const actions =
    column === "decisions" && row.task
      ? DECISION_ACTIONS[decisionKind(row.task, row.cause)]
      : ACTIONS[column];
  // A hand-started agent belongs to the coordinator: every action that ends,
  // restarts or releases the claim is left out. Looking at its pane is not.
  if (row.worker?.owner === "hand") {
    return actions.filter((action) => action === "focus" || action === "takeOver");
  }

  return actions.filter((action) =>
    Match.value(action).pipe(
      Match.whenOr("approve", "return", () => false),
      Match.when("takeOver", () => row.worker !== undefined),
      Match.when("focus", () => row.worker !== undefined),
      Match.when(
        "kill",
        () =>
          row.worker !== undefined &&
          (row.worker.state === "working" || row.worker.state === "blocked"),
      ),
      // There is something to take back where a rung was failed, and where a
      // person parked the task above the ladder entirely.
      Match.when("descend", () => {
        const item = row.task ?? row.ready;
        return item !== undefined && (needsYou(item) || failuresOf(item).length > 0);
      }),
      Match.when(
        "unassign",
        () =>
          (row.task !== undefined && staleReview(row.task, row.worker)) ||
          (row.ready !== undefined && staleReview(row.ready, undefined)),
      ),
      Match.when("retry", () => row.task !== undefined),
      Match.when("release", () => row.task !== undefined),
      Match.when("requeueFresh", () => row.task !== undefined),
      Match.when("cancel", () => row.task !== undefined),
      // Closing takes down a workspace, so the workspace is what it needs —
      // an orphan's task has been deleted out of the store and there is none.
      Match.when("close", () => row.worker !== undefined),
      Match.when("complete", () => row.ready !== undefined),
      Match.when(
        "intervene",
        () =>
          row.ready !== undefined ||
          (row.task !== undefined && row.task.status !== "done" && row.task.status !== "canceled"),
      ),
      Match.when("onboard", () => row.project !== undefined && row.reason === "dirty"),
      Match.when("adopt", () => row.unreviewed !== undefined),
      Match.when("preview", () => row.preview !== undefined),
      Match.when("overrule", () => row.task !== undefined),
      Match.exhaustive,
    ),
  );
};

/** The task a row's corrections and interventions act on, whichever half holds it. */
export const climbing = (row: ColumnRow): Climbing | undefined => row.task ?? row.ready;

const rowsFor = (column: ColumnName, state: FleetState): ReadonlyArray<ColumnRow> =>
  Match.value(column).pipe(
    Match.when("queue", () => state.queue.map(queueRow)),
    Match.when("working", () => state.working.map((active) => activeRow(active, "working", state))),
    Match.when("review", () => state.review.map((active) => activeRow(active, "review", state))),
    Match.when("landed", () => state.landed.map((task) => landedRow(task, state))),
    Match.when("decisions", () => state.decisions.map((active) => decisionRow(active, state))),
    Match.when("yours", () => state.yours.map((task) => yoursRow(task, state))),
    Match.when("held", () => state.held.map(heldRow)),
    Match.when("unreviewed", () => state.unreviewed.map(unreviewedRow)),
    Match.when("stale", () => state.stale.map(staleRow)),
    Match.when("orphans", () => state.orphans.map(orphanRow)),
    Match.when("target", () => rowsForTarget(state)),
    Match.when("idle", () => (state.idle === undefined ? [] : [idleRow(state.idle)])),
    // Only the spent accounts and those on break. One with room left is the ordinary case rather
    // than news, and a permanent row per provider would push the work that
    // needs a person down the column.
    Match.when("quota", () =>
      state.providers
        .filter(
          (provider) =>
            exhausted(provider) || provider.onBreak !== undefined || provider.holds.length > 0,
        )
        .map(quotaRow),
    ),
    Match.exhaustive,
  );

/**
 * Attention combines the exceptional states in urgency order, and each row
 * keeps the column it came from, so combining their display never combines
 * their actions.
 *
 * Stale sits above unreviewed:
 * an overtaken branch under review is about to cost a review that could never
 * land, while an unreviewed one costs nothing until the operator adopts it.
 */
export const rowsForView = (view: ViewName, state: FleetState): ReadonlyArray<ColumnRow> => {
  // The quota view is every account behind the ladder; the quota column inside
  // attention is only the spent and on-break subset, which is the part that interrupts.
  if (view === "quota") return state.providers.map(quotaRow);
  if (view !== "attention") return rowsFor(view, state);
  return [
    // Nothing is running, so nothing below competes with it for the operator.
    ...rowsFor("idle", state),
    ...rowsFor("decisions", state),
    // A live agent waiting on a person holds its slot until somebody answers.
    ...(["working", "review"] as const).flatMap((column) =>
      state[column]
        .filter(({ worker }) => askOf(worker) !== undefined)
        .map((active) => attentionRow("blocked")(activeRow(active, column, state))),
    ),
    ...rowsFor("yours", state).map(attentionRow("needs you")),
    ...rowsFor("stale", state),
    ...rowsFor("unreviewed", state),
    ...rowsFor("orphans", state),
    // A target that fails on its own sits under the orphans: it names no task,
    // and it is the cause behind every landing held on it, which each show
    // their own row below.
    ...rowsFor("target", state),
    ...state.review
      .filter(({ task }) => state.landingHolds.has(task.id))
      .map((active) => activeRow(active, "review", state)),
    ...rowsFor("held", state),
    ...rowsFor("quota", state),
  ];
};

const attentionRow =
  (kind: string) =>
  (row: ColumnRow): ColumnRow => ({ ...row, label: `${kind}  ${row.label}` });

/**
 * A ready task as a row, from the task alone.
 *
 * `foreman queue` builds these with no reading of the fleet behind it, so the
 * row knows nothing about branches: whether a queued task resumes earlier
 * commits is a git read per task, which a client asking every few seconds
 * cannot afford.
 */
/**
 * The queue as `foreman queue` prints it. Each epic with a queued task leads
 * as a row of its own, just before the first of its tasks, so a reader can
 * group the tasks under it and the tasks keep their dispatch order.
 */
export const queueRows = (
  queue: ReadonlyArray<Item>,
  epics: ReadonlyArray<EpicProgress>,
): ReadonlyArray<ColumnRow> =>
  queue.flatMap((task, index) => {
    const progress = epics.find(({ epic }) => Option.contains(task.parent, epic.id));
    const leads =
      progress !== undefined &&
      queue.findIndex((other) => Option.contains(other.parent, progress.epic.id)) === index;
    return leads ? [epicRow(progress), queueRow(task)] : [queueRow(task)];
  });

export const queueRow = (task: Item): ColumnRow => ({
  column: "queue",
  key: task.id,
  label: `${task.project}  ${task.title}`,
  detail: undefined,
  task: undefined,
  ready: task,
  worker: undefined,
  project: undefined,
  reason: undefined,
  unreviewed: undefined,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: false,
  committed: false,
});

// The label carries the done/total count, so the row needs no second line.
const epicRow = ({ epic, children }: EpicProgress): ColumnRow => ({
  column: "queue",
  key: epic.id,
  label: `${epic.project}  ${children.filter((child) => child.status === "done").length}/${children.length}  ${epic.title}`,
  detail: undefined,
  task: epic,
  ready: undefined,
  worker: undefined,
  project: undefined,
  reason: undefined,
  unreviewed: undefined,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: false,
  committed: false,
});

// A parked task with a branch behind it is a resumption: the author committed
// and the task returned. Marked rather than counted, because the commit count
// is a read per branch per tick to say what "resume" already says.
const yoursRow = (task: Item, state: FleetState): ColumnRow => {
  const hold = protectedHoldOf(task.parked);
  return {
    ...queueRow(task),
    column: "yours",
    label: `${task.project}  ${state.resumable.has(task.id) ? "resume  " : ""}${task.title}`,
    detail:
      hold !== undefined
        ? protectedDetails(hold)
        : task.parked === undefined
          ? undefined
          : parkOf(task.parked),
    hasWork: state.resumable.has(task.id),
    committed: state.committed.has(task.id),
  };
};

// The kind is shown rather than the project: in the middle columns the question
// is which model is on the work, and the project is already visible upstream.
const activeRow = (
  { task, worker, kind, reviewHold }: Active,
  column: "working" | "review",
  state: FleetState,
): ColumnRow => {
  const placement = state.placed.find((entry) => entry.task.id === task.id)?.placement;
  const step = placement === undefined ? undefined : blockOf(placement);
  return {
    column,
    key: task.id,
    // A claim with no rung was made by hand or by another session.
    label: `${diagnosticIntent(task) ?? kind ?? "outside foreman"}  ${task.title}`,
    // With no worker to watch, how long the task has been still is the one
    // sign of whether anybody is on it.
    detail: joined([
      askOf(worker),
      step === undefined ? undefined : `at ${step}`,
      worker === undefined ? idleOf(task, state) : undefined,
      reviewHold,
      holdOf(task, state),
    ]),
    task,
    ready: undefined,
    worker,
    project: undefined,
    reason: undefined,
    unreviewed: undefined,
    stale: undefined,
    cause: undefined,
    provider: undefined,
    // A preview serves the task's worktree, so a task in the operator's checkout has none.
    preview:
      worker?.worktree === undefined
        ? undefined
        : state.projects.find((project) => project.name === task.project)?.preview,
    hasWork: worker !== undefined || state.resumable.has(task.id),
    committed: state.committed.has(task.id),
  };
};

const landedRow = (task: Item, state: FleetState): ColumnRow => ({
  column: "landed",
  key: task.id,
  label: `${task.project}  ${task.title}`,
  detail: undefined,
  task,
  ready: undefined,
  worker: undefined,
  project: undefined,
  reason: undefined,
  unreviewed: undefined,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: state.resumable.has(task.id),
  committed: state.committed.has(task.id),
});

const decisionRow = ({ task, worker, kind, cause }: Active, state: FleetState): ColumnRow => ({
  column: "decisions",
  key: task.id,
  // The kind leads: it is the question the column exists to answer. The title
  // follows, so a row says which task it asks about. What is behind it goes on
  // the row's second line, so a narrow pane truncates neither.
  label: `${decisionKind(task, cause)}  ${task.title}`,
  detail: joined([
    decisionWhy(task, kind, cause),
    idleOf(task, state),
    // Only positive evidence: the commits are read off foreman's own branch or
    // the operator's checkout, so a claim worked on another branch reads as none.
    state.committed.has(task.id) ? "has commits" : undefined,
  ]),
  task,
  ready: undefined,
  worker,
  project: undefined,
  reason: undefined,
  unreviewed: undefined,
  stale: undefined,
  cause,
  provider: undefined,
  preview: undefined,
  hasWork: worker !== undefined || state.resumable.has(task.id),
  committed: state.committed.has(task.id),
});

/**
 * What is behind a decision. An orphaned workspace names its status rather
 * than the kind that left it: done and canceled are pure cleanup, a queued task
 * will be dispatched again into a fresh workspace once this one is closed. A
 * dispatch failure names the error, because that is what the operator must
 * clear before retrying, and a lost exit names which exit and block. A vanished
 * worker names its rung.
 */
const decisionWhy = (
  task: Item,
  kind: string | undefined,
  cause: DecisionCause | undefined,
): string | undefined =>
  cause?.detail ??
  (task.status === "done" || task.status === "canceled" || task.status === "open"
    ? task.status
    : kind);

/** Why a task at a landing did not land, in one line, when its last attempt said. */
const holdOf = (task: Item, state: FleetState): string | undefined => {
  const why = state.landingHolds.get(task.id);
  return why === undefined ? undefined : `landing held: ${oneLine(why)}`;
};

/**
 * Why a task is parked for the operator, in one line. A park reason leads with
 * the blocked exit and its summary, then the agent's notes after a blank line,
 * so the first paragraph is the why.
 */
const parkOf = (reason: string): string => oneLine(reason.trim().split(/\n\s*\n/)[0] ?? reason);

/** Text on one line, cut to fit a row's second line. */
const oneLine = (text: string): string => {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
};

const idleOf = (task: Item, state: FleetState): string | undefined =>
  state.observedAt === undefined
    ? undefined
    : `idle ${idleLabel(task.lastActivityAt, DateTime.toDateUtc(state.observedAt))}`;

/** The parts of a row's second line that are known, or none. */
const joined = (parts: ReadonlyArray<string | undefined>): string | undefined => {
  const present = parts.filter((part) => part !== undefined);
  return present.length === 0 ? undefined : present.join(" · ");
};

/**
 * A workspace in one of foreman's projects whose task the store has deleted.
 *
 * The label is all that is left to name it by, so it leads the row the way a
 * task id leads every other one. The directory is the detail because it is
 * what the operator has to look in to decide: nothing else records what the
 * worktree still holds.
 */
const orphanRow = (worker: Worker): ColumnRow => ({
  column: "orphans",
  key: worker.task,
  label: "no such task",
  detail: worker.directory,
  task: undefined,
  ready: undefined,
  worker,
  project: undefined,
  reason: undefined,
  unreviewed: undefined,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: false,
  committed: false,
});

/**
 * One project whose landing target fails on its own.
 *
 * The row is the project, not a task: the failure predates every branch
 * merged onto it, and it stays until a verification shows the target green
 * again. The second line is the failure itself.
 */
const targetRedRow = (project: string, output: string): ColumnRow => {
  const line = output.trim().replace(/\s+/g, " ");
  return {
    column: "target",
    key: project,
    label: "target red",
    detail: `${project}: ${line.length > 240 ? `${line.slice(0, 239)}…` : line}`,
    task: undefined,
    ready: undefined,
    worker: undefined,
    project,
    reason: undefined,
    unreviewed: undefined,
    stale: undefined,
    cause: undefined,
    provider: undefined,
    preview: undefined,
    hasWork: false,
    committed: false,
  };
};

/**
 * The fleet sitting idle, with the reason and what the operator can do.
 * The row names no task: it is the whole fleet that waits.
 */
const idleRow = ({ why, since }: NonNullable<FleetState["idle"]>): ColumnRow => {
  const { reason, remedy } = idleText(why);
  return {
    column: "idle",
    key: "idle",
    label: `fleet idle  ${reason}`,
    detail: `${remedy}  ·  idle ${idleLabel(since, new Date())}`,
    task: undefined,
    ready: undefined,
    worker: undefined,
    project: undefined,
    reason: undefined,
    unreviewed: undefined,
    stale: undefined,
    cause: undefined,
    provider: undefined,
    preview: undefined,
    hasWork: false,
    committed: false,
  };
};

/**
 * One project whose last push to its forge failed. The merge stands; the forge
 * is behind the landing target until a later landing's push succeeds.
 */
const forgeStalledRow = (project: string, reason: string): ColumnRow => ({
  ...targetRedRow(project, reason),
  key: `forge ${project}`,
  label: "forge behind",
  detail: `${project}: ${reason}`,
});

const rowsForTarget = (state: FleetState): ReadonlyArray<ColumnRow> => [
  ...[...state.targetRed].map(([project, output]) => targetRedRow(project, output)),
  ...[...state.forgeStalled].map(([project, reason]) => forgeStalledRow(project, reason)),
];

const heldRow = (held: Held): ColumnRow => ({
  column: "held",
  key: held.project,
  label: "held",
  // The reason is the part worth waiting out or fixing: a dirty tree clears
  // itself, a missing landing target never does.
  detail: held.detail,
  task: undefined,
  ready: undefined,
  worker: undefined,
  project: held.project,
  reason: held.reason,
  unreviewed: undefined,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: false,
  committed: false,
});

/**
 * One account and what it has left, spent or healthy or unreadable.
 *
 * The label names the state when the state is news — out of quota, unreadable —
 * and is otherwise just the account, because an account with room is the
 * ordinary case rather than anything to say. The second line is the full
 * accounting: every window with its own reset, and the rungs a spent account
 * stops, which is the answer to "what do I move off this account".
 */
const quotaRow = (provider: Provider): ColumnRow => {
  const name = `${provider.account}${provider.plan === undefined ? "" : ` [${provider.plan}]`}`;
  const news =
    provider.holds.length > 0
      ? "on hold"
      : provider.unreadable !== undefined
        ? "unreadable"
        : exhausted(provider)
          ? "out of quota"
          : provider.onBreak !== undefined
            ? "on break"
            : "";
  // A reviewer may share a rung's name, so it is named as one.
  const seats = [...provider.rungs, ...provider.reviewers.map((name) => `reviewer ${name}`)];
  const stopped = exhausted(provider) && seats.length > 0 ? `  ·  stops: ${seats.join(", ")}` : "";
  return {
    column: "quota",
    key: provider.account,
    label: news.length > 0 ? `${news}  ${name}` : name,
    detail:
      provider.holds.length > 0
        ? provider.holds.map((hold) => holdLabel(hold)).join("  ·  ")
        : (provider.unreadable ??
          `${provider.allowances.map(windowLabel).join("  ·  ")}${stopped}${
            provider.onBreak === undefined ? "" : `  ·  ${breakLabel(provider.onBreak)}`
          }`),
    task: undefined,
    ready: undefined,
    worker: undefined,
    project: undefined,
    reason: undefined,
    unreviewed: undefined,
    stale: undefined,
    cause: undefined,
    provider,
    preview: undefined,
    hasWork: false,
    committed: false,
  };
};

const windowLabel = (allowance: Allowance): string =>
  `${allowance.window} ${usedLabel(allowance.usedPercent)}${
    allowance.resetsAt === undefined ? "" : ` resets ${resetsLabel(allowance.resetsAt)}`
  }`;

const unreviewedRow = (branch: Unreviewed): ColumnRow => ({
  column: "unreviewed",
  key: branch.branch,
  label: "unreviewed",
  detail: branch.title ?? "task deleted — recover by hand",
  task: undefined,
  ready: undefined,
  worker: undefined,
  project: undefined,
  reason: undefined,
  unreviewed: branch,
  stale: undefined,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: true,
  committed: true,
});

const staleRow = (branch: StaleRow): ColumnRow => ({
  column: "stale",
  key: branch.branch,
  label: "stale",
  // The cause is the part worth acting on: trunk having deleted what the
  // branch patches is a different problem from a content conflict, and the
  // paths name what a rebase would have to face.
  detail: branch.modifyDelete
    ? `cannot land: trunk deleted ${branch.paths.join(", ")}`
    : `cannot land: conflicts on ${branch.paths.join(", ")}`,
  task: branch.task,
  ready: undefined,
  worker: undefined,
  project: branch.project,
  reason: undefined,
  unreviewed: undefined,
  stale: branch,
  cause: undefined,
  provider: undefined,
  preview: undefined,
  hasWork: true,
  committed: true,
});

/**
 * What a reader is shown of a task's pull request: its state, its required
 * checks, and what the merge waits for. Absent while no pull request is open
 * or merged or closed for the task, and while GitHub did not answer.
 *
 * `checks` is absent until the PR's head is the approved commit, because the
 * checks of any other head say nothing about the merge. `waiting` is absent
 * when nothing outside foreman holds the merge: foreman merges at its next
 * tick, or the PR already merged or closed, or a failed check returns the task.
 * It is `github` while the plan does not merge it, so a person merges it on
 * GitHub. That comes from the plan's own decision (`FleetState.merging`).
 */
export interface PullRequestView {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "merged" | "closed";
  readonly checks: "pending" | "passing" | "failing" | undefined;
  readonly waiting: "checks" | "github" | undefined;
}

export const pullRequestView = (state: FleetState, task: string): PullRequestView | undefined => {
  const reading = state.pullRequests.get(task);
  if (reading === undefined) return undefined;
  switch (reading._tag) {
    case "Unreadable":
      return undefined;
    case "Unpublished":
      return reading.open === undefined ? undefined : opened(reading.open);
    case "Moved":
      return opened(reading.pr);
    case "Merged":
      return { ...opened(reading.pr), state: "merged" };
    case "Closed":
      return { ...opened(reading.pr), state: "closed" };
    case "Open": {
      const checks =
        reading.checks.verdict === "pending"
          ? "pending"
          : reading.checks.verdict === "fail"
            ? "failing"
            : "passing";
      const waiting =
        checks === "pending"
          ? "checks"
          : checks === "failing"
            ? undefined
            : state.merging.has(task)
              ? undefined
              : "github";
      return { ...opened(reading.pr), checks, waiting };
    }
  }
};

const opened = (pr: { readonly number: number; readonly url: string }): PullRequestView => ({
  number: pr.number,
  url: pr.url,
  state: "open",
  checks: undefined,
  waiting: undefined,
});
