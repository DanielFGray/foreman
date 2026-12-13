/**
 * The rules foreman holds every agent to, as one pure judgement of a shell
 * command. A harness adapter calls `judge` before the command runs and acts
 * on the verdict: run it, run the rewritten command instead, refuse it and
 * show the agent the reason, or ask the operator to approve it first. opencode's plugin (`packages/opencode`) is one
 * adapter; a Claude Code or Codex PreToolUse hook can be another.
 *
 * A rule with one right answer belongs here, not in prompt prose a cheap
 * model can skip. The parse is a shell's word and operator split, not a full
 * shell: a rule it cannot see (a command built at run time, say) is the
 * prompts' to state.
 */
import { posix } from "node:path";
import { releaseOf, type RepoOf } from "./release.ts";
import { denialOf, pipeDenial } from "./rules.ts";
import { pipelinesOf, quoted, withoutAssignments, ASSIGNMENT, type Words } from "./shell.ts";

export { bunProject } from "./project.ts";
export { repoOf } from "./repo.ts";
export type { Repo, RepoOf } from "./release.ts";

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
  /**
   * The git repository that holds a directory (`repoOf` reads it). A command
   * can `cd` or `git -C` elsewhere, so the judge asks per directory.
   */
  readonly git: RepoOf;
}

export type Verdict =
  | { readonly _tag: "Run" }
  | { readonly _tag: "Rewrite"; readonly command: string }
  /** The operator approves the command, with this reason in front of them, or it does not run. */
  | { readonly _tag: "Ask"; readonly reason: string }
  | { readonly _tag: "Deny"; readonly reason: string };

/**
 * What to do with `command`. A denial wins over everything; a release (an
 * action the operator approves, `releaseOf`) wins over a rewrite; otherwise a
 * command with a heavy run in it is queued whole through `foreman heavy`,
 * unless the agent already queues part of it there: a queue inside the
 * queue would wait for the slot its own outer run holds.
 */
export const judge = (command: string, where: Where): Verdict => {
  let directory = where.directory;
  let heavy: string | undefined;
  let queued = false;
  let release: string | undefined;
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
      release ??= releaseOf(words, directory, where.git);
      heavy ??= heavyKind(words);
      commands.push(words);
    }
    const piped = pipeDenial(commands);
    if (piped !== undefined) return { _tag: "Deny", reason: piped };
  }
  if (release !== undefined) return { _tag: "Ask", reason: release };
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
 * undefined for any other command. A project's heavy run is its own
 * `scripts/verify`: foreman knows nothing of a project's test tools, so no
 * test runner, compiler or package-manager script counts as heavy here.
 */
const heavyKind = (words: ReadonlyArray<string>): string | undefined =>
  /(^|\/)scripts\/verify$/.test(words[0] ?? "") ? "verify" : undefined;
