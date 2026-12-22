import { protectedHoldOf } from "./protected-hold.ts";
import { Argument, Command, Flag } from "effect/cli";
import {
  Clock,
  Console,
  Duration,
  Effect,
  FileSystem,
  type Layer,
  Option,
  Queue,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  performAdopt,
  performClose,
  performComplete,
  performDescend,
  performProtectionDecision,
  performFocus,
  performIntervene,
  performKill,
  performOnboard,
  performPreview,
  performOverrule,
  performCancel,
  performRelease,
  performRequeueFresh,
  performRetry,
  performUnassign,
  rowFor,
} from "./actions.ts";
import {
  Dispatcher,
  type FleetState,
  freeSlots,
  noFreeSlot,
  notAuthored,
  waitStepOf,
} from "./dispatcher/index.ts";
import { AgentRole, Fleet, ROLE_ENV, terminalOf, untilDone } from "./fleet.ts";
import { callerRun, fencedOut, refuseFenced } from "./fenced-write.ts";
import { callerReference, REF, Records } from "./records.ts";
import { actionsFor, rowsForView, type ColumnRow } from "./view.ts";
import {
  ACTION_HELP,
  ACTIONS_LIST,
  commandName,
  INTERVENTIONS,
  VIEWS,
  type Action,
  type Intervention,
} from "./view-names.ts";
import { publishedOf, readPublished, taskRowOf } from "./published.ts";
import { Published } from "./published-schema.ts";
import { publishedPath } from "./paths.ts";
import { serveNotice } from "./serve-notice.ts";
import { serveRunning } from "./serve-lock.ts";
import { Settings } from "./config.ts";
import { Tracker } from "./tracker.ts";
import { prose, type RunRecord } from "tasks";
import { Refused } from "./errors.ts";
import { taskShow } from "./store-commands.ts";
import { exitsOf, QUEUE } from "./pipeline.ts";
import { storeSignals } from "./signals.ts";

/**
 * The lifecycle as one-shot commands.
 *
 * Each command reads the world once, the way a tick begins, and then does one
 * thing a dashboard key or a tick would do. Commands hold no state between
 * runs, so a command and the running dispatcher act on the same world without
 * coordinating: whatever one changes, the other reads back on its next look.
 * Pausing is `foreman policy`, because the pause lives in the policy file,
 * which every process reads.
 *
 * Dispatch and each row action in `ACTIONS_LIST` are exported Effects the CLI
 * and the coming UI contract both call; handlers only parse, call and print.
 */

const id = Argument.String("id").pipe(
  Argument.withDescription("A task id, or the project, provider or branch a row is keyed by"),
);

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

/**
 * The lines `foreman status` prints: the serve notice first when no serve
 * runs, then every row with the actions each one takes.
 */
export const statusLines = (published: Published, notice: Option.Option<string>): string[] => {
  const rows = published.rows;
  const body =
    rows.length === 0
      ? ["nothing queued, working or waiting"]
      : rows.flatMap((row) => [
          `${row.view.padEnd(9)} ${row.key}  ${row.label}${row.actions.length > 0 ? `  [${row.actions.join(" ")}]` : ""}`,
          ...(row.detail ? [`${" ".repeat(10)}${row.detail}`] : []),
        ]);
  return [...Option.toArray(notice), ...body];
};

/**
 * What `foreman status` shows: serve's own published reading while serve runs,
 * else a reading this process takes.
 *
 * Serve's reading carries its own state (`dispatcher`), which a one-shot
 * process has none of. An unreadable file falls back to this process's reading.
 */
export const statusReading = <E, R>(
  statePath: string,
  own: Effect.Effect<Published, E, R>,
): Effect.Effect<Published, E, R | FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (yield* serveRunning(statePath).pipe(Effect.orElseSucceed(() => false))) {
      const served = yield* readPublished(statePath).pipe(Effect.option);
      if (Option.isSome(served)) return served.value;
    }
    return yield* own;
  });

/** Every row of every view, with the actions each one takes. */
const status = Command.make("status", { json }, ({ json }) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    const published = yield* statusReading(
      publishedPath(),
      dispatcher.read.pipe(
        Effect.andThen(SubscriptionRef.get(dispatcher.state)),
        Effect.map((state) => publishedOf(state, Option.none())),
      ),
    );
    const notice = yield* serveNotice(publishedPath());
    if (json) {
      // stdout stays valid JSON, so the notice goes to stderr.
      yield* Option.match(notice, { onNone: () => Effect.void, onSome: Console.error });
      return yield* Console.log(JSON.stringify(published, null, 2));
    }
    for (const line of statusLines(published, notice)) yield* Console.log(line);
  }),
).pipe(
  Command.withDescription("List every row the dashboard would show, with the commands each takes"),
);

/**
 * Runs one action's dispatcher call on the row an id names, or refuses with why
 * it cannot. Returns the call's own result, so each verb keeps its types.
 */
