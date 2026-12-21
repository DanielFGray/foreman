/**
 * How each coding-agent harness is started on a rung's model, thinking level
 * and first prompt. Pure: the fleet adapter runs what this returns.
 */

import type { TurnState } from "./claude-turn-hook.ts";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Option } from "effect";
import { usageWallScopeOf, type Seat, type UsageWallScope } from "./ladder.ts";

/** A program to start: its argv and the environment it needs on top. */
export interface Launch {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The command that starts a harness working on `prompt` in `directory`.
 *
 * The prompt is the harness's own first argument rather than text typed into
 * its input box afterwards: typed input races the harness's start-up, and a
 * prompt sent before the input box exists is lost whole.
 */
export const harnessLaunch = (options: {
  readonly kind: string;
  readonly model: string | undefined;
  readonly thinking?: string | undefined;
  readonly prompt: string;
  readonly directory: string;
  /** The project's main checkout; opencode may not edit siblings under its parent. */
  readonly repository?: string | undefined;
  /** A session to continue: the harness resumes it, and `prompt` is its next message. */
  readonly resume?: string | undefined;
  /** A session id foreman chose for a fresh start, for a harness that takes one. */
  readonly session?: string | undefined;
  /** The quota account to attach to this launch's status line. */
  readonly account?: string | undefined;
}): Launch => {
  const { kind, prompt, resume, session } = options;
  switch (kind) {
    case "antigravity":
      return {
        argv: [
          harnessProgram(kind),
          // Every role runs in auto mode, which runs the commands agy judges
          // safe without asking. Plan mode asks before each command, so a
          // reviewer in it waits on the operator at every step. agy runs hooks
          // only with `--sandbox`, and the agent rules are a hook.
          "--mode",
          "auto",
          "--sandbox",
          "--settings",
          JSON.stringify(antigravitySettings(options.directory)),
          ...launchArguments(options),
          ...(resume === undefined ? [] : ["--resume", resume]),
          "-i",
          prompt,
        ],
        env: {},
      };
    case "opencode":
      return {
        argv: [
          "opencode",
          "--standalone",
          "--auto",
          ...(resume === undefined ? [] : ["--session", resume]),
          "--prompt",
          prompt,
        ],
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(
            opencodeConfig({
              model: options.model,
              workspace: options.directory,
              checkouts: checkoutRoot(options.repository ?? options.directory),
            }),
          ),
        },
      };
    case "codex":
      // The shared daemon runs whichever model it last loaded, so a rung's
      // model only holds in a process of its own.
      return {
        argv:
          resume === undefined
            ? [
                "codex",
                "--no-daemon",
                ...codexGitRoots(options),
                ...launchArguments(options),
                prompt,
              ]
            : [
                "codex",
                "resume",
                "--no-daemon",
                ...codexGitRoots(options),
                ...launchArguments(options),
                resume,
                prompt,
              ],
        env: {},
      };
    case "cursor":
      // A task worktree is a folder cursor has never seen, and it asks before
      // working in one; foreman made this one, so the answer is known.
      return {
        argv: [
          harnessProgram(kind),
          "--trust",
          ...launchArguments(options),
          ...(resume === undefined ? [] : ["--resume", resume]),
          prompt,
        ],
        env: {},
      };
    case "claude":
      return {
        argv: [
          kind,
          ...launchArguments(options),
          // Claude takes a session id at launch, so foreman knows it without reading it back.
          ...(resume !== undefined
            ? ["--resume", resume]
            : session !== undefined
              ? ["--session-id", session]
              : []),
          "--settings",
          JSON.stringify({
            statusLine: {
              type: "command",
              command: `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL("./claude-statusline.ts", import.meta.url)))} ${shellQuote(options.account ?? "claude")}`,
            },
            hooks: {
              Stop: [{ hooks: [{ type: "command", command: claudeTurnHookCommand("ended") }] }],
              // A turn that ends on an API error fires StopFailure, not Stop.
              StopFailure: [
                { hooks: [{ type: "command", command: claudeTurnHookCommand("failed") }] },
              ],
              UserPromptSubmit: [
                { hooks: [{ type: "command", command: claudeTurnHookCommand("started") }] },
              ],
            },
          }),
          prompt,
        ],
        env: {},
      };
    default:
      return {
        argv: [
          kind,
          ...launchArguments(options),
          ...(resume === undefined ? [] : ["--resume", resume]),
          prompt,
        ],
        env: {},
      };
  }
};

