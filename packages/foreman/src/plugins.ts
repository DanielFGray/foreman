/**
 * The plugins file: the named command-block kinds the operator defines.
 *
 * A plugin is the one place that declares an outside emission, where a
 * command's working directory is, its exits, parameters and requirements. A
 * pipeline's `command` block names one by `of`; the runner reads the entry
 * here (`docs/command-blocks.md`, section 3).
 *
 * This module holds Schemas and pure rules only. Reading and rewriting the
 * file live in `plugins-file.ts`, so a browser bundle of the pure rules never
 * pulls Bun's file system.
 */
import { Effect, Schema as S } from "effect";

/**
 * Where a plugin's effects fall. `inside` is the task's own branch and tree,
 * which foreman can restore; `outside` is an emission foreman cannot take
 * back.
 */
export const BOUNDARIES = ["inside", "outside"] as const;
export type Boundary = (typeof BOUNDARIES)[number];

/**
 * A plugin's working directory. `worktree` is the task's worktree or
 * checkout; `proving` is the project's disposable proving ground at the tip;
 * `none` is foreman's own directory.
 */
export const GROUNDS = ["worktree", "proving", "none"] as const;
export type Ground = (typeof GROUNDS)[number];

/** A way a plugin's process ends: the id foreman stores, and the word a block shows. */
export const PluginExit = S.Struct({ id: S.String, name: S.String });
export type PluginExit = typeof PluginExit.Type;

/** A name the block fills before the plugin runs. */
export const PluginParam = S.Struct({ name: S.String });
export type PluginParam = typeof PluginParam.Type;

/** A coeffect a plugin needs before it runs: an environment variable or a binary on `PATH`. */
export const Requirement = S.Struct({
  kind: S.Literals(["env", "bin"]),
  name: S.String,
});
export type Requirement = typeof Requirement.Type;

/**
 * One plugin entry.
 *
 * `command` is the argv foreman runs. When absent, the block's `command`
 * parameter is the argv, as a check block's is; a plugin with neither is
 * refused when a pipeline names it. `compensate` is an optional undo argv.
 * `idempotent` is meaningful for an `outside` plugin only, and is required
 * there so the operator says whether a retry is safe. `timeoutMinutes` is wall
 * clock from start, and defaults to 10.
 */
export const Plugin = S.Struct({
  command: S.optional(S.Array(S.String)),
  boundary: S.Literals(BOUNDARIES),
  ground: S.Literals(GROUNDS),
  exitFromStatus: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(false))),
  compareBase: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(false))),
  exits: S.Array(PluginExit),
  params: S.Array(PluginParam).pipe(S.withDecodingDefault(Effect.succeed([]))),
  requirements: S.Array(Requirement).pipe(S.withDecodingDefault(Effect.succeed([]))),
  idempotent: S.optional(S.Boolean),
  compensate: S.optional(S.Array(S.String)),
  timeoutMinutes: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(10))),
  slots: S.optional(S.Int.check(S.isGreaterThan(0))),
});
export type Plugin = typeof Plugin.Type;

export const Plugins = S.Record(S.String, Plugin);
export type Plugins = typeof Plugins.Type;

/** The file as written: the plugin entries. A missing `plugins` key decodes as none. */
export const PluginsFile = S.Struct({
  plugins: Plugins.pipe(S.withDecodingDefault(Effect.succeed({}))),
});
export type PluginsFile = typeof PluginsFile.Type;

/**
 * The `check` plugin foreman runs when the operator defines none: a gate in
 * the disposable proving ground, judged by exit status, and not recorded when
 * the tip moved while it ran.
 */
export const CHECK_PLUGIN: Plugin = {
  boundary: "inside",
  ground: "proving",
  exitFromStatus: true,
  compareBase: true,
  exits: [
    { id: "passed", name: "passed" },
    { id: "failed", name: "failed" },
  ],
  params: [{ name: "command" }],
  requirements: [],
  timeoutMinutes: 30,
};

/**
 * The entries a run may use: the file's own, with the built-in `check` when
 * the file defines none. The file is not changed, so a later version's
 * built-in still applies to a file that never named `check`.
 */
export const pluginsOf = (file: PluginsFile): Plugins => ({
  ...file.plugins,
  check: file.plugins["check"] ?? CHECK_PLUGIN,
});