const runAction = <A, E>(
  action: Action,
  key: string,
  run: (dispatcher: Dispatcher["Service"], row: ColumnRow) => Effect.Effect<A, E> | undefined,
) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    yield* dispatcher.read;
    const state = yield* SubscriptionRef.get(dispatcher.state);
    const row = rowFor(state, key, action);
    const command = row && run(dispatcher, row);
    if (!command) {
      const offered = VIEWS.flatMap((view) =>
        rowsForView(view, state)
          .filter((candidate) => candidate.key === key)
          .map(
            (candidate) =>
              `${view}: ${actionsFor(candidate.column, candidate).map(commandName).join(" ") || "none"}`,
          ),
      );
      return yield* new Refused({
        detail:
          `${commandName(action)} does not apply to ${key}` +
          (offered.length === 0 ? ": no row has that key" : ` (it takes ${offered.join("; ")})`),
      });
    }
    return yield* command;
  });

/**
 * The line a row action leaves when it has nothing to report, then the serve
 * notice: the action only writes the world, and a tick settles it.
 */
const printDone = (action: Action, key: string) =>
  Console.log(`${commandName(action)} ${key}: done`).pipe(
    Effect.andThen(serveNotice(publishedPath())),
    Effect.flatMap((notice) =>
      Option.match(notice, { onNone: () => Effect.void, onSome: Console.log }),
    ),
  );

/** Close a queued task by hand. */
export const taskComplete = (input: { readonly id: string; readonly reason: string }) =>
  runAction("complete", input.id, (dispatcher, row) =>
    performComplete(dispatcher, row, input.reason),
  );

/** Reopen a question foreman answered from an earlier decision. */
export const taskOverrule = (input: { readonly id: string }) =>
  runAction("overrule", input.id, performOverrule);

/** Start a fresh agent where a worker vanished. */
export const taskRetry = (input: { readonly id: string }) =>
  runAction("retry", input.id, performRetry);

/** Hand a claimed task back to the queue and take its workspace down. */
export const taskRelease = (input: { readonly id: string }) =>
  runAction("release", input.id, performRelease);

/** Delete a returned task's branch and worktree, so its next author starts from the trunk. */
export const taskRequeueFresh = (input: { readonly id: string }) =>
  runAction("requeueFresh", input.id, performRequeueFresh);

/** Delete a returned task's branch and worktree, and cancel the task. */
export const taskCancel = (input: { readonly id: string }) =>
  runAction("cancel", input.id, performCancel);

/** Take down a workspace whose task nothing owns. */
export const taskClose = (input: { readonly id: string }) =>
  runAction("close", input.id, performClose);

/** Focus a vanished worker's pane so you can continue by hand. */
export const taskTakeOver = (input: { readonly id: string }) =>
  runAction("takeOver", input.id, performFocus);

/** Focus the pane of a task's live agent. */
export const taskFocus = (input: { readonly id: string }) =>
  runAction("focus", input.id, performFocus);

/** Stop a live attempt, log why, and requeue the task on the same rung. */
export const taskKill = (input: { readonly id: string; readonly reason: Option.Option<string> }) =>
  runAction("kill", input.id, (dispatcher, row) => performKill(dispatcher, row, input.reason));

/**
 * Resume a task at a rung, or send an agent to diagnose or review its last
 * attempt. The rung is absent for a review of a committed attempt, which takes
 * no rung, so the dispatcher gets undefined there.
 */
export const taskIntervene = (input: {
  readonly id: string;
  readonly how: Intervention;
  readonly rung: Option.Option<string>;
}) =>
  runAction("intervene", input.id, (dispatcher, row) =>
    performIntervene(dispatcher, row, input.how, Option.getOrUndefined(input.rung)),
  );

export const taskProtectionDecision = (input: {
  readonly id: string;
  readonly decision: "approve" | "return";
  readonly hold: string;
}) =>
  runAction(input.decision, input.id, (dispatcher, row) =>
    performProtectionDecision(dispatcher, row, input.decision, input.hold),
  );

/** Take back the last recorded failure, moving the task one rung down. */
export const taskDescend = (input: { readonly id: string }) =>
  runAction("descend", input.id, performDescend);

/** End an open review run that no reviewer is behind. */
export const taskUnassign = (input: { readonly id: string }) =>
  runAction("unassign", input.id, performUnassign);

/** Send an agent to salvage the uncommitted work holding a project. */
export const taskOnboard = (input: { readonly id: string }) =>
  runAction("onboard", input.id, performOnboard);

/** Put an unread branch in front of a reviewer. */
export const taskAdopt = (input: { readonly id: string }) =>
  runAction("adopt", input.id, performAdopt);

/** Run the project's preview script in a task's worktree; returns the terminal it runs in. */
export const taskPreview = (input: { readonly id: string }) =>
  runAction("preview", input.id, performPreview);

const reason = Flag.String("reason").pipe(Flag.withDescription("What the task log says"));

const how = Flag.Literals("how", INTERVENTIONS).pipe(
  Flag.withDescription("Resume at a rung, or diagnose or review the last attempt"),
);

const rung = Flag.String("rung").pipe(Flag.withDescription("A ladder rung by name"), Flag.optional);

/**
 * One subcommand per dashboard action. The three that ask a question in the
 * dashboard take its answer as an option instead.
 */
