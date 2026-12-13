/**
 * The rules foreman holds every agent to, as one pure judgement of a shell
 * command. A harness adapter calls `judge` before the command runs and acts
 * on the verdict: run it, run the rewritten command instead, or refuse it and
 * show the agent the reason. opencode's plugin (`packages/opencode`) is one
 * adapter; a Claude Code or Codex PreToolUse hook can be another.
 *
 * A rule with one right answer belongs here, not in prompt prose a cheap
 * model can skip. The parse is a shell's word and operator split, not a full
 * shell: a rule it cannot see (a command built at run time, say) is the
 * prompts' to state.
 */
import { posix } from "node:path";
import { denialOf, pipeDenial, PACKAGE_MANAGERS } from "./rules.ts";
import { pipelinesOf, quoted, withoutAssignments, ASSIGNMENT, type Words } from "./shell.ts";

export { bunProject } from "./project.ts";

/** Where a command runs, and what the launch told the agent about its task. */
export interface Where {
  /** The directory the command starts in. */
  readonly directory: string;
  /**
   * The task a foreman worker works on; undefined in a session the operator
   * started, which gets the rules that hold for every agent and no worker's.
   */
  readonly task: string | undefined;
  /** The operator's checkout of the task's project, when the launch named it. */
  readonly checkout: string | undefined;
  /** Whether the project is a bun project (`bunProject`). */
  readonly bun: boolean;
}

export type Verdict =
  | { readonly _tag: "Run" }
  | { readonly _tag: "Rewrite"; readonly command: string }
  | { readonly _tag: "Deny"; readonly reason: string };

/**
 * What to do with `command`. A denial wins over everything; otherwise a
 * command with a heavy run in it is queued whole through `foreman heavy`,
 * unless the agent already queues part of it there: a queue inside the
 * queue would wait for the slot its own outer run holds.
 */
export const judge = (command: string, where: Where): Verdict => {
  let directory = where.directory;
  let heavy: string | undefined;
  let queued = false;
  let count = 0;
  let assigned = false;
  for (const pipeline of pipelinesOf(command)) {
    const commands: Array<Words> = [];
    for (const stage of pipeline) {
      count++;
      assigned ||= ASSIGNMENT.test(stage[0] ?? "");
      let words = withoutAssignments(stage);
      if (words[0] === "cd") {
        if (words[1] !== undefined) directory = posix.resolve(directory, words[1]);
        continue;
      }
      if (words[0] === "foreman" && words[1] === "heavy") {
        // The command after `--` is what runs, and the rules judge it.
        queued = true;
        const end = words.indexOf("--");
        words = end === -1 ? [] : words.slice(end + 1);
      }
      const reason = denialOf(words, {
        directory,
        worker: where.task !== undefined,
        checkout: where.checkout,
        bun: where.bun,
      });
      if (reason !== undefined) return { _tag: "Deny", reason };
      heavy ??= heavyKind(words);
      commands.push(words);
    }
    const piped = pipeDenial(commands);
    if (piped !== undefined) return { _tag: "Deny", reason: piped };
  }
  if (heavy === undefined || queued) return { _tag: "Run" };
  const label = `--label ${where.task ?? posix.basename(where.directory)}-${heavy}`;
  // One simple command takes `foreman heavy` in front of its own words; an
  // assignment in front, or several commands, need a shell of their own.
  const simple = count === 1 && !assigned;
  return {
    _tag: "Rewrite",
    command: simple
      ? `foreman heavy ${label} -- ${command.trim()}`
      : `foreman heavy ${label} -- sh -c ${quoted(command.trim())}`,
  };
};

/**
 * The kind of heavy run these words start, which names it in the queue, or
 * undefined for a targeted or light command. A run named with a file or a
 * filter is targeted, so any positional argument past the script's own name
 * leaves it alone.
 */
const heavyKind = (words: ReadonlyArray<string>): string | undefined => {
  const [program, first, second] = words;
  if (program === undefined) return undefined;
  if (/(^|\/)scripts\/verify$/.test(program)) return "verify";
  if (/(^|\/)test-changed\.sh$/.test(program)) return "test";
  if (PACKAGE_MANAGERS.has(program)) {
    if (first === "test" && bare(words.slice(2))) return "test";
    if (first === "run" && second !== undefined && SCRIPTS.has(second) && bare(words.slice(3)))
      return second;
  }
  if ((program === "bunx" || program === "npx") && first === "tsc" && bare(words.slice(2)))
    return "typecheck";
  if (program === "tsc" && bare(words.slice(1))) return "typecheck";
  if (program === "cargo" && first !== undefined && CARGO.has(first) && bare(words.slice(2)))
    return first;
  return undefined;
};

const SCRIPTS: ReadonlySet<string> = new Set(["test", "verify", "build", "typecheck", "check"]);
const CARGO: ReadonlySet<string> = new Set(["test", "build", "check", "clippy"]);

/** Whether these arguments are flags only. */
const bare = (args: ReadonlyArray<string>): boolean => args.every((arg) => arg.startsWith("-"));
