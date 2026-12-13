/**
 * A shell's word and operator split, not a full shell: enough to see which
 * simple commands a line runs and which of them feed each other.
 */
import { posix } from "node:path";

/** The words of one simple command, quotes removed. */
export type Words = ReadonlyArray<string>;

/**
 * The pipelines of a shell line. A pipeline is the simple commands joined by
 * `|` or `|&`, in order; `&&`, `||`, `;`, `&` and newlines that stand outside
 * quotes end one pipeline and start the next.
 */
export const pipelinesOf = (line: string): ReadonlyArray<ReadonlyArray<Words>> => {
  const pipelines: Array<Array<Words>> = [];
  let pipeline: Array<Words> = [];
  let words: Array<string> = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (piped: boolean) => {
    endWord();
    if (words.length > 0) pipeline.push(words);
    words = [];
    if (piped) return;
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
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
    } else if (char === "|" && line[at + 1] !== "|") {
      endCommand(true);
      // `|&` pipes both streams; its `&` is no background operator.
      if (line[at + 1] === "&") at++;
    } else if (char === ";" || char === "\n" || char === "&" || char === "|") {
      endCommand(false);
      if ((char === "&" || char === "|") && line[at + 1] === char) at++;
    } else {
      word = (word ?? "") + char;
    }
  }
  endCommand(false);
  return pipelines;
};

/**
 * The words of a simple command past any leading `NAME=value` assignments,
 * with its redirections (`> log`, `2>&1`) left out: they name no argument.
 */
export const withoutAssignments = (words: Words): Words => {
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

export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `text` as one single-quoted shell word. */
export const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The first word that is no flag, or undefined. */
export const firstPositional = (words: Words): string | undefined =>
  words.find((word) => !word.startsWith("-"));

/** A `git` command split into its verb and the words after it. */
export interface GitCall {
  /** The directory the command runs in: the start, moved by any `-C <dir>`. */
  readonly directory: string;
  readonly verb: string | undefined;
  readonly args: Words;
}

/** The parts of a `git` command, or undefined when `words` run another program. */
export const gitCall = (words: Words, directory: string): GitCall | undefined => {
  if (words[0] !== "git") return undefined;
  let where = directory;
  let at = 1;
  while (words[at]?.startsWith("-")) {
    const option = words[at];
    if (option === "-C" && words[at + 1] !== undefined)
      where = posix.resolve(where, words[at + 1]!);
    at += option === "-C" || option === "-c" ? 2 : 1;
  }
  return { directory: where, verb: words[at], args: words.slice(at + 1) };
};