const actionCommand = <E>(action: Action, services: Services<E>) => {
  const finish = <Input, ContextInput, CommandError, R>(
    command: Command.Command<string, Input, ContextInput, CommandError, R>,
  ) => Command.provide(Command.withDescription(command, ACTION_HELP[action]), services);
  /** A row action whose only input is the row key. */
  const keyOnly = <A, EV, RV>(verb: (input: { readonly id: string }) => Effect.Effect<A, EV, RV>) =>
    finish(
      Command.make(commandName(action), { id }, (args) =>
        verb({ id: args.id }).pipe(Effect.andThen(printDone(action, args.id))),
      ),
    );
  switch (action) {
    case "complete":
      return finish(
        Command.make(commandName(action), { id, reason }, (args) =>
          taskComplete(args).pipe(Effect.andThen(printDone(action, args.id))),
        ),
      );
    case "kill":
      return finish(
        Command.make(commandName(action), { id, reason: Flag.optional(reason) }, (args) =>
          taskKill(args).pipe(Effect.andThen(printDone(action, args.id))),
        ),
      );
    case "intervene":
      return finish(
        Command.make(commandName(action), { id, how, rung }, (args) =>
          taskIntervene(args).pipe(Effect.andThen(printDone(action, args.id))),
        ),
      );
    case "preview":
      return finish(
        Command.make(commandName(action), { id }, (args) =>
          taskPreview(args).pipe(
            Effect.flatMap((terminal) =>
              Console.log(`${commandName(action)} ${args.id}: running in hc terminal ${terminal}`),
            ),
          ),
        ),
      );
    case "overrule":
      return keyOnly(taskOverrule);
    case "retry":
      return keyOnly(taskRetry);
    case "release":
      return keyOnly(taskRelease);
    case "requeueFresh":
      return keyOnly(taskRequeueFresh);
    case "cancel":
      return keyOnly(taskCancel);
    case "close":
      return keyOnly(taskClose);
    case "takeOver":
      return keyOnly(taskTakeOver);
    case "focus":
      return keyOnly(taskFocus);
    case "approve":
    case "return":
      return finish(
        Command.make(
          commandName(action),
          {
            id,
            hold: Flag.String("hold").pipe(
              Flag.withDescription("The identifier in the attention row"),
            ),
          },
          (args) =>
            taskProtectionDecision({ ...args, decision: action }).pipe(
              Effect.andThen(printDone(action, args.id)),
            ),
        ),
      );
    case "descend":
      return keyOnly(taskDescend);
    case "unassign":
      return keyOnly(taskUnassign);
    case "onboard":
      return keyOnly(taskOnboard);
    case "adopt":
      return keyOnly(taskAdopt);
  }
};

const dispatch = Command.make("dispatch", { id, rung }, (args) =>
  Effect.gen(function* () {
    const started = yield* dispatchQueued(yield* Dispatcher, yield* Fleet, args.id, args.rung);
    yield* Console.log(
      `${args.id}: dispatched on ${started.rung}; see foreman status, or foreman wait ${args.id}`,
    );
  }),
).pipe(
  Command.withDescription(
    "Start a queued task's author now, when the policy has a free slot, on the rung a tick would choose or on --rung; the operator's, never a worker's",
  ),
);

/** The part of the dispatcher that starts one queued task's author. */
export type Dispatching = Pick<Dispatcher["Service"], "read" | "state" | "author">;

/** The part of the fleet that says which party the caller acts for. */
export type Caller = Pick<Fleet["Service"], "callerRole">;

/**
 * Starts a queued task's author, for the operator only.
 * `foreman dispatch` runs this; `foreman add --dispatch` makes the same check
 * before it files, then starts the author through `startAuthor`.
 */
export const dispatchQueued = Effect.fn("dispatchQueued")(function* (
  dispatcher: Dispatching,
  caller: Caller,
  id: string,
  rung: Option.Option<string>,
) {
  yield* operatorOnly(caller);
  return yield* startAuthor(dispatcher, id, rung);
});

/**
 * Why a task the operator named is not in the dispatcher's queue.
 *
 * The queue holds only the ready tasks of registered projects, so a
 * task that `tasks ready` lists can still be missing from it. The refusal names
 * the projects that do take work, because "not in the queue" alone sends the
 * operator to `foreman queue -p`, which lists the task.
 */
export const notQueued = (id: string, state: Pick<FleetState, "projects" | "yours">): string => {
  const parked = state.yours.find((task) => task.id === id);
  if (protectedHoldOf(parked?.parked) !== undefined) {
    return `${id} has protected changes waiting for a decision. See foreman status.`;
  }
  if (parked !== undefined)
    return `${id} is parked for you: write the decision into the task, then foreman descend ${id}`;
  const taking = state.projects
    .filter((project) => !project.removing)
    .map((project) => project.name);
  return `${id} is not in the queue, which holds ready tasks of the registered projects (${
    taking.length > 0 ? taking.join(", ") : "none"
  }). If it is ready and its project is not listed, register its checkout with foreman project add.`;
};

