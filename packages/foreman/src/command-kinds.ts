/**
 * The commands file: the named command-block kinds the operator defines.
 *
 * A command is the one place that declares an outside emission, where a
 * command's working directory is, its exits, parameters and requirements. A
 * pipeline's `command` block names one by `of`; the runner reads the entry
 * here (`docs/command-blocks.md`, section 3).
 *
 * This module holds Schemas and pure rules only. Reading and rewriting the
 * file live in `command-kinds-file.ts`, so a browser bundle of the pure rules never
 * pulls Bun's file system.
 */
import { Effect, Schema as S } from "effect";

/**
 * Where a command's effects fall. `inside` is the task's own branch and tree,
 * which foreman can restore; `outside` is an emission foreman cannot take
 * back.
 */
export const BOUNDARIES = ["inside", "outside"] as const;
export type Boundary = (typeof BOUNDARIES)[number];

/**
 * A command's working directory. `worktree` is the task's worktree or
 * checkout; `proving` is the project's disposable proving ground at the tip;
 * `none` is foreman's own directory.
 */
export const GROUNDS = ["worktree", "proving", "none"] as const;
export type Ground = (typeof GROUNDS)[number];

/** A way a command's process ends: the id foreman stores, and the word a block shows. */
export const CommandKindExit = S.Struct({ id: S.String, name: S.String });
export type CommandKindExit = typeof CommandKindExit.Type;

/** A name the block fills before the command runs. */
export const CommandKindParam = S.Struct({ name: S.String });
export type CommandKindParam = typeof CommandKindParam.Type;

/** A coeffect a command needs before it runs: an environment variable or a binary on `PATH`. */
export const Requirement = S.Struct({
  kind: S.Literals(["env", "bin"]),
  name: S.String,
});
export type Requirement = typeof Requirement.Type;

/**
 * One command entry.
 *
 * `command` is the argv foreman runs. When absent, the block's `command`
 * parameter is the argv, as a check block's is; a command with neither is
 * refused when a pipeline names it. `compensate` is an optional undo argv.
 * `idempotent` is meaningful for an `outside` command only, and is required
 * there so the operator says whether a retry is safe. `timeoutMinutes` is wall
 * clock from start, and defaults to 10.
 */
export const CommandKind = S.Struct({
  command: S.optional(S.Array(S.String)),
  boundary: S.Literals(BOUNDARIES),
  ground: S.Literals(GROUNDS),
  exitFromStatus: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(false))),
  compareBase: S.Boolean.pipe(S.withDecodingDefault(Effect.succeed(false))),
  exits: S.Array(CommandKindExit),
  params: S.Array(CommandKindParam).pipe(S.withDecodingDefault(Effect.succeed([]))),
  requirements: S.Array(Requirement).pipe(S.withDecodingDefault(Effect.succeed([]))),
  idempotent: S.optional(S.Boolean),
  compensate: S.optional(S.Array(S.String)),
  timeoutMinutes: S.Int.check(S.isGreaterThan(0)).pipe(S.withDecodingDefault(Effect.succeed(10))),
  slots: S.optional(S.Int.check(S.isGreaterThan(0))),
});
export type CommandKind = typeof CommandKind.Type;

export const CommandKinds = S.Record(S.String, CommandKind);
export type CommandKinds = typeof CommandKinds.Type;

/** The file as written: the command entries. A missing `commands` key decodes as none. */
export const CommandKindsFile = S.Struct({
  commands: CommandKinds.pipe(S.withDecodingDefault(Effect.succeed({}))),
});
export type CommandKindsFile = typeof CommandKindsFile.Type;

/**
 * The `check` command foreman runs when the operator defines none: a gate in
 * the disposable proving ground, judged by exit status, and not recorded when
 * the tip moved while it ran.
 */
export const CHECK_COMMAND: CommandKind = {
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
export const kindsOf = (file: CommandKindsFile): CommandKinds => ({
  ...file.commands,
  check: file.commands["check"] ?? CHECK_COMMAND,
});
