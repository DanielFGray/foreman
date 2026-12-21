/**
 * Where foreman's operator files live: config, policy, pipelines, state, tokens.
 *
 * One seam over `Config` and `Path`, so missing `HOME` fails typed and every
 * reader names the same directories. Env overrides (`FOREMAN_POLICY`, …) win when set.
 */
import { BunServices } from "@effect/platform-bun";
import { Config, Context, Effect, Layer, Path, Schema as S } from "effect";
import { PathsError } from "./errors.ts";
import { branchSlug, labelFor } from "./fleet.ts";
import { folderName } from "./projects.ts";

export class Paths extends Context.Service<
  Paths,
  {
    /** `~/.config/foreman`, or `$XDG_CONFIG_HOME/foreman`. */
    readonly configDirectory: string;
    /** Operator config file (`FOREMAN_CONFIG`, else `config.jsonc` in the config directory). */
    readonly configFile: string;
    readonly policy: string;
    readonly pipelines: string;
    readonly drafts: string;
    /** Command-kind definitions (`FOREMAN_COMMANDS`, else `commands.json` in the config directory). */
    readonly commands: string;
    /**
     * Where the operator placed each project's card on the factory floor
     * (`FOREMAN_FLOOR_LAYOUT`, else `floor-layout.json` beside the config file).
     */
    readonly floorLayout: string;
    /** Published reading (`FOREMAN_STATE`, else under `$XDG_STATE_HOME/foreman`). */
    readonly published: string;
    /**
     * Task worktrees and verify checkouts: `$XDG_DATA_HOME/foreman`, else
     * `~/.local/share/foreman`. Apart from the published file, because a reader
     * watches that file's folder, and a checkout's dependency folders and the
     * links in them would fill the watch.
     */
    readonly checkouts: string;
    /**
     * Where new task worktrees go (`FOREMAN_WORKTREES`, else
     * `~/.herdr/worktrees`): the folder herdr-app's worktree mod uses, so both
     * tools and the editors and file pickers beside them find the same checkouts.
     */
    readonly worktrees: string;
    readonly linearToken: string;
  }
>()("foreman/Paths") {
  static readonly make = Effect.gen(function* () {
    const path = yield* Path.Path;
    // HOME through Config: missing HOME is a typed failure. XDG and FOREMAN_*
    // come from the live process env — tests (and an operator) change them
    // between loads, and Config's provider can keep the first value seen.
    const home = yield* Config.String("HOME").pipe(
      Effect.mapError((cause) => new PathsError({ detail: String(cause) })),
    );
    const configDirectory = path.join(
      process.env["XDG_CONFIG_HOME"] ?? path.join(home, ".config"),
      "foreman",
    );
    const stateDirectory = path.join(
      process.env["XDG_STATE_HOME"] ?? path.join(home, ".local", "state"),
      "foreman",
    );
    const checkouts = path.join(
      process.env["XDG_DATA_HOME"] ?? path.join(home, ".local", "share"),
      "foreman",
    );

    const override = (key: string, fallback: string) => process.env[key] ?? fallback;
    const worktrees = override("FOREMAN_WORKTREES", path.join(home, ".herdr", "worktrees"));

    const configured = process.env["FOREMAN_CONFIG"];
    // A relative FOREMAN_CONFIG is resolved against the working directory, so
    // the path does not depend on where it is later read from.
    const configFile =
      configured === undefined
        ? path.join(configDirectory, "config.jsonc")
        : path.resolve(configured);

    const pipelines = override("FOREMAN_PIPELINES", path.join(configDirectory, "pipelines.json"));
    // Drafts sit beside the live pipelines file (named after it), so a custom
    // FOREMAN_PIPELINES keeps draft and live in one directory.
    const drafts = override("FOREMAN_DRAFTS", pipelines.replace(/(\.json)?$/, ".draft.json"));

    return Paths.of({
      configDirectory,
      configFile,
      policy: override("FOREMAN_POLICY", path.join(configDirectory, "policy.json")),
      pipelines,
      drafts,
      commands: override("FOREMAN_COMMANDS", path.join(configDirectory, "commands.json")),
      floorLayout: override(
        "FOREMAN_FLOOR_LAYOUT",
        path.join(path.dirname(configFile), "floor-layout.json"),
      ),
      published: override("FOREMAN_STATE", path.join(stateDirectory, "state.json")),
      checkouts,
      worktrees,
      linearToken: path.join(configDirectory, "linear-token.json"),
    });
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BunServices.layer));
}