/** Refuses every caller but the operator: a fleet worker or the checkup. */
const operatorOnly = (caller: Caller) =>
  caller.callerRole.pipe(
    Effect.flatMap((role) =>
      role === "operator"
        ? Effect.void
        : new Refused({
            detail:
              role === "worker"
                ? "a fleet worker files tasks but never dispatches them: run foreman add without --dispatch, and the operator dispatches"
                : "the checkup never dispatches: the operator starts agents",
          }),
    ),
  );

/**
 * Starts a queued task's author after one reading of the world, on the rung a
 * tick would choose or on the one named. When the dispatcher starts nothing, it
 * refuses with the dispatcher's reason.
 */
const startAuthor = Effect.fn("startAuthor")(function* (
  dispatcher: Dispatching,
  id: string,
  rung: Option.Option<string>,
) {
  yield* dispatcher.read;
  const state = yield* SubscriptionRef.get(dispatcher.state);
  const task = state.queue.find((candidate) => candidate.id === id);
  if (!task) return yield* new Refused({ detail: notQueued(id, state) });
  if (freeSlots(state) <= 0) return yield* new Refused({ detail: noFreeSlot(state) });
  const authored = yield* dispatcher.author(task, rung);
  if (authored._tag !== "Started") return yield* new Refused({ detail: notAuthored(authored) });
  return { id, rung: authored.rung };
});

const title = Argument.String("title").pipe(Argument.withDescription("The new task's title"));

const project = Flag.String("project").pipe(
  Flag.withAlias("p"),
  Flag.withDescription("The project, which picks its tracker"),
);

const description = Flag.String("description").pipe(
  Flag.withAlias("d"),
  Flag.withDescription("What the task is, and what done means; - reads it from stdin"),
  Flag.withDefault(""),
);

const labels = Flag.String("label").pipe(
  Flag.withAlias("l"),
  Flag.withDescription("A label, such as size:2; repeat it for more"),
  Flag.atLeast(0),
);

const reference = Flag.String("ref").pipe(
  Flag.withDescription("Caller reference stored as the task label ref:<text>"),
  Flag.optional,
);

const dispatchNow = Flag.Boolean("dispatch").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Start the new task's author at once, as foreman dispatch does; the operator's, never a worker's",
  ),
);

const dispatchRung = Flag.String("rung").pipe(
  Flag.withDescription("The ladder rung to dispatch on; needs --dispatch"),
  Flag.optional,
);

const proposed = Flag.Boolean("proposed").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "File the task as proposed, so it is not ready work until the operator opens it",
  ),
);

/** What `foreman add` is told. */
export interface Filing {
  readonly title: string;
  readonly project: string;
  readonly description: string;
  readonly labels: ReadonlyArray<string>;
  readonly reference: Option.Option<string>;
  readonly status: "open" | "proposed";
  readonly dispatch: boolean;
  readonly rung: Option.Option<string>;
}

/**
 * Files a task in its project's tracker and prints its id, then, with
 * `dispatch`, starts its author.
 *
 * A fleet worker's `dispatch` is refused before anything is filed, so the
 * worker's retry without it files the task once. The id is printed before the
 * dispatch, because a dispatch that fails leaves the task filed, and the
 * caller needs its id to dispatch it again.
 */
export const fileTask = Effect.fn("fileTask")(function* (
  filing: Filing,
  tracker: Pick<Tracker["Service"], "add">,
  dispatcher: Dispatching,
  caller: Caller,
) {
  if (Option.isSome(filing.rung) && !filing.dispatch) {
    return yield* new Refused({
      detail: "--rung names the rung of a dispatch, so it needs --dispatch",
    });
  }
  if (Option.isSome(filing.reference) && filing.reference.value.trim() === "") {
    return yield* new Refused({ detail: "--ref needs non-empty text" });
  }
  if (filing.dispatch) yield* operatorOnly(caller);
  const id = yield* tracker.add({
    project: filing.project,
    title: filing.title,
    description: yield* prose(filing.description),
    labels: [
      ...filing.labels,
      ...Option.toArray(Option.map(filing.reference, (value) => `${REF}${value}`)),
    ],
    status: filing.status,
  });
  yield* Console.log(id);
  if (!filing.dispatch) return;
  const started = yield* startAuthor(dispatcher, id, filing.rung).pipe(
    Effect.catchTag("Refused", (refused) =>
      Effect.fail(new Refused({ detail: `${id} is filed but not dispatched: ${refused.detail}` })),
    ),
  );
  yield* Console.log(
    `${id}: dispatched on ${started.rung}; see foreman status, or foreman wait ${id}`,
  );
});

const add = Command.make(
  "add",
  {
    title,
    project,
    description,
    labels,
    reference,
    dispatch: dispatchNow,
    rung: dispatchRung,
    proposed,
  },
  ({ proposed: asProposed, ...filing }) =>
    Effect.gen(function* () {
      yield* fileTask(
        { ...filing, status: asProposed ? "proposed" : "open" },
        yield* Tracker,
        yield* Dispatcher,
        yield* Fleet,
      );
    }),
).pipe(
  Command.withDescription(
    "File a task in a project's tracker and print its id; --ref stores a caller reference as a label; --proposed holds it out of ready work; --dispatch also starts its author, and a fleet worker may not pass it",
  ),
);

