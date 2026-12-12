import { Argument, Command, Flag } from "effect/cli";
import {
  Clock,
  Console,
  Duration,
  Effect,
  type Layer,
  Option,
  Queue,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  performAdopt,
  performApprove,
  performReject,
  performClose,
  performComplete,
  performDescend,
  performFocus,
  performIntervene,
  performKill,
  performOnboard,
  performPreview,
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
  notAuthored,
  waitStepOf,
} from "./dispatcher/index.ts";
import { AgentRole, Fleet, ROLE_ENV, terminalOf, untilDone } from "./fleet.ts";
import { roundsOf } from "./lap.ts";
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
import { publishedOf, taskRowOf } from "./published.ts";
import type { Published } from "./published-schema.ts";
import { publishedPath } from "./paths.ts";
import { serveNotice } from "./serve-notice.ts";
import { Settings } from "./config.ts";
import { Tracker } from "./tracker.ts";
import { prose, type RunRecord } from "tasks";
import { Refused } from "./errors.ts";
import { taskShow } from "./store-commands.ts";
import { QUEUE } from "./pipeline.ts";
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

/** Every row of every view, with the actions each one takes. */
const status = Command.make("status", { json }, ({ json }) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    yield* dispatcher.read;
    const published = publishedOf(yield* SubscriptionRef.get(dispatcher.state), Option.none());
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

/** Set the task's own mode for the step it waits on to `on`. */
export const taskApprove = (input: { readonly id: string }) =>
  runAction("approve", input.id, performApprove);

/** Send a task waiting at a gate back to its author, with the findings it reads next. */
export const taskReject = (input: { readonly id: string; readonly notes: string }) =>
  runAction("reject", input.id, (dispatcher, row) => performReject(dispatcher, row, input.notes));

/** Run the project's preview script in a task's worktree; returns the terminal it runs in. */
export const taskPreview = (input: { readonly id: string }) =>
  runAction("preview", input.id, performPreview);

const reason = Flag.String("reason").pipe(Flag.withDescription("What the task log says"));

const notes = Flag.String("notes").pipe(
  Flag.withSchema(Schema.NonEmptyString),
  Flag.withDescription("The findings the author reads next"),
);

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
    case "reject":
      return finish(
        Command.make(commandName(action), { id, notes }, (args) =>
          taskReject(args).pipe(Effect.andThen(printDone(action, args.id))),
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
    case "descend":
      return keyOnly(taskDescend);
    case "unassign":
      return keyOnly(taskUnassign);
    case "onboard":
      return keyOnly(taskOnboard);
    case "adopt":
      return keyOnly(taskAdopt);
    case "approve":
      return keyOnly(taskApprove);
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

/** The part of the fleet that says whether the caller is one of its workers. */
export type Caller = Pick<Fleet["Service"], "inWorker">;

/**
 * Starts a queued task's author, unless the caller is a fleet worker.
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
  if (state.yours.some((parked) => parked.id === id))
    return `${id} is parked for you: write the decision into the task, then foreman descend ${id}`;
  const taking = state.projects
    .filter((project) => !project.removing)
    .map((project) => project.name);
  return `${id} is not in the queue, which holds ready tasks of the registered projects (${
    taking.length > 0 ? taking.join(", ") : "none"
  }). If it is ready and its project is not listed, register its checkout with foreman project add.`;
};

/**
 * Why a dispatch found no slot. A hand dispatch counts against the same
 * limit as the tick, so the operator's `slots` bounds every agent foreman
 * starts, not only the ones it starts by itself.
 */
export const noFreeSlot = (state: Pick<FleetState, "workers" | "policy">): string => {
  const busy = state.policy.slots - freeSlots(state);
  return `no free slot: ${busy} agent${busy === 1 ? " is" : "s are"} busy and the policy allows ${state.policy.slots}. Wait for one to finish, or raise the limit with foreman policy slots <n>.`;
};

/** Refuses a caller that runs inside a fleet worker's terminal. */
const operatorOnly = (caller: Caller) =>
  caller.inWorker.pipe(
    Effect.flatMap((worker) =>
      worker
        ? new Refused({
            detail:
              "a fleet worker files tasks but never dispatches them: run foreman add without --dispatch, and the operator dispatches",
          })
        : Effect.void,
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

/**
 * One correction round to the author, counted on the author's run.
 *
 * A review allows `MAX_ROUNDS`: an author that cannot act on clear mechanical
 * findings by then is telling the reviewer its rung is too low, and only a
 * returned task records that. So a further round is refused here rather than
 * asked of the reviewer in prose.
 */
const MAX_ROUNDS = 2;

const correct = Command.make("correct", { id, text }, (args) =>
  Effect.gen(function* () {
    const records = yield* Records;
    if (roundsOf(yield* records.show(args.id)) >= MAX_ROUNDS) {
      return yield* new Refused({
        detail: `${args.id} already had ${MAX_ROUNDS} correction rounds; return the task with foreman exit ${args.id} returned instead`,
      });
    }
    yield* (yield* Fleet).say(yield* workerOf(args.id), "author", yield* prose(args.text));
    yield* records.countRound(args.id);
    yield* Console.log(`${args.id}: round sent; run foreman wait ${args.id} --role author`);
  }),
).pipe(
  Command.withDescription(
    "Send the author one round of mechanical findings, and count it; two rounds at most",
  ),
);

const exitName = Argument.String("exit").pipe(
  Argument.withDescription("The exit to name, one the block of the task's open run declares"),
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
    const named = yield* (yield* Dispatcher).exit(
      args.id,
      args.name,
      text === "" ? Option.none() : Option.some(text),
      role,
    );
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
    yield* Console.log(
      `${args.id}: ${args.name} at ${named.block}${named.commit ? ` on ${named.commit}` : ""}`,
    );
  }),
).pipe(
  Command.withDescription(
    "End your run by naming one of the exits your block declares; a second exit in the same run replaces the first",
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
    // A task with no open run of the role fails in the store, naming why.
    yield* (yield* Records).recordWall(args.id, fromEnv, args.reason);
    yield* Console.log(`${args.id}: usage wall recorded on the ${fromEnv} run`);
  }),
).pipe(
  Command.withDescription(
    "Record that your run stopped on its account's usage limit; a harness plugin runs this",
  ),
);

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
      yield* (yield* Records).recordUsage(task, fromEnv, { ...tokens, costUsd: cost });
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

/**
 * Blocks until the reading holds an ask that was not there when the wait
 * began, then prints it. A coordinator agent runs this in the background to
 * learn that the policy is holding a step for its approval.
 *
 * Each poll re-reads the world, so a step the operator has already approved
 * is gone from the next reading and cannot satisfy the wait.
 */
const waitForAsks = (interval: number) =>
  Effect.gen(function* () {
    const dispatcher = yield* Dispatcher;
    const nextWrite = yield* storeWrites(interval);
    const reading = Effect.gen(function* () {
      yield* dispatcher.read;
      return (yield* SubscriptionRef.get(dispatcher.state)).asks;
    });
    const key = (ask: { readonly task: { readonly id: string }; readonly step: string }) =>
      `${ask.task.id} ${ask.step}`;
    const before = new Set((yield* reading).map(key));
    while (true) {
      yield* nextWrite;
      const fresh = (yield* reading).filter((ask) => !before.has(key(ask)));
      if (fresh.length === 0) continue;
      for (const ask of fresh) {
        yield* Console.log(
          `${ask.task.id}: ${ask.step} waits for approval; foreman approve ${ask.task.id}`,
        );
      }
      return;
    }
  });

const settledFlag = Flag.Boolean("settled").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Wait for the task to be dispatched, if queued, and then to leave the pipeline (landed, back in the queue, or canceled), instead of its agents",
  ),
);

