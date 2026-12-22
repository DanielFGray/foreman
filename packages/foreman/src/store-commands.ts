import { Argument, Command, Flag } from "effect/cli";
import { Clock, Console, DateTime, Effect, Option, Schema } from "effect";
import { durationOf, type Item, landedOf, prose, Role, roleOf, RunRecord } from "tasks";
import { notesLines, RunSummary, summarizeRuns } from "./run-summary.ts";
import { Burndown, burndownLines, burndownView } from "./burndown.ts";
import { callerReference, Records } from "./records.ts";
import { recordCommand } from "./runs-record.ts";
import {
  runsAttachCommand,
  runsBackfillCommand,
  runsCommitsCommand,
  runsOfCommand,
} from "./runs-commits.ts";
import { Tracker, logText } from "./tracker.ts";
import { projectList } from "./project-command.ts";
import { mergeQuestion } from "./merge-question.ts";
import { ANSWERED_LINE, DECISION_LINE, recordDecision } from "./decision-answer.ts";
import { cancelPruneCandidate, idleDaysOf, readPruneBatch } from "./prune-candidates.ts";
import { callerRun, fencedOut } from "./fenced-write.ts";
import { Fleet, TASK_ENV } from "./fleet.ts";
import { policyPath, readPolicy, updateQueue } from "./policy-file.ts";
import { addToQueue, moveInQueue, removeFromQueue } from "./policy.ts";
import { PublishedRow } from "./published-schema.ts";
import { breakNotes, queueOf, queueRowsOf } from "./host.ts";
import { Refused, TrackerError } from "./errors.ts";
import { blockOf, place } from "./pipeline.ts";
import { factsOf } from "./pipeline-facts.ts";
import { pipelineFor, pipelinesPath, readPipelines } from "./pipeline-file.ts";
import { runTitles } from "./run-titles.ts";

/**
 * Reads of the task store that a client makes every few seconds, and the
 * tracker commands an agent runs: show, log and list. Each goes through
 * `ProjectTracker`, so one prompt serves every tracker. `foreman add` is in
 * `commands.ts`, because it can also dispatch the task it files.
 *
 * The herdr-app pane shows the queue and a task's record through these, so
 * it never speaks to any tracker itself, and a tracker other than the local
 * tasks store is one `Records` implementation away. They read the store only:
 * no roster, no checkout gates, no `Dispatcher.read`, which takes seconds.
 *
 * The pane's verbs (show, queue) are exported Effects the CLI and the coming
 * UI contract both call.
 */

/** An item as JSON readers know it: `parent` and `definitionOfDone` are strings, absent when none. */
const plainOptions = <A extends Item>(item: A) => ({
  ...item,
  parent: Option.getOrUndefined(item.parent),
  definitionOfDone: Option.getOrUndefined(item.definitionOfDone),
});

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

const project = Flag.String("project").pipe(
  Flag.withDescription("One project; without it, every registered project"),
  Flag.optional,
);

/** The ready queue in the order the fleet would dispatch it, with the epics it sits under. */
export const taskQueue = (input: { readonly project: Option.Option<string> }) =>
  queueOf(input.project);

const id = Argument.String("id").pipe(Argument.withDescription("A task or epic id"));

/** Adds one task or epic to the work queue, in the operator's order; returns the queue. */
export const addToWorkQueue = (id: string) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const found = yield* records.lookup(id);
    if (Option.isNone(found)) {
      return yield* new TrackerError({
        command: "queue add",
        detail: `no task or epic ${id} in any tracker`,
      });
    }
    const policy = yield* updateQueue(policyPath(), (current) => addToQueue(current, id));
    return policy.queue;
  });

const queueAdd = Command.make("add", { id }, (args) =>
  Effect.gen(function* () {
    return yield* Console.log((yield* addToWorkQueue(args.id)).join("\n"));
  }),
).pipe(
  Command.withDescription(
    "Add a task or epic to the work queue; adding an entry already there leaves it in place",
  ),
);

/** Removes one task or epic from the work queue; returns the queue. */
export const removeFromWorkQueue = (id: string) =>
  updateQueue(policyPath(), (current) => removeFromQueue(current, id)).pipe(
    Effect.map((policy) => policy.queue),
  );

const queueRm = Command.make("rm", { id }, (args) =>
  Effect.gen(function* () {
    const queue = yield* removeFromWorkQueue(args.id);
    return yield* Console.log(queue.join("\n") || "work queue empty");
  }),
).pipe(Command.withDescription("Remove a task or epic from the work queue"));

