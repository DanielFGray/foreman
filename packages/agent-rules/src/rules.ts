/**
 * The refusals of `judge`: each answers the reason a command may not run, or
 * undefined. Every reason tells the agent what to do instead, because the
 * agent reads it as the tool's error.
 */
import { firstPositional, gitCall, type Words } from "./shell.ts";

/** What a refusal may depend on besides the command's own words. */
export interface Context {
  /** The directory the command runs in, after any `cd` before it. */
  readonly directory: string;
  /** A foreman worker holds rules a session the operator started does not. */
  readonly worker: boolean;
  readonly checkout: string | undefined;
  readonly bun: boolean;
}

export const denialOf = (words: Words, context: Context): string | undefined =>
  gitDenial(words, context) ?? bunDenial(words, context.bun) ?? headlessDenial(words);

/**
 * A pipeline that filters a test run's output before anything keeps it: the
 * run's cost is spent and only the filtered lines survive, so the next
 * question about the run costs another run. `commands` are the pipeline's
 * simple commands in order. A `tee` between the run and the filter keeps the
 * output; a filter on any other output (`tail -f app.log`) is no test's.
 */
export const pipeDenial = (commands: ReadonlyArray<Words>): string | undefined => {
  const test = commands.findIndex(isTestRun);
  if (test === -1) return undefined;
  for (const command of commands.slice(test + 1)) {
    if (command[0] === "tee") return undefined;
    if (command[0] !== undefined && FILTERS.has(command[0])) return TEE;
  }
  return undefined;
};

/** Whether these words run a project's tests or its verify gate, whole or targeted. */
const isTestRun = (words: Words): boolean => {
  const [program, first, second] = words;
  if (program === undefined) return false;
  if (/(^|\/)(scripts\/verify|test-changed\.sh)$/.test(program)) return true;
  if (PACKAGE_MANAGERS.has(program))
    return (
      first === "test" || (first === "run" && second !== undefined && TEST_SCRIPT.test(second))
    );
  if (program === "bunx" || program === "npx")
    return first !== undefined && TEST_BINARIES.has(first);
  if (program === "cargo" || program === "go") return first === "test";
  return TEST_BINARIES.has(program);
};

export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"]);
const TEST_SCRIPT = /^(test|verify)(:|$)/;
const TEST_BINARIES: ReadonlySet<string> = new Set(["vitest", "jest", "pytest"]);
const FILTERS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "rg", "tail", "head"]);

const TEE =
  "foreman: this pipes a test run into a filter that throws the rest of its output away. Keep the run first: `<test command> 2>&1 | tee ./test-result.log | tail -6`, then grep the log. A second run costs as much as the first.";

/**
 * Pushing is refused for a foreman worker anywhere; the verbs that revert or
 * hide uncommitted work are refused in the operator's checkout, where that
 * work may be the operator's.
 */
const gitDenial = (words: Words, context: Context): string | undefined => {
  const git = gitCall(words, context.directory);
  if (git === undefined || !context.worker) return undefined;
  const { verb, directory } = git;
  if (verb === "push") return PUSH;
  const { checkout } = context;
  if (checkout === undefined || !within(directory, checkout)) return undefined;
  const reverts =
    verb === "stash" ||
    verb === "reset" ||
    verb === "clean" ||
    (verb === "checkout" && git.args.includes("--"));
  return reverts
    ? `foreman: git ${verb} in the operator's checkout (${checkout}) can revert or hide work that is not yours. Leave its files as they are: commit what is yours, and log what blocks you with foreman log.`
    : undefined;
};

const PUSH =
  "foreman: an agent never pushes. Foreman lands an approved branch itself and the operator publishes. Commit your work and name your exit with foreman exit.";

const within = (directory: string, root: string): boolean =>
  directory === root || directory.startsWith(`${root}/`);

/**
 * In a bun project, packages and scripts run through bun. npm, pnpm and yarn
 * are refused for what bun does too (install, run, exec); their registry
 * commands (`npm publish`, `npm view`) have no bun twin and run. `node` is
 * refused when it runs a script or an expression, and runs for `node --version`
 * and the like.
 */
const bunDenial = (words: Words, bun: boolean): string | undefined => {
  if (!bun) return undefined;
  const [program] = words;
  const args = words.slice(1);
  const verb = firstPositional(args);
  if (program === "npx" || program === "pnpx") return verb === undefined ? undefined : BUN;
  if (program === "npm" || program === "pnpm" || program === "yarn")
    return verb === undefined || REGISTRY_VERBS.has(verb) ? undefined : BUN;
  if (program === "node")
    return verb !== undefined || args.some((arg) => INLINE_NODE.has(arg)) ? BUN : undefined;
  return undefined;
};

const REGISTRY_VERBS: ReadonlySet<string> = new Set([
  "publish",
  "view",
  "info",
  "search",
  "login",
  "logout",
  "adduser",
  "whoami",
  "owner",
  "dist-tag",
  "deprecate",
  "unpublish",
  "token",
  "access",
  "ping",
  "pack",
  "config",
  "audit",
  "version",
  "help",
  "team",
  "org",
  "profile",
]);
const INLINE_NODE: ReadonlySet<string> = new Set(["-e", "--eval", "-p", "--print"]);

const BUN =
  "foreman: this is a bun project. Run packages and scripts with bun and bunx (`bun install`, `bun add <package>`, `bun run <script>`, `bunx <package>`, `bun <file>`), not npm, pnpm, yarn, npx or node.";

/**
 * An agent started in a mode that has no terminal for the operator to watch:
 * `claude -p`, `pi -p`, `agy -p`, `codex exec`, `opencode run`. Each of those
 * has a flag-free twin that does not run headless, so no other use of the
 * program is refused.
 */
const headlessDenial = (words: Words): string | undefined => {
  const [program] = words;
  const args = words.slice(1);
  const headless =
    program === "claude" || program === "pi"
      ? args.includes("-p") || args.includes("--print")
      : program === "agy"
        ? args.some(isAgyPrintFlag)
        : program === "codex"
          ? firstPositional(args) === "exec"
          : program === "opencode"
            ? firstPositional(args) === "run"
            : false;
  return headless ? HEADLESS : undefined;
};

const isAgyPrintFlag = (arg: string): boolean =>
  arg === "-p" ||
  arg.startsWith("-p=") ||
  arg === "--print" ||
  arg.startsWith("--print=") ||
  arg === "--prompt" ||
  arg.startsWith("--prompt=");

const HEADLESS =
  'foreman: never run an agent headless. Start it interactive in an hc terminal, where the operator can watch it: `hc run --bg --name <name> --cwd <dir> <agent> "<task>"`.';
