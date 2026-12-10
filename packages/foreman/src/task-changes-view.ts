/**
 * What a task has changed, wherever it works: its worktree, the operator's
 * checkout on its branch, or the checkout directly. Schemas only, with no I/O,
 * so a page or a mod can read them; `task-changes.ts` builds the values.
 */
import { Schema as S } from "effect";

/** Where the task's changes are read: its own worktree, the checkout on its branch, or the checkout. */
export const CHANGE_WORKSPACES = ["worktree", "branch", "direct"] as const;

/** A change is `committed` when the branch holds it, `uncommitted` when only the working tree does. */
export const CHANGE_STATES = ["committed", "uncommitted"] as const;

/**
 * One changed file, as the net change from the task's base to its working
 * tree. It is `uncommitted` when the working tree differs from the last commit
 * in that path, even if earlier commits also changed it. A binary file has no
 * line counts, so both are null.
 */
export const ChangedFile = S.Struct({
  path: S.String,
  added: S.NullOr(S.Int),
  removed: S.NullOr(S.Int),
  state: S.Literals(CHANGE_STATES),
});
export type ChangedFile = typeof ChangedFile.Type;

/** The totals of a task's changed files; a binary file counts as a file and adds no lines. */
export const ChangesSummary = S.Struct({
  files: S.Int,
  added: S.Int,
  removed: S.Int,
  uncommitted: S.Int,
});
export type ChangesSummary = typeof ChangesSummary.Type;

export const TaskChangesView = S.Struct({
  id: S.String,
  project: S.String,
  /** Where the changes were read, or null when the task has no work to read (no branch, no base). */
  workspace: S.NullOr(S.Literals(CHANGE_WORKSPACES)),
  /** The directory read, or null when only the committed branch was (no checkout has it out). */
  directory: S.NullOr(S.String),
  /** The commit the changes are measured from. */
  base: S.NullOr(S.String),
  files: S.Array(ChangedFile),
  summary: ChangesSummary,
});
export type TaskChangesView = typeof TaskChangesView.Type;

/** One file's diff from the task's base, as git prints it. */
export const TaskDiffView = S.Struct({
  id: S.String,
  path: S.String,
  state: S.Literals(CHANGE_STATES),
  diff: S.String,
  /** True when `diff` is cut at the size limit. */
  truncated: S.Boolean,
});
export type TaskDiffView = typeof TaskDiffView.Type;
