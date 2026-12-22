/**
 * Antigravity CLI (`agy`) lifecycle hook for `PreToolUse` (matcher `run_command`)
 * and `Stop`. Register it in `~/.gemini/config/hooks.json` or `.agents/hooks.json`
 * as `bun /absolute/path/to/packages/agent-rules/src/agy-hook.ts`.
 *
 * PreToolUse: judges `toolCall.args.CommandLine` with `judge` and answers in
 * Antigravity's strict camelCase protojson contract (`decision`, `reason`,
 * `overwrite`). Run emits `{}` so agy's own permissions decide; Ask emits
 * `force_ask` so a release cannot slip past a cached Always Allow.
 *
 * Stop: when `FOREMAN_TASK` is set and the stop carries a quota or token-budget
 * wall, reports it with `foreman wall <task> <reason>` and emits `{}` so the
 * agent stops cleanly.
 */
import { existsSync, readFileSync } from "node:fs";
import { bunProject, judge, repoOf, type Verdict, type Where } from "./index.ts";

/** The part of Antigravity's camelCase hook payload this adapter reads. */
export interface AgyHookInput {
  readonly hookEventName?: unknown;
  readonly cwd?: unknown;
  readonly transcriptPath?: unknown;
  readonly toolCall?: {
    readonly name?: unknown;
    readonly args?: {
      readonly CommandLine?: unknown;
    };
  };
  readonly terminationReason?: unknown;
  readonly error?: unknown;
}

export interface AgyPreToolAnswer {
  readonly decision?: "allow" | "deny" | "ask" | "force_ask";
  readonly reason?: string;
  readonly overwrite?: {
    readonly CommandLine: string;
  };
}

/** The PreToolUse JSON answer for `agy`. `{}` lets agy's own rules decide. */
export const agyPreToolAnswer = (
  input: AgyHookInput,
  env: Readonly<Record<string, string | undefined>>,
): AgyPreToolAnswer => {
  if (input.toolCall?.name !== "run_command" || typeof input.cwd !== "string") return {};
  const command = input.toolCall.args?.CommandLine;
  if (typeof command !== "string") return {};
  const where: Where = {
    directory: input.cwd,
    task: env["FOREMAN_TASK"] || undefined,
    checkout: env["FOREMAN_CHECKOUT"] || undefined,
    bun: bunProject(input.cwd),
    git: repoOf,
  };
  return answerOf(judge(command, where));
};

const answerOf = (verdict: Verdict): AgyPreToolAnswer => {
  switch (verdict._tag) {
    case "Run":
      return {};
    case "Rewrite":
      return { decision: "allow", overwrite: { CommandLine: verdict.command } };
    case "Deny":
      return { decision: "deny", reason: verdict.reason };
    case "Ask":
      return { decision: "force_ask", reason: verdict.reason };
  }
};

const QUOTA_ERROR = /exhausted your quota|quota exceeded|usage limit|token budget/i;

/**
 * The usage-wall reason carried by an Antigravity `Stop` payload, or undefined
 * when the turn ended normally or for a non-quota error.
 */
export const agyStopWallReason = (input: AgyHookInput): string | undefined => {
  const reason = typeof input.terminationReason === "string" ? input.terminationReason : "";
  const error = typeof input.error === "string" ? input.error.trim() : "";
  if (reason === "MAX_TOKEN_BUDGET_EXCEEDED") {
    return error === "" ? reason : `${reason}: ${error}`;
  }
  if (reason === "ERROR" && error !== "" && QUOTA_ERROR.test(error)) {
    return error;
  }
  return undefined;
};

export interface AgyTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
}

/**
 * Sums token counts across every `PLANNER_RESPONSE` record in an Antigravity
 * transcript JSONL file, or returns undefined when none are recorded.
 */
export const agyTranscriptTokens = (path: string): AgyTokenTotals | undefined => {
  if (!existsSync(path)) return undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let seen = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (record.type !== "PLANNER_RESPONSE") continue;
    if (typeof record.input_tokens === "number") {
      input += record.input_tokens;
      seen = true;
    }
    if (typeof record.output_tokens === "number") {
      output += record.output_tokens;
      seen = true;
    }
    if (typeof record.cache_read_tokens === "number") {
      cacheRead += record.cache_read_tokens;
      seen = true;
    }
  }
  return seen ? { input, output, cacheRead } : undefined;
};

if (import.meta.main) {
  const input = (await Bun.stdin.json()) as AgyHookInput;
  if (input.hookEventName === "Stop") {
    const task = process.env["FOREMAN_TASK"];
    if (task !== undefined && task !== "") {
      if (typeof input.transcriptPath === "string" && input.transcriptPath !== "") {
        const totals = agyTranscriptTokens(input.transcriptPath);
        if (totals !== undefined) {
          const usage = Bun.spawn(
            [
              "foreman",
              "usage",
              task,
              "--input",
              String(totals.input),
              "--output",
              String(totals.output),
              "--cache-read",
              String(totals.cacheRead),
              "--cost",
              "0",
            ],
            { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
          );
          await usage.exited;
        }
      }
      const wall = agyStopWallReason(input);
      if (wall !== undefined) {
        const proc = Bun.spawn(["foreman", "wall", task, wall], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        await proc.exited;
      }
    }
    console.log("{}");
  } else {
    console.log(JSON.stringify(agyPreToolAnswer(input, process.env)));
  }
}