/**
 * agy's settings for one unattended session, never saved to its settings file.
 *
 * agy asks before it works in a folder it has not been told to trust, and a
 * trusted parent does not cover its subfolders, so every new worktree would
 * wait on the operator: the session trusts this one folder. It also asks
 * before each read outside that folder, and an agent reads outside it all the
 * time: a linked worktree's `.git` file names the checkout's git folder, and
 * the skills and sibling projects live elsewhere. Reads outside are allowed.
 */
const antigravitySettings = (directory: string): Record<string, unknown> => ({
  trustedWorkspaces: [directory],
  allowNonWorkspaceAccess: true,
});

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const claudeTurnHookCommand = (state: TurnState): string =>
  `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL("./claude-turn-hook.ts", import.meta.url)))} ${state}`;

/**
 * Whether `harness` reports its own turn end and start through hooks, so
 * settle judges a stall from the agent's report instead of hc's pane state.
 * Only Claude Code's `Stop` and `UserPromptSubmit` hooks are wired today;
 * opencode and codex wait until their turn-start events are verified.
 */
export const reportsTurnEnd = (harness: string): boolean => harness === "claude";

/** The program a harness kind is started with: cursor is `cursor-agent`, antigravity is `agy`, every other is its own name. */
export const harnessProgram = (kind: string): string =>
  kind === "cursor" ? "cursor-agent" : kind === "antigravity" ? "agy" : kind;

/**
 * The flags that start a harness on a rung's model and thinking level. Each
 * harness spells the level its own way; one with no such flag, or an entry
 * with no level, gets none, so the harness's own default applies.
 */
/**
 * The writable roots a codex author needs to commit in a linked worktree.
 *
 * A linked worktree keeps its index and HEAD in the checkout's
 * `.git/worktrees/<name>`, and a commit writes the shared objects, refs and
 * reflogs, all outside the worktree folder that codex's workspace-write
 * sandbox allows. Codex keeps a worktree's git folder read-only unless that
 * exact folder is a root (its parent is not enough), so each folder a commit
 * writes is named on its own. `<name>` is the worktree folder's own name, as
 * `git worktree add` names it; git adds a number only when that name is taken
 * in the checkout, and a task's worktree name is its task id. `.git` itself
 * stays read-only, so `packed-refs` cannot be rewritten: a commit works,
 * deleting a packed branch does not. A launch in the checkout itself is no
 * worktree and gets none.
 */
const codexGitRoots = (options: {
  readonly directory: string;
  readonly repository?: string | undefined;
}): ReadonlyArray<string> => {
  const { directory, repository } = options;
  if (repository === undefined || repository === directory) return [];
  return [`worktrees/${basename(directory)}`, "objects", "refs", "logs"].flatMap((folder) => [
    "--add-dir",
    `${repository}/.git/${folder}`,
  ]);
};

export const launchArguments = (options: {
  readonly kind: string;
  readonly model: string | undefined;
  readonly thinking?: string | undefined;
}): ReadonlyArray<string> => {
  const level = options.thinking;
  const effort =
    level === undefined
      ? []
      : options.kind === "claude" || options.kind === "antigravity"
        ? ["--effort", level]
        : options.kind === "codex"
          ? ["-c", `model_reasoning_effort=${level}`]
          : options.kind === "pi"
            ? ["--thinking", level]
            : [];
  return [...(options.model ? ["--model", options.model] : []), ...effort];
};