const position = Argument.Int("position").pipe(
  Argument.withDescription("One-based position in the work queue"),
  Argument.withSchema(Schema.Int.check(Schema.isGreaterThan(0))),
);

/** Moves one work-queue entry to a one-based position, keeping the rest in order; returns the queue. */
export const moveInWorkQueue = (id: string, position: number) =>
  Effect.gen(function* () {
    const { policy: before } = yield* readPolicy(policyPath());
    if (!before.queue.includes(id)) {
      return yield* new Refused({ detail: `${id} is not in the work queue` });
    }
    const policy = yield* updateQueue(policyPath(), (current) =>
      moveInQueue(current, id, position),
    );
    return policy.queue;
  });

const queueMove = Command.make("move", { id, position }, (args) =>
  Effect.gen(function* () {
    return yield* Console.log((yield* moveInWorkQueue(args.id, args.position)).join("\n"));
  }),
).pipe(Command.withDescription("Move a work-queue entry to a one-based position"));

/** The work queue and the task list, apart. */
export const queueCommand = Command.make("queue", { json, project }, (args) =>
  Effect.gen(function* () {
    if (args.json) {
      const rows = yield* queueRowsOf(args.project);
      return yield* Console.log(
        JSON.stringify(yield* Schema.encodeEffect(Schema.Array(PublishedRow))(rows)),
      );
    }
    const { queue, taskList, entries } = yield* taskQueue({ project: args.project });
    const scope = Option.getOrUndefined(args.project);
    const shownEntries = entries.filter(
      (entry) =>
        scope === undefined || Option.isNone(entry.item) || entry.item.value.project === scope,
    );
    if (taskList.length > 0) {
      for (const note of yield* breakNotes.pipe(Effect.catch(() => Effect.succeed([])))) {
        yield* Console.log(note);
      }
    }
    yield* Console.log("work queue:");
    if (shownEntries.length === 0) yield* Console.log("  (empty)");
    for (const entry of shownEntries) {
      if (entry.unreadable !== undefined) {
        yield* Console.log(`  ${entry.id} (unreadable: ${entry.unreadable})`);
        continue;
      }
      if (Option.isNone(entry.item)) {
        yield* Console.log(`  ${entry.id} (gone)`);
        continue;
      }
      const item = entry.item.value;
      yield* Console.log(
        `  ${item.id} [${item.project}] ${item.type} ${item.status} ${item.title}`,
      );
    }
    yield* Console.log("task list:");
    if (taskList.length === 0) yield* Console.log("  (empty)");
    const queued = new Set(queue.map(({ id }) => id));
    for (const task of taskList) {
      const mark = queued.has(task.id) ? "* " : "  ";
      yield* Console.log(`${mark}${task.id} [${task.project}] p${task.priority} ${task.title}`);
    }
  }),
).pipe(
  Command.withDescription(
    "Print the work queue apart from the task list; the work queue lists the operator's grants in order, the task list every ready task in score order",
  ),
  Command.withSubcommands([queueAdd, queueRm, queueMove]),
);

const MINUTES = (minutes: number) => minutes.toFixed(1);