const role = Argument.Literals("role", ["author", "review"] as const);

const prompt = Command.make("prompt", { role, id }, (args) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    // A one-shot process has observed nothing yet: the projects and pipelines
    // the prompt is made from come from one reading of the world.
    yield* dispatcher.read;
    const text = yield* dispatcher.prompt(args.role, args.id);
    if (text === undefined) {
      return yield* new Refused({
        detail: `no ${args.role} prompt for ${args.id}: its project is not managed, or it has no branch to review`,
      });
    }
    yield* Console.log(text);
  }),
).pipe(Command.withDescription("Print the prompt foreman would send an author or reviewer"));

const text = Argument.String("text").pipe(
  Argument.withDescription("What the agent is told; - reads it from stdin"),
);

const sayRole = Flag.Literals("role", ["author", "review"] as const).pipe(
  Flag.withDescription("Which of the task's agents to tell"),
  Flag.withDefault("author" as const),
);

/** The live worker of a task, or a refusal naming why there is none. */
const workerOf = (task: string) =>
  Effect.gen(function* () {
    const worker = (yield* (yield* Fleet).roster).find((candidate) => candidate.task === task);
    if (!worker) return yield* new Refused({ detail: `${task} has no workspace` });
    return worker;
  });

const say = Command.make("say", { id, role: sayRole, text }, (args) =>
  Effect.gen(function* () {
    yield* (yield* Fleet).say(yield* workerOf(args.id), args.role, yield* prose(args.text));
    yield* Console.log(`${args.id}: ${args.role} is working on it`);
  }),
).pipe(
  Command.withDescription(
    "Send a message to a task's live agent, returning once it is working on it",
  ),
);

const correct = Command.make("correct", { id, text }, (args) =>
  Effect.gen(function* () {
    const sent = yield* (yield* Dispatcher).correct(args.id, yield* prose(args.text));
    if (sent._tag === "NoReview") {
      return yield* new Refused({ detail: `${args.id} has no open review to send a round from` });
    }
    if (sent._tag === "Limit") {
      return yield* new Refused({
        detail: `${args.id} already had ${sent.max} correction rounds; return the task with foreman exit ${args.id} returned instead`,
      });
    }
    if (sent._tag === "Full") {
      return yield* new Refused({
        detail: `no free slot for a correction round, and the reviewer holds no slot to give; return the task with foreman exit ${args.id} returned and include the findings in the exit notes`,
      });
    }
    if (sent._tag === "RoundOpen") {
      return yield* new Refused({
        detail: `${args.id} has a correction round still open; foreman wait ${args.id} --role author first`,
      });
    }
    if (sent._tag === "NoAuthor") {
      return yield* new Refused({ detail: `${args.id} has no author to send a round to` });
    }
    yield* Console.log(
      `${args.id}: round sent${sent.fresh ? " to a fresh session" : ""}; run foreman wait ${args.id} --role author`,
    );
  }),
).pipe(
  Command.withDescription(
    "Start an author run for mechanical findings; with no free slot it takes the reviewer's slot. Two rounds at most",
  ),
);

const exitName = Argument.String("exit").pipe(
  Argument.withDescription(
    "The exit to name: one the block of the task's open run declares, or blocked-<reason> (decision, prerequisite, stale-brief, environment)",
  ),
);

const exitNotes = Argument.String("notes").pipe(
  Argument.withDescription(
    "What the next agent should know, such as a reviewer's findings; - reads it from stdin",
  ),
  Argument.optional,
);

const exit = Command.make("exit", { id, name: exitName, notes: exitNotes }, (args) =>
  Effect.gen(function* () {
    const text = Option.isSome(args.notes) ? (yield* prose(args.notes.value)).trim() : "";
    // An agent's role comes from its environment; a person's shell has none,
    // and names an exit on whichever agent run is open.
    const fromEnv = process.env[ROLE_ENV];
    const role = Schema.is(AgentRole)(fromEnv) ? fromEnv : undefined;
    const caller = yield* callerRun;
    const named = yield* (yield* Dispatcher).exit(
      args.id,
      args.name,
      text === "" ? Option.none() : Option.some(text),
      role,
      caller,
    );
    if (named._tag === "Fenced") return yield* fencedOut(args.id, named.line);
    if (named._tag === "NoRun") {
      return yield* new Refused({
        detail: `${args.id} has no open ${role ?? "agent"} run to name an exit on`,
      });
    }
    if (named._tag === "Undeclared") {
      return yield* new Refused({
        detail: `${named.block} declares no exit ${args.name}; its exits are ${named.declared.join(", ")}`,
      });
    }
    if (named._tag === "NoBlocker") {
      return yield* new Refused({
        detail: `no open task blocks ${args.id}, so ${args.name} would leave it ready at once. ${named.reason === "decision" ? `File the question first (foreman add "<question>" -p ${named.project} -l question), then run foreman blocks <question id> ${args.id}. A question that is already done has its answer on its log (foreman show <question id>): go on with it` : `Run foreman blocks <prerequisite id> ${args.id} first`}`,
      });
    }
    if (named._tag === "Conflicts") {
      return yield* new Refused({
        detail: `${args.id}'s branch no longer merges into its target: merging conflicts in ${named.paths.join(", ")}. Merge the target in, resolve those paths and commit before you name ${args.name}`,
      });
    }
    yield* Console.log(
      `${args.id}: ${args.name} at ${named.block}${named.commit ? ` on ${named.commit}` : ""}`,
    );
  }),
).pipe(
  Command.withDescription(
    "End your run by naming one of the exits your block declares, or a blocked-<reason>; a second exit in the same run replaces the first",
  ),
);