const asksFlag = Flag.Boolean("asks").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Wait for a step the policy is holding for approval to appear, instead of a task's agents",
  ),
);

const optionalId = Argument.String("id").pipe(
  Argument.withDescription("A task id; required unless --asks"),
  Argument.optional,
);

const wait = Command.make(
  "wait",
  { id: optionalId, interval, role: waitRole, asks: asksFlag, settled: settledFlag },
  (args) =>
    Effect.gen(function* () {
      if (args.asks) {
        if (Option.isSome(args.id) || args.settled) {
          return yield* new Refused({
            detail: "--asks waits for any task, so it takes no id and no --settled",
          });
        }
        return yield* Effect.scoped(waitForAsks(args.interval));
      }
      if (Option.isNone(args.id)) {
        return yield* new Refused({ detail: "wait needs a task id, or --asks" });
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
    "Wait until a task's agents name an exit, block, are stopped or vanish, then print its status; --settled waits for it to leave the pipeline; --asks waits for a step to need approval",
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
    ? drawing?.nodes
        .flatMap((candidate) => ("exits" in candidate ? candidate.exits : []))
        .find((candidate) => candidate.id === exitId.value)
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
    waitingForApproval:
      dashboardRow?.ask === undefined
        ? null
        : {
            step: dashboardRow.ask.step,
            choices: dashboardRow.actions,
          },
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
  Command.provide(usage, services),
  Command.provide(dispatch, services),
  Command.provide(add, services),
  Command.provide(prompt, services),
  Command.provide(wait, services),
  Command.provide(watch, services),
  ...ACTIONS_LIST.map((action) => actionCommand(action, services)),
];

/** What a one-shot command reads. */
type Services<E> = Layer.Layer<Dispatcher | Fleet | Records | Settings | Tracker, E>;