/** A run's start in local time, to the minute. */
const startedLabel = (at: Date) =>
  DateTime.formatLocal(DateTime.makeUnsafe(at), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/** The run's minutes column: an open run says so, even without a start, since that is the state a reader needs. */
const minutesOf = (run: RunRecord): string => {
  if (Option.isNone(run.closedAt)) return "open";
  return Option.match(durationOf(run), {
    onNone: () => "-",
    onSome: (ms) => MINUTES(ms / 60_000),
  });
};

/** The run table: one row per run, oldest first, columns aligned to the widest cell. */
export const runTable = (runs: ReadonlyArray<RunRecord>): ReadonlyArray<string> => {
  const rows = runs.map((run) => [
    String(run.id),
    run.work,
    Option.getOrElse(run.rung, () => Option.getOrElse(run.model, () => "-")),
    Option.getOrElse(run.node, () => "-"),
    Option.match(run.startedAt, { onNone: () => "-", onSome: startedLabel }),
    minutesOf(run),
    Option.getOrElse(run.ending, () => "-"),
    Option.match(run.rounds, { onNone: () => "-", onSome: String }),
    Option.match(run.tokens, { onNone: () => "-", onSome: String }),
    Option.match(run.costUsd, { onNone: () => "-", onSome: (usd) => `$${usd.toFixed(2)}` }),
  ]);
  const header = [
    "id",
    "work",
    "rung",
    "node",
    "started",
    "minutes",
    "ending",
    "rounds",
    "tokens",
    "cost",
  ];
  const widths = header.map((cell, column) =>
    Math.max(cell.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  return [header, ...rows].map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
};

/** The summary line under the run table; the elapsed part is left out when no run has a start. */
const summaryLine = (summary: RunSummary): string => {
  const parts = [
    Option.match(summary.elapsedMinutes, {
      onNone: () => undefined,
      onSome: (minutes) => `elapsed ${MINUTES(minutes)} min`,
    }),
    `agent ${Option.match(summary.agentMinutes, { onNone: () => "-", onSome: (m) => `${MINUTES(m)} min` })}`,
    `author runs ${summary.authorRuns}`,
    `returned ${summary.returned}`,
    `rounds ${Option.match(summary.rounds, { onNone: () => "-", onSome: String })}`,
  ];
  return parts.filter((part) => part !== undefined).join(" · ");
};

/**
 * One task whole: its fields, the block it stands at, its runs and their
 * summary. The CLI and the UI contract both call this; each prints.
 */
export const taskShow = (input: { readonly id: string }) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const task = yield* records.detail(input.id).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new Refused({ detail: `no task ${input.id}` })),
          onSome: Effect.succeed,
        }),
      ),
    );
    const drawings = yield* readPipelines(pipelinesPath());
    const reading = pipelineFor(drawings.value, task.project);
    // Placement reads the expansion; an expansion failure stops the project, so
    // there is no block to name.
    const step =
      reading._tag === "Expanded"
        ? blockOf(place(reading.pipeline, factsOf(task, reading.pipeline)))
        : undefined;
    const history = yield* records.history([task.id]);
    const now = new Date(yield* Clock.currentTimeMillis);
    const summary = summarizeRuns(history, task.status, now);
    return { task, step, history, summary };
  });

/** One task whole: its fields, what done means, its step, its runs and its log. */
export const showCommand = Command.make("show", { id, json }, (args) =>
  Effect.gen(function* () {
    const { task, step, history, summary } = yield* taskShow({ id: args.id });
    if (args.json) {
      return yield* Console.log(
        JSON.stringify({
          ...plainOptions(task),
          callerReference: callerReference(task.labels) ?? null,
          step,
          history: yield* Schema.encodeEffect(Schema.Array(RunRecord))(history),
          summary: yield* Schema.encodeEffect(RunSummary)(summary),
        }),
      );
    }
    yield* Console.log(
      `${task.id} [${task.project}] ${task.status}${step === undefined ? "" : ` at ${step}`} p${task.priority} ${task.title}`,
    );
    if (task.labels.length > 0) yield* Console.log(task.labels.join(" "));
    if (task.description) yield* Console.log(`\n${task.description}`);
    const done = Option.getOrUndefined(task.definitionOfDone);
    if (done) yield* Console.log(`\nDone when: ${done}`);
    if (history.length > 0) {
      yield* Console.log("");
      for (const line of runTable(history)) yield* Console.log(line);
      yield* Console.log(summaryLine(summary));
      const notes = notesLines(history);
      if (notes.length > 0) yield* Console.log("");
      for (const line of notes) yield* Console.log(line);
    }
    for (const log of task.logs)
      yield* Console.log(`\n${log.createdAt.toISOString()}  ${logText(log)}`);
  }),
).pipe(Command.withDescription("Print one task with its definition of done, its step and its log"));

const message = Argument.String("message").pipe(
  Argument.withDescription("What to log, or - to read it from stdin"),
);

/**
 * Appends to a task's log in its project's tracker, which `ProjectTracker`
 * picks from the id. Agents log through this rather than the tracker's own
 * tool, so one prompt serves every tracker.
 *
 * An agent's note about its own task lands while the run it was launched for
 * still makes a `log` write (`refusalOf`); otherwise the note is dropped, an
 * audit line takes its place, and the command fails. The check and the write
 * are one transaction (`Records.logFromRun`). A note about another task is
 * not the run's write and is never fenced.
 */
export const logCommand = Command.make("log", { id, message }, (args) =>
  Effect.gen(function* () {
    const text = yield* prose(args.message);
    if (text.trim() === "") return yield* new Refused({ detail: "the message is empty" });
    // These lines are read as fact by the answer from a recorded decision.
    if ([DECISION_LINE, ANSWERED_LINE].some((line) => text.trim().startsWith(line))) {
      return yield* new Refused({ detail: "only `foreman answer` and foreman write this line" });
    }
    const caller = yield* callerRun;
    if (caller === undefined || args.id !== process.env[TASK_ENV]) {
      return yield* (yield* Tracker).log(args.id, text.trim());
    }
    const refusal = yield* (yield* Records).logFromRun(args.id, caller, text.trim());
    if (refusal !== undefined) return yield* fencedOut(args.id, refusal);
  }),
).pipe(Command.withDescription("Append to a task's log in its project's tracker"));