/**
 * opencode's permission rules for an unattended agent, and the model it runs.
 *
 * `--auto` approves every permission no rule denies, so the deny list is the
 * whole safety story. It separates reading from writing, because opencode
 * gates those separately: `external_directory` covers any tool touching a path
 * outside the working directory and is allowed wholesale, so a measurement
 * task reads the filesystem it is measuring, while `edit` — every `edit`,
 * `write` and `patch` — is denied across the operators' checkouts. Rules are
 * last-match-wins, so the catch-all comes first and each exception after it.
 *
 * The exception is this workspace, because onboarding is dispatched into a
 * checkout and must be able to salvage what it finds; its own directory is
 * last, so it wins over the checkout rule above it.
 *
 * What this cannot reach is the shell, where any command can write anywhere.
 * The commands a rule *names* (pushing, and the verbs that revert work in the
 * operator's checkout) are judged by foreman's plugin through `agent-rules`,
 * which gives the agent the reason. The prompts carry the rest, and that gap
 * is deliberate rather than hidden: a deny list over arbitrary shell would
 * have to enumerate every way to write a file.
 */
export const opencodeConfig = (options: {
  readonly model: string | undefined;
  readonly workspace: string;
  readonly checkouts: string;
}): Record<string, unknown> => ({
  plugin: [OPENCODE_PLUGIN],
  permission: {
    external_directory: { "*": "allow" },
    edit: {
      "*": "allow",
      [`${options.checkouts}/**`]: "deny",
      [`${options.workspace}/**`]: "allow",
    },
  },
  ...(options.model === undefined ? {} : { model: options.model }),
});

/**
 * Foreman's opencode plugin (`packages/opencode`), which reports the session's
 * facts to foreman. opencode loads it from this path for the sessions foreman
 * launches only, so nothing is installed into the operator's own config. A
 * local plugin is a directory: opencode refuses a file path, and finds the
 * entry through the package's `./server` export.
 */
const OPENCODE_PLUGIN = fileURLToPath(new URL("../../opencode", import.meta.url));

/**
 * Where the operators' project checkouts live, which opencode may not write to.
 *
 * `$FOREMAN_CHECKOUTS` when set; otherwise the parent of the project's
 * checkout (sibling projects share that parent wherever the clone lives).
 */
export const checkoutRoot = (repository: string): string =>
  process.env["FOREMAN_CHECKOUTS"] ?? dirname(repository);

/**
 * The wall text a screen ends on, or none. Matches literal substrings only,
 * in the tail of the screen named by `WALL_WINDOW_LINES`.
 */
export const hitWall = (kind: string, screen: string): Option.Option<string> => {
  const tail = screen
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-WALL_WINDOW_LINES)
    .join("\n");
  return Option.fromNullishOr(wallTexts(kind).find((text) => tail.includes(text)));
};

/**
 * The target a run on `rung` can stop on, when foreman can see that wall: the
 * target has a name, and the harness prints a wall text listed below. On any
 * other rung a wall reads as an ordinary stop.
 */
export const wallTargetOf = (rung: Seat): UsageWallScope | undefined =>
  wallTexts(rung.harness).length > 0 ? usageWallScopeOf(rung) : undefined;

/**
 * How many non-blank lines at the bottom of a screen are read for a wall. A
 * harness prints its stop as its last message, so the screen's scrollback above
 * stays unread: an agent's own prompt quotes these strings, and a match in
 * that scrollback would wall a run that merely read about walls.
 */
const WALL_WINDOW_LINES = 12;

/**
 * The literal text each harness prints when its account has no allowance left.
 *
 * Only strings read out of the harness's own binary are listed. Empty lists
 * no wall text, so a run that stops on that harness stays an ordinary
 * `stopped` ending.
 *
 * Claude's session limit is built from a template in its binary, so only its
 * literal spend-limit and shared-budget messages are listed.
 */
const wallTexts = (kind: string): ReadonlyArray<string> => {
  switch (kind) {
    case "opencode":
      return ["Free usage limit reached"];
    case "codex":
      // The binary prints U+2019, not an ASCII apostrophe; a literal with the
      // ASCII mark never matches the screen.
      return ["You’ve hit your usage limit"];
    case "claude":
      return ["You've hit your monthly spend limit", "You've hit your team's shared budget"];
    default:
      return [];
  }
};
