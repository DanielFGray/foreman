import { Context, Effect, Option, Schema } from "effect";
import { FleetError } from "./errors.ts";
import type { Seat } from "./ladder.ts";
import { RUN_ENV } from "./run-fence.ts";

/**
 * The multiplexer, as foreman needs it.
 *
 * A task's workspace is its git worktree plus the agents running in it. The
 * worktree is the durable thing; agents come and go inside it, each one
 * labelled with its task and role. Those labels are how foreman knows what it
 * is doing: the roster is read back from the multiplexer every tick rather
 * than remembered, so foreman holds no state that a restart could lose.
 *
 * Schemas and pure rules live here. Worktree and verify paths are in
 * `paths.ts`, so a browser bundle of the pipeline modules does not pull Bun's
 * file system.
 */
export class Fleet extends Context.Service<
  Fleet,
  {
    /**
     * Opens the workspace for a task, resolving in order: a worker already
     * running for it, else a worktree git still has registered for this
     * task's branch, else a new worktree with the branch cut from HEAD. A
     * `directory` that is the repository itself puts the operator's checkout
     * on the branch instead of making a worktree (branch mode).
     *
     * The worktree is the durable identity, and the agents in it come and go.
     * Without the second step, a task whose agents all ended fell through to
     * creating a worktree on a directory that already exists — and retried
     * that same collision forever instead of re-adopting the work.
     */
    readonly open: (options: OpenOptions) => Effect.Effect<Worker, FleetError>;

    /**
     * Opens a workspace on a repository checkout that already exists, rather
     * than on a worktree of it.
     *
     * Onboarding needs this: uncommitted work lives in the operator's checkout
     * and nowhere else, so an agent sent to salvage it has to stand in that
     * directory. Everything downstream is unchanged — the workspace carries a
     * task label, the roster reads it back, and the agent settles like any
     * other. Only teardown differs, because the checkout is not foreman's to
     * delete.
     */
    readonly attach: (options: AttachOptions) => Effect.Effect<Worker, FleetError>;

    /** Starts an agent for one role, beside any other role's agent on the task. */
    readonly spawn: (
      worker: Worker,
      options: SpawnOptions,
    ) => Effect.Effect<AgentIdentity, FleetError>;

    /**
     * Every task with agents, whatever dispatcher started them.
     *
     * A label records no ownership, and two dispatchers against different configs
     * are not competing for the same slots — so the adapter reports everything
     * and the dispatcher scopes it to the config's project set, which is the
     * only ownership the world records.
     */
    readonly roster: Effect.Effect<ReadonlyArray<Worker>, FleetError>;

    /**
     * Blocks until one of a task's working agents for the role (every role when
     * undefined) ends its turn, or a check-in passes, or its terminal goes away.
     * Returns at once when none is working.
     *
     * The caller reads the roster again after each return, and calls this again
     * while any agent still works. A blocked agent is not working, so this does
     * not wait on it.
     */
    readonly awaitTurn: (
      task: string,
      role: AgentRole | undefined,
    ) => Effect.Effect<void, FleetError>;

    /**
     * Sends a message to one live role's agent, returning once it is working
     * on it. How an agent is steered or sent a correction without anyone
     * looking its pane up by hand.
     */
    readonly say: (
      worker: Worker,
      role: AgentRole,
      text: string,
    ) => Effect.Effect<void, FleetError>;

    /**
     * The harness session id of a role's live agent, read from its terminal and
     * the harness's own session store; none when the terminal runs no known
     * harness or its session cannot be told from the others in that folder.
     *
     * What a correction round resumes: the author's terminal ends at its
     * handoff, so the id is read before it does.
     */
    readonly sessionOf: (
      worker: Worker,
      role: AgentRole,
    ) => Effect.Effect<Option.Option<string>, FleetError>;

    /**
     * The last `lines` of history above a role's screen, as text, or none when
     * the role has no terminal to read.
     *
     * How a stopped agent is read for the message its harness printed on the
     * way out, since a harness that runs out of allowance exits with no error the
     * multiplexer can see.
     */
    readonly screen: (
      worker: Worker,
      role: AgentRole,
      lines: number,
    ) => Effect.Effect<Option.Option<string>, FleetError>;

    /**
     * Runs `command` in the task's worktree, in a terminal named
     * `preview-<task>`, and returns that terminal's address. A preview
     * terminal that is still live is returned as it is, so one task never
     * runs two dev servers.
     *
     * The terminal carries no fleet label, so the roster never reads it as an
     * agent of the task.
     */
    readonly preview: (worker: Worker, command: string) => Effect.Effect<string, FleetError>;

    /**
     * Puts the operator's words in front of the project's intake agent and
     * returns its terminal: sent into the live one when the project has one,
     * else a new Claude Code agent started in the checkout with the
     * instructions and the words as its first message.
     *
     * The terminal carries an intake label and neither the fleet nor the task
     * label, so the roster never reads it as a worker.
     */
    readonly intake: (options: IntakeOptions) => Effect.Effect<IntakeResult, FleetError>;

    /**
     * Starts the day's checkup: a Claude agent in the checkout, unless a
     * terminal of that day's checkup is on record.
     *
     * The terminal carries the fleet label and the checkup label and no task or
     * role label, so its `callerRole` is `checkup`. Having no task label, it is
     * nobody's worker and holds no slot. It has no task label, so it is nobody's worker
     * and holds no slot.
     */
    readonly checkup: (options: CheckupOptions) => Effect.Effect<IntakeResult, FleetError>;

    /** Brings a task's workspace to the front so a human can take over. */
    readonly focus: (worker: Worker) => Effect.Effect<void, FleetError>;

    /** Stops one live role while leaving its workspace and worktree available. */
    readonly stop: (worker: Worker, role: AgentRole) => Effect.Effect<void, FleetError>;

    /**
     * Ends a task's agents and removes the worktree when foreman made one.
     * The branch survives either way.
     *
     * The worktree is found from git's record of the task's branch, not from
     * the agents, so a worktree whose agents already ended is removed rather
     * than orphaned. A worker over the operator's own checkout has no
     * worktree, and that directory is never removed.
     */
    readonly close: (options: CloseOptions) => Effect.Effect<void, FleetError>;

    /**
     * Notifies the operator.
     *
     * Two rules decide what may come through here. Without them, the fleet
     * dings on every poll.
     *
     * **Only what foreman itself did.** An agent that blocked, stopped or
     * handed off is the multiplexer's event: it sees it first and already alerts.
     * Foreman announces what the multiplexer cannot know — a branch that landed, a task
     * that climbed onto the operator, an undone merge.
     *
     * **Only on a transition, never on a condition.** A tick reads the whole
     * world back, so a notification on a path that writes nothing fires again
     * on the next tick, and every tick after. If the code reaching this call
     * has not written to the task store or the checkout, it must not call it.
     */
    readonly notify: (title: string, body: string) => Effect.Effect<void, FleetError>;

    /**
     * Which party this process acts for. Each write names the roles it admits;
     * the table is `docs/design/policy-scopes.md`, "Writes".
     *
     * A worker may file tasks but never start an agent. A process outside the
     * multiplexer is the operator's. A terminal the multiplexer cannot describe
     * is an error, never the operator, so a caller is not let through by a
     * question nobody answered. A terminal that also carries a task or role
     * label is a worker whatever else it is labelled, so a worker cannot claim
     * the checkup's grant by adding the checkup label to its own terminal or to
     * a helper it starts.
     */
    readonly callerRole: Effect.Effect<CallerRole, FleetError>;

    /**
     * Every live terminal on this machine, foreman's and the operator's own,
     * with the processes it started. For measuring what each one holds of
     * the machine's memory; foreman acts on none of them through this.
     */
    readonly terminals: Effect.Effect<ReadonlyArray<LiveTerminal>, FleetError>;
  }