const wallReason = Argument.String("reason").pipe(
  Argument.withDescription(
    "The harness's own words for the limit, such as its error type and message",
  ),
);

/**
 * Records that the caller's run stopped on its account's usage limit. A
 * harness's plugin runs it, never a person: the run is found by the role the
 * launch put in the agent's environment, and the command neither closes the
 * run nor moves the task. Settle reads it and ends the run `walled`.
 */
const wall = Command.make("wall", { id, reason: wallReason }, (args) =>
  Effect.gen(function* () {
    const fromEnv = process.env[ROLE_ENV];
    if (!Schema.is(AgentRole)(fromEnv)) {
      return yield* new Refused({
        detail: `foreman wall runs in an agent's terminal, whose launch sets ${ROLE_ENV}`,
      });
    }
    const caller = yield* callerRun;
    const records = yield* Records;
    // A task with no open run of the role fails in the store, naming why. A
    // caller that names its run lands only while that run is open, checked in
    // the store's own write.
    const written = yield* records.recordWall(args.id, fromEnv, args.reason, caller);
    if (written === "stale" && caller !== undefined) {
      return yield* refuseFenced(args.id, "wall", caller, fromEnv);
    }
    yield* Console.log(`${args.id}: usage wall recorded on the ${fromEnv} run`);
  }),
).pipe(
  Command.withDescription(
    "Record that your run stopped on its account's usage limit; a harness plugin runs this",
  ),
);

const turnState = Argument.Literals("state", ["ended", "started"]).pipe(
  Argument.withDescription("Whether the caller's turn just ended or just started"),
);

/**
 * Records that the caller's turn ended or started. A harness's hook runs it,
 * never a person: the run is found by the role the launch put in the agent's
 * environment, and the command neither closes the run nor moves the task.
 * Settle reads it to judge a stall from the agent instead of the screen.
 * Refuses outside an agent's terminal, and a caller whose run the fence dropped.
 */
export const recordTurnState = (id: string, state: "ended" | "started") =>
  Effect.gen(function* () {
    const fromEnv = process.env[ROLE_ENV];
    if (!Schema.is(AgentRole)(fromEnv)) {
      return yield* new Refused({
        detail: `foreman turn runs in an agent's terminal, whose launch sets ${ROLE_ENV}`,
      });
    }
    const caller = yield* callerRun;
    const records = yield* Records;
    const at = state === "ended" ? new Date(yield* Clock.currentTimeMillis) : null;
    const written = yield* records.recordTurn(id, fromEnv, at, caller);
    if (written === "stale" && caller !== undefined) {
      return yield* refuseFenced(id, "turn", caller, fromEnv);
    }
    yield* Console.log(`${id}: turn ${state} recorded on the ${fromEnv} run`);
  });

const turn = Command.make("turn", { state: turnState, id }, (args) =>
  recordTurnState(args.id, args.state),
).pipe(Command.withDescription("Record that your turn ended or started; a harness hook runs this"));

const tokenFlag = (name: string, what: string) =>
  Flag.Int(name).pipe(Flag.withDescription(`The run's ${what} tokens`));

/**
 * Records what the caller's run spent, as its harness's totals for the whole
 * run. A harness's plugin runs it after each of the agent's turns, never a
 * person; each report replaces the last. The run is found by the role the
 * launch put in the agent's environment.
 */
const usage = Command.make(
  "usage",
  {
    id,
    input: tokenFlag("input", "input"),
    output: tokenFlag("output", "output"),
    reasoning: tokenFlag("reasoning", "reasoning"),
    cacheRead: tokenFlag("cache-read", "cache read"),
    cacheWrite: tokenFlag("cache-write", "cache write"),
    cost: Flag.Finite("cost").pipe(
      Flag.withDescription("What the run cost in USD; 0 on a subscription"),
    ),
  },
  ({ id: task, cost, ...tokens }) =>
    Effect.gen(function* () {
      const fromEnv = process.env[ROLE_ENV];
      if (!Schema.is(AgentRole)(fromEnv)) {
        return yield* new Refused({
          detail: `foreman usage runs in an agent's terminal, whose launch sets ${ROLE_ENV}`,
        });
      }
      const caller = yield* callerRun;
      const records = yield* Records;
      const written = yield* records.recordUsage(
        task,
        fromEnv,
        { ...tokens, costUsd: cost },
        caller,
      );
      if (written === "stale" && caller !== undefined) {
        return yield* refuseFenced(task, "usage", caller, fromEnv);
      }
      yield* Console.log(`${task}: usage recorded on the ${fromEnv} run`);
    }),
).pipe(Command.withDescription("Record your run's tokens and cost; a harness plugin runs this"));

