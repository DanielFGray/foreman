/**
 * Foreman's opencode plugin: the harness side of the channel in
 * `packages/foreman/docs/design/harness-integrations.md`.
 *
 * opencode loads it only in the sessions foreman launches (the `plugin` list in
 * `OPENCODE_CONFIG_CONTENT`), and it registers nothing unless the launch named
 * a task in `FOREMAN_TASK`. It reports facts by running `foreman` commands in
 * the worker, as the agent does to name its exit.
 */
import { wallOf } from "./wall.ts";

/** The part of opencode's V2 plugin context this plugin reads. */
export interface Context {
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
 * The plugin for a process with this environment. Each failed execution of a
 * session that ends on a usage limit is reported with `foreman wall`; a report
 * foreman refuses is passed to `complain`, because nothing else would show it.
 */
export const foremanPlugin = (
  env: Readonly<Record<string, string | undefined>>,
  foreman: Foreman,
  complain: (line: string) => void,
): Plugin => ({
  id: "foreman",
  setup: async (context) => {
    const task = env["FOREMAN_TASK"];
    if (task === undefined || task === "") return undefined;
    const stop = new AbortController();
    const failures = context.event.subscribe({
      types: ["session.execution.failed"],
      signal: stop.signal,
    });
    void (async () => {
      for await (const event of failures) {
        if (event.type !== "session.execution.failed") continue;
        const reason = wallOf(event.data);
        if (reason === undefined) continue;
        const answer = await foreman(["wall", task, reason]);
        if (!answer.ok) complain(`foreman wall ${task} failed: ${answer.detail}`);
      }
    })().catch((error: unknown) =>
      complain(`foreman plugin stopped reading events: ${String(error)}`),
    );
    return () => stop.abort();
  },
});
