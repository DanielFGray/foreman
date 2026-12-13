/**
 * Claude Code's PreToolUse hook for the Bash tool: judges each shell command
 * with `judge` and answers in the hook protocol. Register it in a Claude
 * settings file as `bun <this file>` under `hooks.PreToolUse` with the matcher
 * `Bash`.
 *
 * Run: no output, so Claude's own permission rules decide. Rewrite: the
 * command to run instead, with no decision, so those rules still decide.
 * Deny and Ask carry their reason; Ask shows the operator a prompt.
 */
import { bunProject, judge, repoOf, type Verdict, type Where } from "./index.ts";

/** The part of the hook's input this adapter reads. */
export interface HookInput {
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
  readonly cwd?: unknown;
}

/** The hook's JSON answer, or undefined when the command runs as it is. */
export const hookAnswer = (
  input: HookInput,
  env: Readonly<Record<string, string | undefined>>,
): object | undefined => {
  if (input.tool_name !== "Bash" || typeof input.cwd !== "string") return undefined;
  const { command } = (input.tool_input ?? {}) as { command?: unknown };
  if (typeof command !== "string") return undefined;
  const where: Where = {
    directory: input.cwd,
    task: env["FOREMAN_TASK"] || undefined,
    checkout: env["FOREMAN_CHECKOUT"] || undefined,
    bun: bunProject(input.cwd),
    git: repoOf,
  };
  return answerOf(judge(command, where), input.tool_input as object);
};

const answerOf = (verdict: Verdict, toolInput: object): object | undefined => {
  switch (verdict._tag) {
    case "Run":
      return undefined;
    case "Rewrite":
      return output({ updatedInput: { ...toolInput, command: verdict.command } });
    case "Deny":
      return output({ permissionDecision: "deny", permissionDecisionReason: verdict.reason });
    case "Ask":
      return output({ permissionDecision: "ask", permissionDecisionReason: verdict.reason });
  }
};

const output = (fields: object): object => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", ...fields },
});

if (import.meta.main) {
  const answer = hookAnswer((await Bun.stdin.json()) as HookInput, process.env);
  if (answer !== undefined) console.log(JSON.stringify(answer));
}
