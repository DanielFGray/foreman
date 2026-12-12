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

/** Where a command runs, and what the launch told the agent about its task. */
export interface Where {
  /** The directory the command starts in. */
  readonly directory: string;
  /** The operator's checkout of the task's project, when the launch named it. */
  readonly checkout: string | undefined;
  readonly task: string;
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
  const segments = segmentsOf(command);
  let directory = where.directory;
  let heavy: string | undefined;
  let queued = false;
  for (const segment of segments) {
    let words = withoutAssignments(segment);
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
    const denial = gitDenial(words, directory, where.checkout);
    if (denial !== undefined) return { _tag: "Deny", reason: denial };
    heavy ??= heavyKind(words);
  }
  if (heavy === undefined || queued) return { _tag: "Run" };
  const label = `--label ${where.task}-${heavy}`;
  // One simple command takes `foreman heavy` in front of its own words; an
  // assignment in front, or several commands, need a shell of their own.
  const simple = segments.length === 1 && !ASSIGNMENT.test(segments[0]?.[0] ?? "");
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

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"]);
const SCRIPTS: ReadonlySet<string> = new Set(["test", "verify", "build", "typecheck", "check"]);
const CARGO: ReadonlySet<string> = new Set(["test", "build", "check", "clippy"]);

/** Whether these arguments are flags only. */
const bare = (args: ReadonlyArray<string>): boolean => args.every((arg) => arg.startsWith("-"));

/**
 * Why git may not run these words here, or undefined. Pushing is refused
 * everywhere; the verbs that revert or hide uncommitted work are refused in
 * the operator's checkout, where that work may be the operator's.
 */
const gitDenial = (
  words: ReadonlyArray<string>,
  start: string,
  checkout: string | undefined,
): string | undefined => {
  if (words[0] !== "git") return undefined;
  let directory = start;
  let at = 1;
  while (words[at]?.startsWith("-")) {
    const option = words[at];
    if (option === "-C" && words[at + 1] !== undefined)
      directory = posix.resolve(directory, words[at + 1]!);
    at += option === "-C" || option === "-c" ? 2 : 1;
  }
  const verb = words[at];
  if (verb === "push") return PUSH;
  if (checkout === undefined || !within(directory, checkout)) return undefined;
  const reverts =
    verb === "stash" ||
    verb === "reset" ||
    verb === "clean" ||
    (verb === "checkout" && words.slice(at + 1).includes("--"));
  return reverts
    ? `foreman: git ${verb} in the operator's checkout (${checkout}) can revert or hide work that is not yours. Leave its files as they are: commit what is yours, and log what blocks you with foreman log.`
    : undefined;
};

const PUSH =
  "foreman: an agent never pushes. Foreman lands an approved branch itself and the operator publishes. Commit your work and name your exit with foreman exit.";

const within = (directory: string, root: string): boolean =>
  directory === root || directory.startsWith(`${root}/`);

/**
 * The words of a simple command past any leading `NAME=value` assignments,
 * with its redirections (`> log`, `2>&1`) left out: they name no argument.
 */
const withoutAssignments = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const start = words.findIndex((word) => !ASSIGNMENT.test(word));
  const command = start <= 0 ? words : words.slice(start);
  const kept: Array<string> = [];
  for (let at = 0; at < command.length; at++) {
    const word = command[at]!;
    const redirect = /^\d*(>>?|<)(&?.*)$/.exec(word);
    if (redirect === null) kept.push(word);
    // A bare operator takes the next word as its target.
    else if (redirect[2] === "") at++;
  }
  return kept.length === command.length ? command : kept;
};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `text` as one single-quoted shell word. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The simple commands of a shell line, each as its words with quotes
 * removed, split at the operators `&&`, `||`, `;`, `|`, `&` and newlines
 * that stand outside quotes.
 */
const segmentsOf = (line: string): ReadonlyArray<ReadonlyArray<string>> => {
  const segments: Array<Array<string>> = [];
  let words: Array<string> = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && at + 1 < line.length)
        word = (word ?? "") + line[++at];
      else word = (word ?? "") + char;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\" && at + 1 < line.length) {
      word = (word ?? "") + line[++at];
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === "&" && (line[at - 1] === ">" || line[at - 1] === "<")) {
      // `2>&1` and `<&3` duplicate a descriptor; the `&` ends nothing.
      word = (word ?? "") + char;
    } else if (char === ";" || char === "\n" || char === "&" || char === "|") {
      endSegment();
      if ((char === "&" || char === "|") && line[at + 1] === char) at++;
    } else {
      word = (word ?? "") + char;
    }
  }
  endSegment();
  return segments;
};