>()("Fleet") {}

/** A live terminal of this machine, as the memory reading needs it. */
export interface LiveTerminal {
  readonly address: string;
  /** The terminal's folder. */
  readonly cwd: string;
  /** The task whose agent it is (`fm.task`), or undefined for a hand terminal. */
  readonly task: string | undefined;
  /** The checkout the task's workspace belongs to (`fm.repo`). */
  readonly repository: string | undefined;
  /** The pids the tree is walked from: the terminal's program, and the one in its foreground. */
  readonly roots: ReadonlyArray<number>;
}

export interface IntakeOptions {
  readonly project: string;
  /** The project's checkout, where a new agent starts. */
  readonly checkout: string;
  /**
   * The registry seat a new agent runs on. Read only when a new agent starts:
   * words sent to a live agent do not need one, so a seat that cannot be
   * resolved or is held never refuses them.
   */
  readonly seat: Effect.Effect<Seat, FleetError>;
  /** What a new agent is told first: the rendered instructions. */
  readonly instructions: string;
  /** What the operator said; may be empty. */
  readonly words: string;
}

export interface CheckupOptions {
  /** Foreman's own checkout, where the agent starts. */
  readonly checkout: string;
  /** The local day the checkup belongs to, as `YYYY-MM-DD`. */
  readonly day: string;
  /** The rendered checkup prompt. */
  readonly instructions: string;
}