const interval = Flag.Int("interval").pipe(
  Flag.withDescription(
    "Most seconds between readings when the task store reports no write, for wait or watch",
  ),
  Flag.withDefault(60),
);

/**
 * Starts watching the task store and returns the wait for its next write.
 * A read follows each write instead of a fixed timer, so a caller learns of a
 * change as soon as foreman records it. Writes during a read collapse into
 * one wake. `seconds` bounds each wait, because a write can change nothing
 * the caller reads, and a store watch that fails to start sends no signal.
 */
const storeWrites = (seconds: number) =>
  Effect.gen(function* () {
    const writes = yield* Queue.sliding<void>(1);
    yield* storeSignals.pipe(
      Stream.runForEach(() => Queue.offer(writes, undefined)),
      Effect.forkScoped,
    );
    return Queue.take(writes).pipe(Effect.timeoutOption(Duration.seconds(seconds)), Effect.asVoid);
  });

const waitRole = Flag.Literals("role", ["author", "review"] as const).pipe(
  Flag.withDescription("Wait for this agent only; a reviewer waiting on its author needs this"),
  Flag.optional,
);

const settledFlag = Flag.Boolean("settled").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Wait for the task to be dispatched, if queued, and then to leave the pipeline (landed, back in the queue, or canceled), instead of its agents",
  ),
);

const optionalId = Argument.String("id").pipe(
  Argument.withDescription("A task id"),
  Argument.optional,
);

const wait = Command.make(
  "wait",
  { id: optionalId, interval, role: waitRole, settled: settledFlag },
  (args) =>
    Effect.gen(function* () {
      if (Option.isNone(args.id)) {
        return yield* new Refused({ detail: "wait needs a task id" });
      }
      const taskId = args.id.value;
      if (args.settled) {
        if (Option.isSome(args.role)) {
          return yield* new Refused({
            detail: "--settled waits for the task, not one agent, so it takes no --role",
          });
        }
        return yield* waitSettled(taskId, args.interval);
      }
      const fleet = yield* Fleet;
      const records = yield* Records;
      const role = Option.getOrUndefined(args.role);
      const step = Effect.all([fleet.roster, records.show(taskId)]).pipe(
        Effect.map(([roster, task]) =>
          waitStepOf(
            roster.find((worker) => worker.task === taskId),
            task,
            role,
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* untilDone(step, fleet.awaitTurn(taskId, role), yield* storeWrites(args.interval));
        }),
      );
      const task = yield* records.show(taskId);
      yield* Console.log(`${taskId}: ${task.status}`);
    }),
).pipe(
  Command.withDescription(
    "Wait until a task's agents name an exit, block, are stopped or vanish, then print its status; --settled waits for it to leave the pipeline",
  ),
);

/**
 * Blocks until the task leaves the pipeline, waiting through the queue first
 * when it is not dispatched yet, then prints how: its status, the
 * last exit taken, and the last thing foreman logged on it, which says why a
 * landing failed.
 */
const waitSettled = (taskId: string, interval: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const nextWrite = yield* storeWrites(interval);
      let last: ReturnType<typeof watchLine> | undefined;
      let dispatched = false;
      yield* followChanges({
        next: nextWrite,
        read: () => watchReading(taskId),
        key: (line) => line.status,
        // A task still waiting in the queue has not entered the pipeline, so
        // the wait goes on until it is dispatched and then leaves.
        ended: (line) => {
          dispatched ||= line.status === "in_progress";
          return (
            line.status === "done" || line.status === "canceled" || (dispatched && watchEnded(line))
          );
        },
        print: (line) => Effect.sync(() => void (last = line)),
      });
      if (last === undefined) return;
      const exit = last.lastExit === null ? "" : `, last exit ${last.lastExit}`;
      yield* Console.log(`${taskId}: ${last.status}${exit}`);
      const { task } = yield* taskShow({ id: taskId });
      // foreman's own log line says why the task left; a failed landing appends
      // the whole verification log to it, so only its first line is printed.
      const said = task.logs.findLast((log) => log.message.startsWith("foreman:"));
      if (said !== undefined) {
        yield* Console.log(said.message.split("\n", 1)[0]);
        yield* Console.log(`tasks show ${taskId} has the rest`);
      }
    }),
  );

