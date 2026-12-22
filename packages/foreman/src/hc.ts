import { publishedPath, scratchFor } from "./paths.ts";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BunServices } from "@effect/platform-bun";
import { Config, Effect, FileSystem, Layer, Option, Schema as S, Stream } from "effect";
import {
  type AgentRole,
  AgentRole as AgentRoleSchema,
  agentEnv,
  CHECKOUT_ENV,
  CHECKUP_LABEL,
  type CheckupOptions,
  type AttachOptions,
  type CloseOptions,
  Fleet,
  type IntakeOptions,
  type IntakeResult,
  type OpenOptions,
  type SpawnOptions,
  type AgentReport,
  type Pane,
  type LiveTerminal,
  type Worker,
  type WorkerOwner,
  type WorkerState,
  labelFor,
} from "./fleet.ts";
import { FleetError } from "./errors.ts";
import { locateSession } from "sessions";
import { harnessLaunch, type Launch } from "./harness.ts";
import type { Seat } from "./ladder.ts";
import { Repository, type Worktree } from "./repository.ts";
import { spendsName } from "./account.ts";

/**
 * The fleet over hc (herdr-core) terminals, shown by herdr-app.
 *
 * A task's agents are terminals labelled with the task and the role each one
 * runs, so the roster is read back from hc every tick and foreman remembers
 * nothing. The worktree is git's: `Repository` makes and removes it, and a
 * terminal is only ever started inside one that already exists.
 *
 * herdr-app places a terminal by its `herdr.space` and `herdr.tab` labels.
 * Every agent of a task shares one tab, so a reviewer opens beside the author
 * it was sent to read.
 */
export const HcFleet = hcFleetOver().pipe(Layer.provide([Repository.Default, BunServices.layer]));

/**
 * `HcFleet` without its dependencies, so a test can supply a scripted process
 * spawner and repository in place of the real ones.
 */