/**
 * Resolve operator paths now. For CLI help text and sync tests that mutate
 * env — program code yields `Paths` instead.
 */
export const resolve = (): {
  readonly configDirectory: string;
  readonly configFile: string;
  readonly policy: string;
  readonly pipelines: string;
  readonly drafts: string;
  readonly commands: string;
  readonly floorLayout: string;
  readonly published: string;
  readonly checkouts: string;
  readonly worktrees: string;
  readonly linearToken: string;
} => Effect.runSync(Paths.make.pipe(Effect.provide(BunServices.layer)));

/** `$FOREMAN_POLICY`, else `policy.json` under the config directory. */
export const policyPath = (): string => resolve().policy;

/** `$FOREMAN_PIPELINES`, else `pipelines.json` under the config directory. */
export const pipelinesPath = (): string => resolve().pipelines;

/** Draft pipelines: `$FOREMAN_DRAFTS`, else beside the live pipelines file. */
export const draftsPath = (): string => resolve().drafts;

/** `$FOREMAN_COMMANDS`, else `commands.json` under the config directory. */
export const commandKindsPath = (): string => resolve().commands;

/** `$FOREMAN_STATE`, else under `$XDG_STATE_HOME/foreman`. */
export const publishedPath = (): string => resolve().published;

/** Where task worktrees and verify checkouts live. */
export const checkoutsDirectory = (): string => resolve().checkouts;

/**
 * The folder a repository's task worktrees live in under `worktrees`:
 * `<worktrees>/<repo>`, where `<repo>` is the last folder of the main checkout
 * (not foreman's project name, which can differ). herdr-app's worktree mod
 * uses the same folder.
 */
export const worktreeFolderIn = (worktrees: string, repository: string): string =>
  `${worktrees}/${folderName(repository)}`;

/**
 * Where a task's new worktree goes: `<worktrees>/<repo>/<branch slug>`, as
 * herdr-app's worktree mod places its own. The slug is the task's branch
 * (`foreman/<task>`) with each run of characters outside `[A-Za-z0-9._-]`
 * replaced by `-` and the ends trimmed, so `foreman/ts-1` is `foreman-ts-1`.
 *
 * Outside the repository: an in-tree worktree would mean editing .gitignore in
 * every project foreman touches. A task's existing worktree is found by its
 * branch, so one at an older path (`legacyWorktreeFolder`) stays where it is.
 */
export const worktreeIn = (worktrees: string, repository: string, task: string): string =>
  `${worktreeFolderIn(worktrees, repository)}/${branchSlug(labelFor(task))}`;

/** Where foreman put task worktrees before it shared herdr-app's folder. */
export const legacyWorktreeFolder = (checkouts: string, project: string): string =>
  `${checkouts}/worktrees/${project}`;

/**
 * Where a project's landings are proved under `checkouts`.
 *
 * One per project, not one per task: it is a scratch checkout, and a
 * project's proving fiber and its checks take turns in it. Reusing it is what lets the project's
 * installed dependencies survive between landings, which is the difference
 * between a verification run and a full cold install every time.
 */
export const verifyIn = (checkouts: string, project: string): string =>
  `${checkouts}/verify/${project}`;

/**
 * A task's temp folder under `checkouts`: its agents' `TMPDIR`.
 *
 * Agents and the tests they run leave logs and temp folders behind, and no
 * agent reliably removes its own. Pointing `TMPDIR` here gathers all of it in
 * one folder per task, which foreman deletes when it closes the task's
 * workspace. It sits beside the worktrees rather than inside one, so a
 * project's tools never read it as source. Per task, not per run, so a
 * reviewer can read the logs its author wrote.
 */
export const scratchIn = (checkouts: string, task: string): string =>
  `${checkouts}/scratch/${task}`;

/** `scratchIn` under the process's checkouts directory. */
export const scratchFor = (task: string): string => scratchIn(checkoutsDirectory(), task);

/** `worktreeIn` under the process's worktrees directory. */
export const directoryFor = (repository: string, task: string): string =>
  worktreeIn(resolve().worktrees, repository, task);

/** `verifyIn` under the process's checkouts directory. */
export const verifyDirectoryFor = (project: string): string =>
  verifyIn(checkoutsDirectory(), project);

/** Linear OAuth token beside the config. */
export const tokenPath = (): string => resolve().linearToken;

/** The directory foreman's operator files live in. */
export const configDirectory = (): string => resolve().configDirectory;