/** One caller-facing reading of a task, including the dispatcher facts a client needs to follow it. */
const watchLine = (
  task: Effect.Success<ReturnType<typeof taskShow>>["task"],
  state: FleetState,
  step: string | undefined,
  history: ReadonlyArray<RunRecord>,
  at: string,
) => {
  const pipeline = state.pipelines.get(task.project);
  const drawing = pipeline?._tag === "Runs" ? pipeline.pipeline : undefined;
  const node = drawing?.nodes.find((candidate) => candidate.id === step);
  const dashboardRow = taskRowOf(state, task.id);
  const worker = state.workers.find((candidate) => candidate.task === task.id);
  const terminal = terminalOf(worker);
  const last = history.at(-1);
  const running = history.findLast((run) => Option.isNone(run.closedAt));
  const exitId = last === undefined ? Option.none() : last.ending;
  const exit = Option.isSome(exitId)
    ? drawing?.nodes.flatMap(exitsOf).find((candidate) => candidate.id === exitId.value)
    : undefined;
  return {
    task: task.id,
    project: task.project,
    column: dashboardRow?.column ?? null,
    label: dashboardRow?.label ?? null,
    detail: dashboardRow?.detail ?? null,
    actions: dashboardRow?.actions ?? [],
    step: node === undefined ? null : { id: node.id, kind: node.kind },
    model: running === undefined ? null : Option.getOrNull(running.model),
    rung: running === undefined ? null : Option.getOrNull(running.rung),
    hcTerminal: terminal ?? null,
    attachCommand: terminal === undefined ? null : `hc attach ${terminal}`,
    lastExit: exit?.name ?? Option.getOrNull(exitId),
    returnedToQueue: exit?.to === QUEUE,
    callerReference: callerReference(task.labels) ?? null,
    timestamp: at,
    status: task.status,
  };
};

/**
 * A row ends the stream when the task is out of the pipeline: done, canceled,
 * or back in the queue. A landing that fails verification puts the task back
 * at open without an exit to the queue, so the status decides, not the exit.
 */
export const watchEnded = (
  line: Pick<ReturnType<typeof watchLine>, "status" | "returnedToQueue">,
): boolean => line.status !== "in_progress" || line.returnedToQueue;

/** Reads the task projection again, and prints only a new state, stopping on its terminal row. */
export const followChanges = <A, E, R, E2, R2, E3, R3>(input: {
  readonly next: Effect.Effect<void, E3, R3>;
  readonly read: () => Effect.Effect<A, E, R>;
  readonly key: (state: A) => string;
  readonly ended: (state: A) => boolean;
  readonly print: (state: A) => Effect.Effect<void, E2, R2>;
}) =>
  Effect.gen(function* () {
    let previous: string | undefined;
    while (true) {
      const current = yield* input.read();
      const key = input.key(current);
      if (key !== previous) {
        yield* input.print(current);
        previous = key;
      }
      if (input.ended(current)) return;
      yield* input.next;
    }
  });

/** One reading of a task as `watch` prints it. */
const watchReading = (taskId: string) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    yield* dispatcher.read;
    const state = yield* SubscriptionRef.get(dispatcher.state);
    const { task, step, history } = yield* taskShow({ id: taskId });
    return watchLine(
      task,
      state,
      step,
      history,
      new Date(yield* Clock.currentTimeMillis).toISOString(),
    );
  });

const watch = Command.make("watch", { id, json, interval }, (args) =>
  args.json
    ? Effect.scoped(
        Effect.gen(function* () {
          const nextWrite = yield* storeWrites(args.interval);
          yield* followChanges({
            next: nextWrite,
            read: () => watchReading(args.id),
            key: (line) => JSON.stringify({ ...line, timestamp: undefined }),
            ended: watchEnded,
            print: (line) => Console.log(JSON.stringify(line)),
          });
        }),
      )
    : Effect.fail(new Refused({ detail: "watch requires --json" })),
).pipe(
  Command.withDescription(
    "Print one JSON line each time a task changes pipeline state, then exit when it leaves the pipeline",
  ),
);

const submit = Command.make(
  "submit",
  {
    branch: Argument.String("branch"),
    task: Flag.String("task").pipe(Flag.withDescription("Use an existing task"), Flag.optional),
    review: Flag.Boolean("review").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Send the patch through review before landing"),
    ),
  },
  (args) =>
    Effect.gen(function* () {
      const dispatcher = yield* Dispatcher;
      const id = yield* dispatcher.submit(
        process.cwd(),
        args.branch,
        Option.getOrUndefined(args.task),
        args.review ? "review" : "land",
      );
      yield* Console.log(id);
    }),
).pipe(Command.withDescription("Submit a local branch for landing, with optional review"));

/**
 * Every one-shot command, each given the services it reads. Provided per
 * command rather than around the whole program, so `foreman --skill` and the
 * commands that read only the store build none of this.
 */
export const subcommands = <E>(services: Services<E>) => [
  Command.provide(status, services),
  Command.provide(say, services),
  Command.provide(correct, services),
  Command.provide(exit, services),
  Command.provide(wall, services),
  Command.provide(turn, services),
  Command.provide(usage, services),
  Command.provide(dispatch, services),
  Command.provide(submit, services),
  Command.provide(add, services),
  Command.provide(prompt, services),
  Command.provide(wait, services),
  Command.provide(watch, services),
  ...ACTIONS_LIST.map((action) => actionCommand(action, services)),
];

/** What a one-shot command reads. */
type Services<E> = Layer.Layer<Dispatcher | Fleet | Records | Settings | Tracker, E>;