export function hcFleetOver() {
  return Layer.effect(
    Fleet,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repository = yield* Repository;
      const fs = yield* FileSystem.FileSystem;

      /**
       * Runs one program and reports its exit code and both streams.
       *
       * Exit status is the point: a refusal prints to stderr and exits non-zero,
       * and reading stdout alone turns it into "success with nothing to say".
       */
      const exec = (operation: string, program: string, args: ReadonlyArray<string>, input = "") =>
        Effect.scoped(
          Effect.gen(function* () {
            const process = yield* spawner.spawn(
              ChildProcess.make(program, args, {
                stdin: Stream.make(input).pipe(Stream.encodeText),
              }),
            );
            const [exitCode, stdout, stderr] = yield* Effect.all(
              [
                process.exitCode,
                Stream.decodeText(process.stdout).pipe(Stream.mkString),
                Stream.decodeText(process.stderr).pipe(Stream.mkString),
              ],
              { concurrency: 3 },
            );
            return { exitCode: Number(exitCode), stdout, stderr };
          }),
        ).pipe(Effect.mapError((cause) => new FleetError({ operation, detail: String(cause) })));

      /**
       * One call to hc's API, through `hc connect`.
       *
       * The API rather than the CLI because `hc ls` leaves out the labels and
       * status a roster is built from, and the API lists them in one call.
       */
      const call = <A, I>(
        schema: S.Codec<A, I>,
        operation: string,
        method: string,
        params: Record<string, unknown>,
      ) =>
        exec(
          operation,
          "hc",
          ["connect"],
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`,
        ).pipe(
          Effect.flatMap((result) =>
            S.decodeEffect(S.fromJsonString(Reply))(result.stdout.trim()).pipe(
              Effect.mapError(
                () =>
                  new FleetError({
                    operation,
                    detail: result.stderr.trim() || `hc connect exited ${result.exitCode}`,
                  }),
              ),
            ),
          ),
          Effect.flatMap((reply) =>
            reply.error
              ? Effect.fail(
                  new FleetError({
                    operation,
                    detail: `${method}: ${reply.error.message}${reply.error.data?.kind ? ` (${reply.error.data.kind})` : ""}`,
                  }),
                )
              : S.decodeUnknownEffect(schema)(reply.result).pipe(
                  Effect.mapError((cause) => new FleetError({ operation, detail: String(cause) })),
                ),
          ),
        );

      /**
       * Foreman's own terminals, finished ones included: an agent that exited
       * is a role that is `gone`, which is a question for the operator, and only
       * `stop` and `close` remove the record. Only these are ever acted on. The
       * checkup's terminal is among them; it has no task, so every reader that
       * groups by task drops it.
       */
      const terminals = call(TerminalList, "roster", "terminal.list", {
        all: true,
        labels: { [FLEET]: "foreman" },
      }).pipe(Effect.map((list) => list.terminals));

      /**
       * Live hand-started terminals: a task label and no fleet label. hc matches
       * labels by equality only, so the absent fleet label is checked here. Only
       * live ones are read, since a finished hand terminal is not kept as a
       * record; the coordinator owns its lifecycle.
       */
      const handTerminals = call(TerminalList, "roster", "terminal.list", { all: false }).pipe(
        Effect.map((list) =>
          list.terminals.filter(
            (terminal) =>
              terminal.state === "live" &&
              terminal.labels[TASK] !== undefined &&
              terminal.labels[FLEET] === undefined,
          ),
        ),
      );

      const ofTask = (task: string) =>
        terminals.pipe(
          Effect.map((all) => all.filter((terminal) => terminal.labels[TASK] === task)),
        );

      /** Ends a terminal's program if it still runs, then drops its record. */
      const end = (operation: string, terminal: Pick<Terminal, "address" | "state">) =>
        (terminal.state === "live"
          ? call(S.Unknown, operation, "terminal.kill", { terminal: terminal.address })
          : Effect.void
        ).pipe(
          Effect.andThen(call(S.Unknown, operation, "terminal.rm", { terminal: terminal.address })),
          Effect.asVoid,
        );

      /**
       * Where a task's tab goes: the space of a terminal already open on the
       * task's checkout, so the work appears in the project the operator is in.
       * With none open, the tab gets a space of its own, which herdr-app nests
       * under the project's space because its folder is a linked worktree.
       */
      const placement = (task: string, checkout: string) =>
        call(TerminalList, "spawn", "terminal.list", {}).pipe(
          Effect.map((list) => placementOf(list.terminals, task, checkout)),
          Effect.orElseSucceed(() => placementOf([], task, checkout)),
        );

      const roster = Effect.all([terminals, handTerminals]).pipe(
        Effect.map(([fleet, hand]) => workersOf([...fleet, ...hand])),
      );

      const fail = (operation: string) => (cause: { readonly message: string }) =>
        new FleetError({ operation, detail: cause.message });

      /**
       * Blocks on one terminal's turn through `hc wait`. A check-in and a
       * terminal that went away both return normally: the caller's roster read
       * decides what they mean.
       *
       * A missing terminal is the one answer read despite a non-zero exit: hc
       * reports it as error JSON on stdout. A turn reply counts only with exit 0,
       * and stdout that is not hc's JSON is a failure with stderr as the reason.
       */
      const waitOn = (address: string) =>
        exec("wait", "hc", ["wait", address, "--json"]).pipe(
          Effect.flatMap((result) =>
            Option.match(S.decodeUnknownOption(S.fromJsonString(WaitReply))(result.stdout.trim()), {
              onNone: () =>
                Effect.fail(
                  new FleetError({
                    operation: "wait",
                    detail: result.stderr.trim() || `hc wait exited ${result.exitCode}`,
                  }),
                ),
              onSome: (reply) =>
                "error" in reply
                  ? reply.error.kind === "not_found"
                    ? Effect.void
                    : Effect.fail(
                        new FleetError({
                          operation: "wait",
                          detail: `${address}: ${reply.error.message}`,
                        }),
                      )
                  : result.exitCode === 0
                    ? Effect.void
                    : Effect.fail(
                        new FleetError({
                          operation: "wait",
                          detail: result.stderr.trim() || `hc wait exited ${result.exitCode}`,
                        }),
                      ),
            }),
          ),
        );

      return {
        roster,

        awaitTurn: (task: string, role: AgentRole | undefined) =>
          Effect.gen(function* () {
            const working = (yield* ofTask(task)).filter(
              (terminal) =>
                (role === undefined || terminal.labels[ROLE] === role) &&
                stateOf(terminal) === "working",
            );
            if (working.length === 0) return;
            // The first wait to finish ends the call, whether it succeeded or
            // failed; the others are interrupted, which ends their hc processes.
            yield* Effect.raceAllFirst(working.map((terminal) => waitOn(terminal.address)));
          }),

        open: (options: OpenOptions) =>
          Effect.gen(function* () {
            const existing = (yield* roster).find(
              (worker) => worker.task === options.task && worker.owner === "foreman",
            );
            if (existing) return existing;
            const worktrees = yield* repository
              .worktrees(options.repository)
              .pipe(Effect.mapError(fail("open")));
            const resolution = resolveOpen(worktrees, options);
            switch (resolution.kind) {
              case "adopt":
                yield* Effect.logInfo(
                  `adopting ${options.branch} at ${resolution.path}: nothing runs in it but the worktree survives`,
                );
                break;
              case "restore":
                yield* Effect.logInfo(
                  `putting ${resolution.path} back on ${options.branch}: it was left off its branch`,
                );
                yield* repository
                  .restoreBranch(resolution.path, options.branch)
                  .pipe(Effect.mapError(fail("open")));
                break;
              case "switch":
                yield* repository
                  .checkoutBranch(options.repository, options.branch, options.onto)
                  .pipe(Effect.mapError(fail("open")));
                break;
              case "occupied":
                return yield* new FleetError({
                  operation: "open",
                  detail: `${resolution.path} is another branch's worktree, not ${options.branch}'s`,
                });
              case "create":
                yield* repository
                  .addWorktree(options.repository, options.branch, options.directory, options.onto)
                  .pipe(Effect.mapError(fail("open")));
            }
            return idle(options.task, resolution.path, options.repository);
          }),

        attach: (options: AttachOptions) =>
          roster.pipe(
            Effect.map(
              (workers) =>
                workers.find(
                  (worker) => worker.task === options.task && worker.owner === "foreman",
                ) ?? idle(options.task, options.repository, options.repository),
            ),
          ),

        spawn: (worker: Worker, options: SpawnOptions) =>
          Effect.gen(function* () {
            // One running agent per role, checked against hc rather than against
            // anything foreman remembers: two agents in one worktree edit over
            // each other. A settled one has stopped and nothing will end it on
            // its own, so it does not refuse; it is ended once the replacement
            // has started.
            const held = (yield* ofTask(worker.task)).filter(
              (terminal) => terminal.labels[ROLE] === options.role,
            );
            const live = held.find((terminal) => stillRunning(stateOf(terminal)));
            if (live) {
              return yield* new FleetError({
                operation: "spawn",
                detail: `${worker.task} already runs a ${options.role} in ${live.address}`,
              });
            }
            // A hand-started agent in the same role shares the worktree, so the
            // same refusal applies to it, though foreman never ends it.
            const handHeld = (yield* handTerminals).find(
              (other) =>
                other.labels[TASK] === worker.task &&
                (other.labels[ROLE] ?? "author") === options.role &&
                stillRunning(stateOf(other)),
            );
            if (handHeld) {
              return yield* new FleetError({
                operation: "spawn",
                detail: `${worker.task} is worked by a hand-started ${options.role} in ${handHeld.address}`,
              });
            }

            const launch = harnessLaunch({
              ...options,
              directory: worker.directory,
              repository: worker.repository,
            });
            const place = yield* placement(worker.task, worker.repository ?? worker.directory);
            const scratch = scratchFor(worker.task);
            yield* fs
              .makeDirectory(scratch, { recursive: true })
              .pipe(Effect.mapError(fail("spawn")));
            const started = yield* call(Started, "spawn", "terminal.run", {
              argv: launch.argv,
              // The agent names its role to `foreman exit`, so an exit lands on
              // its own run and never on another role's open run in the task.
              env: {
                ...launch.env,
                ...agentEnv(worker.task, options.role, options.run, worker.repository, scratch),
                ...(options.kind === "claude" ? { FOREMAN_STATE: publishedPath() } : {}),
              },
              cwd: worker.directory,
              // A worker belongs to the fleet, not to whichever terminal foreman
              // was started from: ending foreman must not end its agents.
              no_parent: true,
              labels: {
                [FLEET]: "foreman",
                [TASK]: worker.task,
                [ROLE]: options.role,
                ...(options.run === undefined ? {} : { [RUN]: String(options.run) }),
                ...(worker.repository === undefined ? {} : { [REPOSITORY]: worker.repository }),
                "herdr.space": place.space,
                "herdr.tab": place.tab,
              },
            });
            // herdr-app keeps every terminal it shows, so an agent killed by a
            // signal — the OOM killer's way — is replaced by a shell that looks
            // live and reports nothing. The pid foreman started is what tells
            // that shell from the agent; see `stateOf`.
            yield* call(S.Unknown, "spawn", "terminal.label", {
              terminal: started.address,
              labels: { [PID]: String(started.pid) },
            }).pipe(
              // An agent this dispatch cannot account for is ended, not left to
              // work a task the caller is about to hand back.
              Effect.onError(() =>
                end("spawn", { address: started.address, state: "live" }).pipe(Effect.ignore),
              ),
            );

            yield* Effect.forEach(held, (spent) => end("spawn", spent).pipe(Effect.ignore), {
              discard: true,
            });
            return { kind: options.kind, model: options.model };
          }),

        sessionOf: (worker: Worker, role: AgentRole) =>
          Effect.gen(function* () {
            const target = (yield* ofTask(worker.task)).find(
              (terminal) => terminal.labels[ROLE] === role && terminal.state === "live",
            );
            if (target === undefined) return Option.none<string>();
            // The finder reads the harness's own session store, so it can fail on a
            // store it cannot read; that is no session, not a fleet error.
            return yield* Effect.try(() =>
              Option.fromNullishOr(
                locateSession({
                  app: target.status?.app ?? null,
                  argv: target.foreground?.argv ?? [],
                  cwd: target.foreground?.cwd ?? target.cwd,
                  createdMs: target.created_ms,
                })?.id,
              ),
            ).pipe(Effect.orElseSucceed(() => Option.none<string>()));
          }),

        say: (worker: Worker, role: AgentRole, text: string) =>
          Effect.gen(function* () {
            const target = (yield* ofTask(worker.task)).find(
              (terminal) => terminal.labels[ROLE] === role && terminal.state === "live",
            );
            if (!target) {
              return yield* new FleetError({
                operation: "say",
                detail: `${worker.task} has no live ${role}`,
              });
            }
            yield* call(S.Unknown, "say", "terminal.send", { terminal: target.address, text });
          }),

        screen: (worker: Worker, role: AgentRole, lines: number) =>
          Effect.gen(function* () {
            const target = (yield* ofTask(worker.task)).find(
              (terminal) => terminal.labels[ROLE] === role,
            );
            if (!target) return Option.none<string>();
            const read = yield* call(ScreenText, "screen", "terminal.read", {
              terminal: target.address,
              lines,
            });
            return Option.some(read.text);
          }),

        stop: (worker: Worker, role: AgentRole) =>
          ofTask(worker.task).pipe(
            Effect.flatMap((all) =>
              Effect.forEach(
                all.filter((terminal) => terminal.labels[ROLE] === role),
                (terminal) => end("stop role", terminal),
                { discard: true },
              ),
            ),
          ),

        preview: (worker: Worker, command: string) =>
          Effect.gen(function* () {
            if (worker.worktree === undefined) {
              return yield* new FleetError({
                operation: "preview",
                detail: `${worker.task} has no worktree to preview`,
              });
            }
            const found = yield* call(TerminalList, "preview", "terminal.list", {
              labels: { [PREVIEW]: worker.task },
            });
            const live = found.terminals.find((terminal) => terminal.state === "live");
            if (live) return live.address;
            const place = yield* placement(worker.task, worker.repository ?? worker.directory);
            const started = yield* call(Started, "preview", "terminal.run", {
              argv: [command],
              cwd: worker.worktree,
              name: `preview-${worker.task}`,
              // A dev server outlives the one-shot command that started it.
              no_parent: true,
              labels: {
                [PREVIEW]: worker.task,
                "herdr.space": place.space,
                "herdr.tab": place.tab,
              },
            });
            return started.address;
          }),

        intake: (options: IntakeOptions) =>
          Effect.gen(function* () {
            const open = (yield* call(TerminalList, "intake", "terminal.list", {})).terminals;
            const plan = intakePlan(open, options.project, options.checkout);
            if (plan._tag === "send") {
              yield* call(S.Unknown, "intake", "terminal.send", {
                terminal: plan.address,
                text: options.words,
              });
              return { address: plan.address, started: false } satisfies IntakeResult;
            }
            const seat = yield* options.seat;
            const launch = intakeLaunch(
              seat,
              options.checkout,
              intakePrompt(options.instructions, options.words),
            );
            const started = yield* call(Started, "intake", "terminal.run", {
              argv: launch.argv,
              env: launch.env,
              cwd: options.checkout,
              name: `intake-${options.project}`,
              // The agent belongs to the operator's conversation, not to the
              // terminal foreman was started from.
              no_parent: true,
              labels: plan.labels,
            });
            return { address: started.address, started: true } satisfies IntakeResult;
          }),

        checkup: (options: CheckupOptions) =>
          Effect.gen(function* () {
            const today = (yield* call(TerminalList, "checkup", "terminal.list", {
              all: true,
              labels: { [CHECKUP_LABEL]: options.day },
            })).terminals[0];
            if (today !== undefined) return { address: today.address, started: false };
            const open = (yield* call(TerminalList, "checkup", "terminal.list", {})).terminals;
            const place = placementOf(open, "checkup", options.checkout);
            const launch = harnessLaunch({
              // The backlog holds private data, so the agent is Claude.
              kind: "claude",
              model: undefined,
              prompt: options.instructions,
              directory: options.checkout,
              repository: options.checkout,
            });
            const started = yield* call(Started, "checkup", "terminal.run", {
              argv: launch.argv,
              // The agent stands in the operator's checkout, so its rules apply.
              env: { ...launch.env, [CHECKOUT_ENV]: options.checkout },
              cwd: options.checkout,
              name: `checkup-${options.day}`,
              no_parent: true,
              labels: {
                [FLEET]: "foreman",
                [CHECKUP_LABEL]: options.day,
                "herdr.space": place.space,
                "herdr.tab": place.tab,
              },
            });
            return { address: started.address, started: true };
          }),

        focus: (worker: Worker) =>
          Effect.gen(function* () {
            // Showing a pane changes nothing, so a hand-started agent's terminal
            // is shown too: the operator may need to look at it.
            const all = [...(yield* terminals), ...(yield* handTerminals)].filter(
              (terminal) => terminal.labels[TASK] === worker.task,
            );
            const shown = all.find((terminal) => terminal.state === "live") ?? all[0];
            if (!shown) {
              return yield* new FleetError({
                operation: "focus",
                detail: `${worker.task} has no terminal to show`,
              });
            }
            const shownBy = yield* exec("focus", "herdr-app", [
              "do",
              "agent.focus",
              JSON.stringify({ terminal: shown.address }),
            ]);
            if (shownBy.exitCode !== 0) {
              return yield* new FleetError({
                operation: "focus",
                detail: shownBy.stderr.trim() || shownBy.stdout.trim() || "herdr-app is not open",
              });
            }
          }),

        close: (options: CloseOptions) =>
          Effect.gen(function* () {
            const all = yield* ofTask(options.task);
            yield* Effect.forEach(all, (terminal) => end("close", terminal), { discard: true });
            // A coordinator's hand-started agent is working in this workspace:
            // removing its worktree or checking the branch out from under it
            // would end that work, so the workspace is left as it is.
            if ((yield* handTerminals).some((other) => other.labels[TASK] === options.task)) return;
            // Its agents have ended, so nothing writes to the task's temp folder now.
            yield* fs.remove(scratchFor(options.task), { recursive: true, force: true });
            const worker = workersOf(all)[0];
            const home = worker?.repository ?? options.repository;
            if (home === undefined) return;
            // A branch-mode task's workspace is the checkout with its branch
            // out, so ending it checks the operator's branch out again; the
            // branch keeps the commits. A dirty tree stays put, and the busy
            // hold names the branch the operator has to clear.
            yield* repository.leaveBranch(home, labelFor(options.task));
            // A worker over the operator's own checkout has no worktree, and
            // that directory is never foreman's to delete.
            if (worker !== undefined && worker.worktree === undefined) return;
            // The checkout itself is listed for the branch in branch mode, and
            // it is the operator's, so it is never the worktree removed.
            const worktree = worktreeFor(yield* repository.worktrees(home), labelFor(options.task));
            if (worktree && worktree.path !== home) {
              yield* repository.removeWorktree(home, worktree.path);
            }
          }).pipe(Effect.ignore),

        /**
         * hc has no notification of its own and the window takes none from
         * outside, so a notice is a log line.
         */
        notify: (title: string, body: string) => Effect.logInfo(`notice: ${title}: ${body}`),

        /**
         * hc names the terminal a process runs in with `HC_TERMINAL_ID`, and
         * `spawn` labels every agent terminal with the fleet label, so the
         * caller's terminal is asked for its labels. No `HC_TERMINAL_ID` means
         * the process is not in an hc terminal.
         */
        terminals: call(TerminalList, "terminals", "terminal.list", { all: false }).pipe(
          Effect.map((list) =>
            list.terminals
              // A remote machine's address is `<machine>/<id>`; its pids are not in this /proc.
              .filter((terminal) => terminal.state === "live" && !terminal.address.includes("/"))
              .map((terminal): LiveTerminal => ({
                address: terminal.address,
                cwd: terminal.cwd,
                task: terminal.labels[TASK],
                repository: terminal.labels[REPOSITORY],
                roots: [terminal.pid, terminal.foreground?.pid].filter(
                  (pid): pid is number => typeof pid === "number",
                ),
              })),
          ),
        ),

        callerRole: Effect.gen(function* () {
          const address = yield* Config.option(Config.String("HC_TERMINAL_ID")).pipe(
            Effect.mapError(
              (cause) => new FleetError({ operation: "caller", detail: String(cause) }),
            ),
          );
          // A worker's helper (`hc run` from inside it) carries no labels of
          // its own, so the terminals that started the caller are asked too.
          // The walk stops at a terminal hc reports no parent for, and at one
          // already asked, so a cycle hc might report cannot loop it.
          // The walk reads the whole chain. Labels are free to set, so the
          // checkup is recognised only by its own shape: a fleet terminal with
          // the checkup label and no task or role label. Any other fleet
          // terminal on the chain, a task's terminal included, is a worker, and
          // a worker anywhere on the chain wins.
          const asked = new Set<string>();
          let checkup = false;
          for (let next = Option.getOrNull(address); next !== null && !asked.has(next);) {
            asked.add(next);
            const terminal = yield* call(Terminal, "caller", "terminal.get", { terminal: next });
            if (terminal.labels[FLEET] !== undefined) {
              const isCheckup =
                terminal.labels[CHECKUP_LABEL] !== undefined &&
                terminal.labels[TASK] === undefined &&
                terminal.labels[ROLE] === undefined;
              if (!isCheckup) return "worker" as const;
              checkup = true;
            }
            next = terminal.parent ?? null;
          }
          return checkup ? ("checkup" as const) : ("operator" as const);
        }),
      };
    }),
  );
}

/** Labels foreman writes on a worker's terminal. */
const FLEET = "fm.fleet";
const TASK = "fm.task";
const ROLE = "fm.role";
/**
 * The store id of the run a worker's terminal was launched for, the same id
 * as the agent's `FOREMAN_RUN`. Foreman writes it and reads it nowhere yet:
 * the agent's writes are fenced by `FOREMAN_RUN` (`run-fence.ts`), and the
 * label waits for a reader that stops the terminals of taken runs.
 */
const RUN = "fm.run";
const REPOSITORY = "fm.repo";
const PID = "fm.pid";
/** The task a preview terminal serves the worktree of. */
const PREVIEW = "fm.preview";

/**
 * The tab a task's agents share. herdr-app makes a tab or space for an id it
 * has not seen, so the id is derived from the task and nothing is created up
 * front.
 */
const tabFor = (task: string): string => `fm-${task}`;

/**
 * Where a task's terminal goes, read off the terminals already open: the
 * space of one whose folder is the task's checkout or inside it.
 */
export const placementOf = (
  open: ReadonlyArray<{ readonly cwd: string; readonly labels: Readonly<Record<string, string>> }>,
  task: string,
  checkout: string,
): { readonly space: string; readonly tab: string } => {
  const project = open.find(
    (terminal) =>
      terminal.labels["herdr.space"] !== undefined &&
      terminal.labels[TASK] === undefined &&
      (terminal.cwd === checkout || terminal.cwd.startsWith(`${checkout}/`)),
  );
  return { space: project?.labels["herdr.space"] ?? tabFor(task), tab: tabFor(task) };
};

/** The label that marks a project's intake agent. */
export const INTAKE = "fm.intake";

/**
 * What an intake call does, read off the terminals already open: send the
 * words into the project's live intake agent, or start one in its place.
 *
 * A new agent's labels name the project's intake and where herdr-app shows it
 * (the project's space), and never the fleet or a task: the fleet label makes
 * a terminal foreman's and the task label makes it a worker's, and an intake
 * agent is the operator's conversation, which foreman reads and acts on nowhere.
 */
export const intakePlan = (
  open: ReadonlyArray<{
    readonly address: string;
    readonly cwd: string;
    readonly state: string;
    readonly labels: Readonly<Record<string, string>>;
  }>,
  project: string,
  checkout: string,
):
  | { readonly _tag: "send"; readonly address: string }
  | { readonly _tag: "start"; readonly labels: Readonly<Record<string, string>> } => {
  const live = open.find(
    (terminal) => terminal.state === "live" && terminal.labels[INTAKE] === project,
  );
  if (live !== undefined) return { _tag: "send", address: live.address };
  const place = placementOf(open, `intake-${project}`, checkout);
  return {
    _tag: "start",
    labels: { [INTAKE]: project, "herdr.space": place.space, "herdr.tab": place.tab },
  };
};

/**
 * The program that starts an intake agent on `seat`, in `checkout`. The seat's
 * harness decides the program, so an intake seat is any registry seat.
 */
export const intakeLaunch = (seat: Seat, checkout: string, prompt: string): Launch =>
  harnessLaunch({
    kind: seat.harness,
    model: seat.model,
    thinking: seat.thinking,
    account: spendsName(seat.spends),
    prompt,
    directory: checkout,
    repository: checkout,
  });

/** The first message of a new intake agent: its instructions, then what the operator said. */
export const intakePrompt = (instructions: string, words: string): string =>
  words.trim() === "" ? instructions : `${instructions}\n\nThe operator says:\n\n${words.trim()}`;

/** A worker with nothing running in it yet. */
const idle = (task: string, directory: string, repository: string): Worker => ({
  task,
  directory,
  worktree: directory === repository ? undefined : directory,
  repository,
  state: "gone",
  since: undefined,
  roles: new Map(),
  owner: "foreman",
});

/**
 * Where a task with nothing running finds its worktree: the one git has out
 * for its branch, else a detached one at a path foreman made for it (its new
 * path or its `earlier` one), which only needs putting back on the branch,
 * else a new one. A path another branch holds is `occupied`: the shared
 * worktrees folder also holds other tools' worktrees, and putting one of them
 * on this task's branch would switch someone else's checkout. A path git has
 * no worktree registered at is a create; anything else collides with
 * `git worktree add` on every attempt.
 *
 * A directory that is the repository itself (branch mode) is a `switch`: the
 * operator's checkout is put on the branch rather than a worktree being made.
 * Once it has the branch out, git lists the checkout for it like any worktree,
 * so a later open adopts it.
 */
export const resolveOpen = (
  worktrees: ReadonlyArray<Worktree>,
  options: {
    readonly branch: string;
    readonly directory: string;
    readonly repository: string;
    readonly earlier?: string | undefined;
  },
): {
  readonly kind: "adopt" | "restore" | "create" | "switch" | "occupied";
  readonly path: string;
} => {
  const onBranch = worktreeFor(worktrees, options.branch);
  if (onBranch) return { kind: "adopt", path: onBranch.path };
  if (options.directory === options.repository) return { kind: "switch", path: options.directory };
  const at = (path: string | undefined) =>
    worktrees.find((worktree) => worktree.path === path && !worktree.prunable);
  const detached = [options.directory, options.earlier]
    .map(at)
    .find((worktree) => worktree?.branch === undefined && worktree !== undefined);
  if (detached) return { kind: "restore", path: detached.path };
  return at(options.directory)
    ? { kind: "occupied", path: options.directory }
    : { kind: "create", path: options.directory };
};

/** The worktree git has out for a branch, if one is still on disk. */
const worktreeFor = (worktrees: ReadonlyArray<Worktree>, branch: string): Worktree | undefined =>
  worktrees.find((worktree) => worktree.branch === branch && !worktree.prunable);

/**
 * The workers a set of terminals describes, one per task.
 *
 * A task's worker is foreman's, unless no live foreman terminal carries the
 * task and a live hand-started terminal does: then the hand terminal is the
 * worker, owned by hand. A coordinator that started it by hand is still
 * working the task, so the task reads as claimed. Hand terminals carry no
 * fleet label, so `Fleet` never acts on them.
 *
 * A hand terminal stands in only for the role it holds. A role it does not
 * hold keeps its foreman terminal, so a finished foreman review is still the
 * task's review beside a hand author. A terminal carrying only `fm.task` is
 * never taken for a dispatched one: that needs `fm.fleet`.
 *
 * A role's state is its newest terminal's: `spawn` ends the spent ones after
 * the replacement starts, so for a moment both exist.
 */
export const workersOf = (all: ReadonlyArray<Terminal>): ReadonlyArray<Worker> => {
  const foreman = byTask(all.filter((terminal) => terminal.labels[FLEET] === "foreman"));
  const hand = byTask(
    all.filter((terminal) => terminal.labels[FLEET] === undefined && terminal.state === "live"),
  );
  // A task foreman ran and then a coordinator took over by hand keeps its
  // finished foreman terminals, so only a live foreman terminal outranks a
  // live hand one.
  const handWorks = (task: string, mine: ReadonlyArray<Terminal>) =>
    !mine.some((terminal) => terminal.state === "live") && hand.has(task);
  // The roles a hand terminal holds: its role label, or author when it has none.
  const heldByHand = (terminals: ReadonlyArray<Terminal>) =>
    new Set(terminals.map((terminal) => terminal.labels[ROLE] ?? "author"));
  return [
    ...[...foreman].map(([task, mine]) => {
      if (!handWorks(task, mine)) return workerOf(task, mine, "foreman");
      const held = heldByHand(hand.get(task)!);
      const kept = mine.filter((terminal) => !held.has(terminal.labels[ROLE] ?? ""));
      return workerOf(task, [...hand.get(task)!, ...kept], "hand");
    }),
    ...[...hand]
      .filter(([task]) => !foreman.has(task))
      .map(([task, mine]) => workerOf(task, mine, "hand")),
  ];
};

const byTask = (terminals: ReadonlyArray<Terminal>): Map<string, Array<Terminal>> => {
  const grouped = new Map<string, Array<Terminal>>();
  for (const terminal of terminals) {
    const task = terminal.labels[TASK];
    if (task === undefined) continue;
    grouped.set(task, [...(grouped.get(task) ?? []), terminal]);
  }
  return grouped;
};

/**
 * One task's worker from its terminals. A hand terminal with no role label is
 * the author: that is the only role a coordinator starts by hand without
 * naming one.
 */
const workerOf = (task: string, mine: ReadonlyArray<Terminal>, owner: WorkerOwner): Worker => {
  const newest = [...mine].sort((a, b) => b.created_ms - a.created_ms);
  const roles = new Map<AgentRole, Pane>();
  for (const terminal of newest) {
    const role = terminal.labels[ROLE] ?? (owner === "hand" ? "author" : undefined);
    if (S.is(AgentRoleSchema)(role) && !roles.has(role)) {
      roles.set(role, {
        address: terminal.address,
        state: stateOf(terminal),
        since: terminal.status_ms ?? undefined,
        report: reportOf(terminal.status),
      });
    }
  }
  const pane = aggregate([...roles.values()]);
  const first = newest[0]!;
  const repository = first.labels[REPOSITORY];
  return {
    task,
    directory: first.cwd,
    worktree: repository === undefined || first.cwd === repository ? undefined : first.cwd,
    repository,
    state: pane?.state ?? "gone",
    since: pane?.since,
    roles,
    owner,
  } satisfies Worker;
};

/**
 * What one terminal's agent is doing.
 *
 * The status is the agent's own report. A live terminal that has not reported
 * yet is starting up, which is work in progress: reading it as settled would
 * let a second agent into the same worktree before the first has begun. An
 * exited program is `gone`, because a crash and a person closing it to take
 * over look the same from here. So is a live terminal whose program is not
 * the one foreman started: that is the shell `keep` put in place of an agent
 * killed by a signal.
 */
export const stateOf = (terminal: Terminal): WorkerState => {
  if (terminal.state !== "live") return "gone";
  const started = terminal.labels[PID];
  if (started !== undefined && String(terminal.pid) !== started) return "gone";
  switch (terminal.status?.state) {
    case undefined:
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    default:
      return "settled";
  }
};

/** The status's words as a pane carries them; hc leaves out a field the harness left empty. */
const reportOf = (status: AgentStatus | null | undefined): AgentReport | undefined =>
  status == null
    ? undefined
    : {
        app: status.app ?? undefined,
        kind: status.kind ?? undefined,
        title: status.title ?? undefined,
        message: status.msg ?? undefined,
        progress: status.progress ?? undefined,
      };

/**
 * Whether an agent in this state must finish before its role is dispatched
 * again. Only work in progress can collide; a settled agent is editing nothing.
 */
export const stillRunning = (state: WorkerState): boolean =>
  state === "working" || state === "blocked";

/** A worker's pane across its roles: the most demanding state wins. */
export const aggregate = (panes: ReadonlyArray<Pane>): Pane | undefined =>
  (["blocked", "working", "settled"] as const)
    .map((state) => panes.find((pane) => pane.state === state))
    .find((pane) => pane !== undefined);

/**
 * The agent's report of itself: one OSC 7501 record as hc keeps it, in the
 * program's own words. `state` is idle, working, done, blocked or error;
 * `kind` (permission, question or auth) says what a blocked agent waits for,
 * and `msg` says it in a line. Every field but `state` is the harness's
 * choice to fill (docs/design/harness-integrations.md).
 */
export const AgentStatus = S.Struct({
  state: S.String,
  app: S.optional(S.NullOr(S.String)),
  kind: S.optional(S.NullOr(S.String)),
  title: S.optional(S.NullOr(S.String)),
  msg: S.optional(S.NullOr(S.String)),
  progress: S.optional(S.NullOr(S.Finite)),
});
export type AgentStatus = typeof AgentStatus.Type;

export const Terminal = S.Struct({
  address: S.String,
  cwd: S.String,
  state: S.String,
  created_ms: S.Finite,
  pid: S.optional(S.NullOr(S.Finite)),
  foreground: S.optional(
    S.NullOr(
      S.Struct({
        pid: S.optional(S.NullOr(S.Finite)),
        argv: S.optional(S.NullOr(S.Array(S.String))),
        cwd: S.optional(S.NullOr(S.String)),
      }),
    ),
  ),
  labels: S.Record(S.String, S.String),
  /** The terminal it was started from, when it was started inside one. */
  parent: S.optional(S.NullOr(S.String)),
  status: S.optional(S.NullOr(AgentStatus)),
  /** When the status last changed, in epoch milliseconds. */
  status_ms: S.optional(S.NullOr(S.Finite)),
});
export type Terminal = S.Schema.Type<typeof Terminal>;

const TerminalList = S.Struct({ terminals: S.Array(Terminal) });

const Started = S.Struct({ address: S.String, pid: S.Finite });

/**
 * What `hc wait <terminal> --json` prints when it ends. `reason` says why:
 * the turn ended (`status`), the program exited (`exit`), or the wait checked
 * in (`timeout`). Foreman reads none of its fields: the reply is decoded so the
 * shape is checked against hc's real output, and the exit code decides.
 */
export const TurnWait = S.Struct({
  terminal: S.String,
  ended: S.Boolean,
  reason: S.String,
  status: S.NullOr(S.String),
  turn: S.Finite,
  exit_code: S.NullOr(S.Finite),
});
export type TurnWait = S.Schema.Type<typeof TurnWait>;

/** hc's answer to a wait it could not make: a missing terminal, say. */
const WaitError = S.Struct({
  error: S.Struct({ kind: S.String, message: S.String }),
});

export const WaitReply = S.Union([TurnWait, WaitError]);
export type WaitReply = S.Schema.Type<typeof WaitReply>;

/** What `terminal.read` returns: the screen and history above it, as one text. */
const ScreenText = S.Struct({ text: S.String });

const Reply = S.Struct({
  result: S.optional(S.Unknown),
  error: S.optional(
    S.Struct({
      message: S.String,
      data: S.optional(S.Struct({ kind: S.optional(S.String) })),
    }),
  ),
});