/** The hc label that marks a checkup terminal; its value is the day. */
export const CHECKUP_LABEL = "fm.checkup";

/**
 * The party a process acts for. `checkup` is the morning checkup's agent, which
 * holds only the grants `docs/design/policy-scopes.md` names; `worker` is a
 * task's agent or any helper it started.
 */
export type CallerRole = "operator" | "checkup" | "worker";

export interface IntakeResult {
  readonly address: string;
  /** False when the agent was already there: intake words went into it, or the day had its checkup. */
  readonly started: boolean;
}

export interface OpenOptions {
  readonly task: string;
  readonly repository: string;
  readonly branch: string;
  readonly directory: string;

  /**
   * Where an earlier foreman put this task's worktree, which stays there; a
   * detached worktree at either path is the task's, to put back on its branch.
   */
  readonly earlier?: string | undefined;

  /**
   * The branch the task's route lands on, which a new branch is cut from and
   * records as its upstream; absent when it lands on the branch the checkout has
   * out, which the new branch then records.
   */
  readonly onto: string | undefined;
}

export interface CloseOptions {
  readonly task: string;

  /**
   * The project's main checkout, needed only when the workspace is gone and
   * the worktree must be adopted to be removed.
   */
  readonly repository: string | undefined;
}

export interface AttachOptions {
  readonly task: string;
  readonly repository: string;
}

export interface SpawnOptions {
  readonly kind: string;

  /**
   * Which model the harness must run, or undefined to let it choose.
   *
   * The ladder is meaningless without this. Two rungs can share a harness and
   * differ only here, and a dispatch that passes no model runs whatever the
   * program defaults to — so every rung would be the same rung.
   */
  readonly model: string | undefined;

  /** The rung's thinking level; the adapter maps it to the harness's flag. */
  readonly thinking?: string | undefined;
  readonly prompt: string;
  readonly role: AgentRole;
  /**
   * The store id of the run this agent is launched for, which its own writes
   * name. Absent for an agent no run was recorded for (a diagnostic intervention).
   */
  readonly run?: number | undefined;
  /** A harness session to resume: `prompt` is its next message. Absent for a fresh start. */
  readonly resume?: string | undefined;
  /** The session id foreman chose for a fresh start, for a harness that takes one. */
  readonly session?: string | undefined;
  /** The seat's usage account, for a launch-time quota status line. */
  readonly account?: string | undefined;
}

/** The agent identity available after it accepts its task. */
export interface AgentIdentity {
  readonly kind: string;
  readonly model: string | undefined;
}

/**
 * What an agent is in a workspace for. One live agent per role, so a role is
 * also the name of the pane its agent runs in.
 *
 * The two are `author` and `review`; a review is a second role rather than the
 * author again because the reviewer reads what the author produced, and calling
 * it an author would have it refuse the pane the author is still sitting in.
 */
export const AgentRole = Schema.Literals(["author", "review"]);
export type AgentRole = Schema.Schema.Type<typeof AgentRole>;

/**
 * The environment variable that names an agent's role to the commands it runs.
 * Both of a task's agents can be live at once (a reviewer reads while the
 * author's correction round runs), and each has an open run of
 * its own, so a command that acts on "the task's open run" needs the
 * caller's role to tell whether that run is the caller's own.
 */