const first = Argument.String("first").pipe(Argument.withDescription("The task that comes first"));
const second = Argument.String("second").pipe(
  Argument.withDescription("The task that waits for the first"),
);

/**
 * Records that `second` waits for `first` in the tracker both tasks live in,
 * which `ProjectTracker` picks from the ids. Agents record prerequisites
 * through this rather than the tracker's own tool.
 */
export const blocksCommand = Command.make("blocks", { first, second }, (args) =>
  Effect.gen(function* () {
    yield* (yield* Tracker).blocks(args.first, args.second);
    yield* Console.log(`${args.second} waits for ${args.first}`);
  }),
).pipe(
  Command.withDescription(
    "Record that the second task waits for the first; both tasks must be in one tracker",
  ),
);

const duplicate = Argument.String("duplicate").pipe(
  Argument.withDescription("The question to cancel"),
);
const kept = Argument.String("kept").pipe(
  Argument.withDescription("The open question that asks the same thing and stays"),
);

export const mergeQuestionCommand = Command.make("merge-question", { duplicate, kept }, (args) =>
  Effect.gen(function* () {
    const moved = yield* mergeQuestion(yield* Tracker, args.duplicate, args.kept);
    yield* Console.log(`merged ${args.duplicate} into ${args.kept}`);
    for (const task of moved) yield* Console.log(`${task} waits for ${args.kept}`);
  }),
).pipe(
  Command.withDescription(
    "Move a duplicate question's blocks edges to an open question and cancel it; after a failure, run it again",
  ),
);

const question = Argument.String("question").pipe(
  Argument.withDescription("The open question the operator answered"),
);
const answer = Argument.String("answer").pipe(
  Argument.withDescription("The operator's answer, naming the choice; - reads stdin"),
);

export const answerCommand = Command.make("answer", { question, answer }, (args) =>
  Effect.gen(function* () {
    // What this records answers later questions, so an agent at work may not write it.
    if ((yield* (yield* Fleet).callerRole) === "worker") {
      return yield* new Refused({ detail: "only the operator or the checkup records an answer" });
    }
    const text = (yield* prose(args.answer)).trim().replace(/\s+/g, " ");
    if (text === "") return yield* new Refused({ detail: "the answer is empty" });
    yield* recordDecision(yield* Tracker, args.question, text);
    yield* Console.log(`answered ${args.question}`);
  }),
).pipe(
  Command.withDescription(
    "Record the operator's answer to a question and close it; later questions that name the same choice are answered from it",
  ),
);

const inProject = Flag.String("project").pipe(
  Flag.withAlias("p"),
  Flag.withDescription("The project, which picks its tracker"),
);

const since = Flag.String("since").pipe(
  Flag.withDescription("Only the runs that closed at or after this ISO instant"),
  Flag.optional,
);

const work = Flag.String("work").pipe(
  Flag.withDescription("Only the runs of this work: author, review or research"),
  Flag.optional,
);

const notes = Flag.Boolean("notes").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Keep only the runs that carry notes"),
);

const projectWithAlias = Flag.String("project").pipe(
  Flag.withAlias("p"),
  Flag.withDescription("Limit the report to one project. Defaults to all projects."),
  Flag.optional,
);

export const burndownCommand = Command.make(
  "burndown",
  { project: projectWithAlias, json },
  (args) =>
    Effect.gen(function* () {
      const reading = yield* burndownView(args.project);
      if (args.json) {
        return yield* Console.log(
          JSON.stringify(yield* Schema.encodeEffect(Burndown)(reading), null, 2),
        );
      }
      for (const line of burndownLines(reading)) yield* Console.log(line);
    }),
).pipe(
  Command.withDescription(
    "Report tasks filed, closed and landed in the last day, open count, and days to empty",
  ),
);

/**
 * Every task of one project in its tracker, any status: the backlog an agent
 * searches before it files a new task.
 */
