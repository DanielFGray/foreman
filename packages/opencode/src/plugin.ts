/**
 * Foreman's opencode plugin: the harness side of the channel in
 * `packages/foreman/docs/design/harness-integrations.md`.
 *
 * opencode loads it in the sessions foreman launches (the `plugin` list in
 * `OPENCODE_CONFIG_CONTENT`) and in any session whose own config names it. The
 * shell rules apply in every session that loads it. The reports of facts to
 * foreman (usage, wall) are made only when the launch named a task in
 * `FOREMAN_TASK`, by running `foreman` commands in the worker, as the agent
 * does to name its exit.
 */
import { resolve } from "node:path";
import { bunProject, judge, repoOf } from "agent-rules";
import { sessionUsageOf, totalOf, usageArgs, type Usage } from "./usage.ts";
import { wallOf } from "./wall.ts";

/** A tool call opencode is about to run; a hook may replace its input. */
export interface ToolCall {
  readonly tool: string;
  readonly sessionID: string;
  input: unknown;
}

/** The part of opencode's V2 plugin context this plugin reads. */
export interface Context {
  /** The session a tool call belongs to; its `location.directory` is where the call runs. */
  readonly session: {
    readonly get: (input: {
      readonly sessionID: string;
    }) => Promise<{ readonly location: { readonly directory: string } }>;
  };
  /** opencode's permission service: a request is put to the operator unless a rule answers it. */
  readonly permission: {
    readonly assert: (request: {
      readonly sessionID: string;
      readonly action: string;
      readonly resources: ReadonlyArray<string>;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }) => Promise<void>;
  };
  readonly tool: {
    readonly hook: (
      name: "execute.before",
      run: (call: ToolCall) => Promise<void>,
    ) => Promise<unknown> | unknown;
  };
  readonly event: {
    readonly subscribe: (options: {
      readonly types: ReadonlyArray<string>;
      readonly signal?: AbortSignal;
    }) => AsyncIterable<{ readonly type: string; readonly data?: unknown }>;
  };
}

/** Runs one `foreman` command with these arguments, and answers how it went. */
export type Foreman = (args: ReadonlyArray<string>) => Promise<Answer>;
export type Answer = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export interface Plugin {
  readonly id: string;
  readonly setup: (context: Context) => Promise<(() => void) | undefined>;
}

/**
 * The plugin for a process with this environment.
 *
 * One opencode server serves sessions in many directories, so a call is
 * judged against its own session's directory, never the server's cwd. A
 * session whose directory cannot be read fails the call: the rules need it.
 *
 * Each shell command is judged by foreman's agent rules (`agent-rules`)
 * before it runs: a heavy run is queued through `foreman heavy`, and a
 * forbidden one fails with the rule's reason, which the agent reads as the
 * tool's error. A session with no `FOREMAN_TASK` is the operator's own: it
 * gets the rules that hold for every agent, and no worker's. Each failed
 * execution of a session that ends on a usage limit is reported with
 * `foreman wall`. After each execution ends, the
 * process's tokens and cost so far are reported with `foreman usage`, which
 * replaces the run's last report. A report foreman refuses is passed to
 * `complain`, because nothing else would show it.
 */
export const foremanPlugin = (
  env: Readonly<Record<string, string | undefined>>,
  foreman: Foreman,
  complain: (line: string) => void,
): Plugin => ({
  id: "foreman",
  setup: async (context) => {
    const task = env["FOREMAN_TASK"] || undefined;
    await context.tool.hook("execute.before", async (call) => {
      const input = shellInput(call);
      if (input === undefined) return;
      const session = await context.session.get({ sessionID: call.sessionID });
      const where = resolve(session.location.directory, input.workdir ?? ".");
      const verdict = judge(input.command, {
        directory: where,
        checkout: env["FOREMAN_CHECKOUT"] || undefined,
        task,
        bun: bunProject(where),
        git: repoOf,
      });
      if (verdict._tag === "Deny") throw new Error(verdict.reason);
      // `assert` puts the request to the operator and throws when they decline.
      if (verdict._tag === "Ask")
        await context.permission.assert({
          sessionID: call.sessionID,
          action: "release",
          resources: [input.command],
          metadata: { reason: verdict.reason },
        });
      if (verdict._tag === "Rewrite") call.input = { ...input, command: verdict.command };
    });
    if (task === undefined) return undefined;
    const stop = new AbortController();
    const events = context.event.subscribe({
      types: ["session.usage.updated", ...EXECUTION_ENDS],
      signal: stop.signal,
    });
    const report = async (args: ReadonlyArray<string>) => {
      const answer = await foreman(args);
      if (!answer.ok) complain(`foreman ${args[0]} ${task} failed: ${answer.detail}`);
    };
    const sessions = new Map<string, Usage>();
    // One loop reads every event and awaits each report, so reports reach
    // foreman in order and an older total never replaces a newer one.
    void (async () => {
      for await (const event of events) {
        if (event.type === "session.usage.updated") {
          const read = sessionUsageOf(event.data);
          if (read !== undefined) sessions.set(read.session, read.usage);
          continue;
        }
        if (!EXECUTION_ENDS.includes(event.type)) continue;
        const reason = event.type === "session.execution.failed" ? wallOf(event.data) : undefined;
        if (reason !== undefined) await report(["wall", task, reason]);
        if (sessions.size > 0) await report(usageArgs(task, totalOf(sessions.values())));
      }
    })().catch((error: unknown) =>
      complain(`foreman plugin stopped reading events: ${String(error)}`),
    );
    return () => stop.abort();
  },
});

const EXECUTION_ENDS: ReadonlyArray<string> = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];

/** The input of a call to opencode's shell tool, or undefined for any other call. */
const shellInput = (
  call: ToolCall,
): { readonly command: string; readonly workdir?: string } | undefined => {
  if (call.tool !== "shell" || typeof call.input !== "object" || call.input === null)
    return undefined;
  const { command, workdir } = call.input as { command?: unknown; workdir?: unknown };
  if (typeof command !== "string") return undefined;
  return typeof workdir === "string"
    ? { ...call.input, command, workdir }
    : { ...call.input, command };
};