export const ROLE_ENV = "FOREMAN_ROLE";

/**
 * The environment variable that names an agent's task to the programs its
 * harness runs, such as a harness plugin that reports on the task's run. A
 * process without it is no foreman agent.
 */
export const TASK_ENV = "FOREMAN_TASK";

/**
 * The environment every agent is launched with, on top of its harness's own.
 * opencode, Claude Code and Codex pass their environment on to the shells
 * they run (Codex's `shell_environment_policy` inherits everything by
 * default), so this reaches every command the agent runs. `GIT_OPTIONAL_LOCKS=0` keeps the agent's
 * read-only git (`status`, `diff`) from refreshing an index and taking
 * `index.lock`, which collides with a landing in the operator's checkout.
 * `FOREMAN_CHECKOUT` tells a harness adapter's agent rules where that
 * checkout is. `TMPDIR` is the task's temp folder (`scratchIn`), deleted with
 * the task's workspace.
 */
export const agentEnv = (
  task: string,
  role: AgentRole,
  run: number | undefined,
  checkout: string | undefined,
  scratch: string,
): Readonly<Record<string, string>> => ({
  [ROLE_ENV]: role,
  [TASK_ENV]: task,
  GIT_OPTIONAL_LOCKS: "0",
  TMPDIR: scratch,
  // The agent rules refuse the verbs that revert work in this checkout.
  ...(checkout === undefined ? {} : { [CHECKOUT_ENV]: checkout }),
  ...(run === undefined ? {} : { [RUN_ENV]: String(run) }),
});

/** The environment variable that names the operator's checkout of the task's project. */
export const CHECKOUT_ENV = "FOREMAN_CHECKOUT";

/**
 * A task's workspace, as the multiplexer currently sees it.
 *
 * Carries no role. The task store records author and active-reviewer labels;
 * storing the same fact here would let the two disagree after a restart.
 */
export interface Worker {
  readonly task: string;
  readonly directory: string;

  /**
   * Who started the agents in this workspace. `foreman` terminals carry the
   * fleet label and are foreman's to settle, stop and reclaim. `hand` terminals
   * carry only the task label: a coordinator started them by hand. Foreman reads
   * them so the task shows as in progress, and never acts on them.
   */
  readonly owner: WorkerOwner;

  /**
   * Set when the multiplexer made a worktree for this workspace, absent when
   * the workspace is attached to a checkout that was already there.
   *
   * Read back from the multiplexer every tick rather than remembered, because
   * it decides whether teardown may delete the directory, and a value from
   * foreman's own memory can name a directory that holds a person's work.
   */
  readonly worktree: string | undefined;

  /**
   * The checkout this workspace's worktree belongs to — the main repository,
   * not the linked directory — and absent when the workspace has no worktree
   * at all.
   *
   * This is the only ownership the world records that survives the task being
   * deleted. Scoping by the task's project instead means asking the store
   * about every workspace on the machine before knowing whether any of them is
   * this dispatcher's, and leaves a workspace whose task is gone unclassifiable.
   */
  readonly repository: string | undefined;
  readonly state: WorkerState;

  /**
   * When `state` began, in epoch milliseconds, as the agent's harness reported
   * it: for a settled agent, when its last turn ended. Absent when the harness
   * reports no time or nothing runs.
   */
  readonly since: number | undefined;

  /**
   * What the multiplexer sees in the pane each role runs in, for the roles
   * that have one.
   *
   * A worker carries every role at once so a task reads as its author while it
   * is written and as its reviewer once it is handed off; the caller picks the
   * one it is asking about — `workerFor` takes what the task store says is
   * active. No pane address is kept here: a
   * dispatch is refused from the pane list itself, and dismissing the author
   * means closing the workspace, which needs only the workspace id.
   */
  readonly roles: ReadonlyMap<AgentRole, Pane>;
}

/**
 * The hc terminal a client shows for a worker: the pane of `role` when it has
 * one, else the author's, else any role's.
 */
export const terminalOf = (worker: Worker | undefined, role?: AgentRole): string | undefined =>
  (role === undefined ? undefined : worker?.roles.get(role)?.address) ??
  worker?.roles.get("author")?.address ??
  [...(worker?.roles.values() ?? [])].find((pane) => pane.address !== undefined)?.address;