export const listCommand = Command.make("list", { project: inProject, json }, (args) =>
  Effect.gen(function* () {
    const items = yield* (yield* Tracker).list({ project: args.project });
    if (args.json) return yield* Console.log(JSON.stringify(items.map(plainOptions)));
    if (items.length === 0) return yield* Console.log(`no tasks in ${args.project}`);
    for (const item of items) {
      yield* Console.log(`${item.id} ${item.status} p${item.priority} ${item.title}`);
    }
  }),
).pipe(Command.withDescription("Print every task of a project from its tracker"));

/**
 * Prints the next prune batch (`readPruneBatch`). A read only: it writes
 * nothing, and the checkup decides what to do with each task.
 */
export const pruneCandidatesCommand = Command.make("prune-candidates", { json }, ({ json }) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const registered = (yield* projectList).map((project) => project.name);
    const now = new Date(yield* Clock.currentTimeMillis);
    const batch = yield* readPruneBatch((filter) => tracker.list(filter), registered, now);
    if (json) return yield* Console.log(JSON.stringify(batch.map(plainOptions)));
    if (batch.length === 0) return yield* Console.log("no prune candidates");
    for (const item of batch) {
      yield* Console.log(
        `${item.id} [${item.project}] idle ${idleDaysOf(item, now)}d p${item.priority} ${item.title}`,
      );
    }
  }),
).pipe(Command.withDescription("Print the next prune batch of idle, unclaimed tasks"));

const pruneReason = Flag.String("reason").pipe(
  Flag.withDescription("Why the task is canceled; logged on the task"),
);

/** Cancels one task of a prune batch and logs the reason on it (`cancelPruneCandidate`). */
export const pruneCancelCommand = Command.make(
  "prune-cancel",
  { id, reason: pruneReason },
  (args) =>
    Effect.gen(function* () {
      const reason = yield* prose(args.reason);
      const registered = (yield* projectList).map((project) => project.name);
      const now = new Date(yield* Clock.currentTimeMillis);
      yield* cancelPruneCandidate(yield* Tracker, registered, args.id, reason, now);
      yield* Console.log(`canceled ${args.id}`);
    }),
).pipe(
  Command.withDescription(
    "Cancel one prune-batch task and log the reason on it; after a failure, run it again",
  ),
);

/**
 * A closed run as `foreman runs --json` prints it: the record, with its role
 * and whether it landed by the tasks package's own rules, so a reader that
 * cannot load them (the factory mod) does not copy them.
 */
const RunLine = Schema.Struct({ ...RunRecord.fields, role: Role, landed: Schema.Boolean });

/**
 * The closed runs of one project, oldest first, with the notes an agent left.
 * A run is a fact the world recorded, not a memory: the store holds it, so a
 * read spends nothing and writes nothing.
 */
export const runsCommand = Command.make(
  "runs",
  { project: inProject, since, work, notes, json },
  (args) =>
    Effect.gen(function* () {
      const records = yield* Records;
      const after = Option.getOrElse(args.since, () => "1970-01-01T00:00:00.000Z");
      const onlyWork = Option.getOrUndefined(args.work);
      const closed = (yield* records.closedSince(new Date(after)))
        .filter((run) => run.project === args.project)
        .filter((run) => onlyWork === undefined || run.work === onlyWork)
        .filter((run) => !args.notes || Option.isSome(run.notes));
      const tracker = yield* Tracker;
      const titles = yield* runTitles(tracker, args.project, closed);
      if (args.json) {
        const lines = closed.map((run) => ({
          ...run,
          role: roleOf(run.work),
          landed: landedOf(run.outcome),
        }));
        return yield* Console.log(
          JSON.stringify(yield* Schema.encodeEffect(Schema.Array(RunLine))(lines)),
        );
      }
      for (const run of closed) {
        const lines = [
          `${run.id}  ${run.task} ${titles.get(run.task) ?? run.task}  ${run.work}  rung ${Option.getOrElse(run.rung, () => "-")}  ending ${Option.getOrElse(run.ending, () => "-")}  closed ${Option.match(run.closedAt, { onNone: () => "open", onSome: (at) => at.toISOString() })}`,
        ];
        const noteLines = Option.match(run.notes, {
          onNone: (): ReadonlyArray<string> => [],
          onSome: (text) => text.split("\n"),
        });
        const rows =
          noteLines.length === 0 ? lines : [...lines, ...noteLines.map((note) => `  ${note}`)];
        for (const line of rows) yield* Console.log(line);
      }
    }),
).pipe(
  Command.withDescription("Print a project's closed runs, oldest first"),
  Command.withSubcommands([
    recordCommand,
    runsOfCommand,
    runsCommitsCommand,
    runsAttachCommand,
    runsBackfillCommand,
  ]),
);