/** Who started a worker's agents; see `Worker.owner`. */
export type WorkerOwner = "foreman" | "hand";

/** One role's pane: what its agent is doing, and since when (see `Worker.since`). */
export interface Pane {
  /** The hc terminal address, used by clients to attach to the live pane. */
  readonly address?: string;
  readonly state: WorkerState;
  readonly since: number | undefined;
  /** What the agent last said about itself, when its harness reports a status. */
  readonly report?: AgentReport;
}

/**
 * An agent's report of itself, in its harness's words. Which harness fills
 * which field is in docs/design/harness-integrations.md.
 */
export interface AgentReport {
  /** The program that reported: `opencode`, `codex`, `claude-code`. */
  readonly app: string | undefined;
  /** What a blocked agent waits for: `permission`, `question` or `auth`. */
  readonly kind: string | undefined;
  /** The session's title. */
  readonly title: string | undefined;
  /** One line on what it is doing or asking. */
  readonly message: string | undefined;
  /** 0 to 100, when the harness counts its progress. */
  readonly progress: number | undefined;
}

/**
 * What a blocked worker waits for, in one line: the ask's kind, then its
 * message. Undefined while no role of the worker is blocked.
 */
export const askOf = (worker: Worker | undefined): string | undefined => {
  const blocked = [...(worker?.roles.values() ?? [])].find((pane) => pane.state === "blocked");
  if (blocked === undefined) return undefined;
  const words = [blocked.report?.kind, blocked.report?.message].filter(
    (part) => part !== undefined && part !== "",
  );
  return words.length === 0 ? "waiting for input" : words.join(": ");
};

/**
 * `settled` covers both success and failure: an agent that stopped tells you
 * only that it stopped, and what actually happened is written in the task
 * store. `gone` means the workspace is empty — the pane was closed, by a crash
 * or by a human deciding to intervene, which are indistinguishable from here.
 */
export type WorkerState = "working" | "settled" | "blocked" | "gone";

/** Namespaced so foreman's workspaces and branches are obvious at a glance. */
export const labelFor = (task: string): string => `foreman/${task}`;

/** The task a workspace belongs to, or undefined if it is not foreman's. */
export const taskOf = (label: string): string | undefined =>
  label.startsWith("foreman/") ? label.slice("foreman/".length) : undefined;

/** Keep folder names compatible with herdr-app's worktree mod. */
export const branchSlug = (branch: string): string =>
  branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

const SLUG_PREFIX = `${branchSlug(labelFor(""))}-`;

/**
 * The task ids that could own a worktree folder name, best guess last; none
 * when the name is not foreman's (herdr-app's own worktrees share the folder).
 * The slug cannot be undone: an issue id `<project>#<n>` slugs to
 * `foreman-<project>-<n>`, so a name starting with the project's name offers
 * that issue id after the plain one.
 */
export const worktreeTaskIds = (name: string, project: string): ReadonlyArray<string> => {
  if (!name.startsWith(SLUG_PREFIX) || name.length === SLUG_PREFIX.length) return [];
  const plain = name.slice(SLUG_PREFIX.length);
  return plain.startsWith(`${project}-`)
    ? [plain, `${project}#${plain.slice(project.length + 1)}`]
    : [plain];
};

/** What a wait on a task's agents does next: wait on a turn, wait for the store, or return. */
export type WaitStep = "turn" | "idle" | "done";

/**
 * Reads `step` and runs what it names until it reads `done`. The reading is
 * taken after every return, not trusted from the wait: a check-in or a
 * terminal that went away both return a turn's wait early, and only the
 * reading says the work is done.
 */
export const untilDone = <E>(
  step: Effect.Effect<WaitStep, E>,
  awaitTurn: Effect.Effect<void, E>,
  awaitIdle: Effect.Effect<void, E>,
): Effect.Effect<void, E> =>
  Effect.gen(function* () {
    for (let next = yield* step; next !== "done"; next = yield* step) {
      yield* next === "turn" ? awaitTurn : awaitIdle;
    }
  });
