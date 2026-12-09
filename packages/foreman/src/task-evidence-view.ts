/**
 * The proof a task shows before it lands: what the branch holds, what the
 * reviewers said, and where its pull request is. Schemas only, with no I/O, so
 * a mod can read them; `task-evidence.ts` builds the value.
 */
import { Schema as S } from "effect";
import { PublishedPullRequest } from "./published-schema.ts";

/** One commit of the task's branch. */
export const EvidenceCommit = S.Struct({ sha: S.String, subject: S.String });
export type EvidenceCommit = typeof EvidenceCommit.Type;

/** One changed file. A binary file has no line counts, so both are null. */
export const EvidenceFile = S.Struct({
  path: S.String,
  added: S.NullOr(S.Int),
  removed: S.NullOr(S.Int),
});
export type EvidenceFile = typeof EvidenceFile.Type;

/**
 * What one review run said: `verdict` is the exit the reviewer named
 * (`approved`, `returned`), how its process stopped, or `reading` while the run
 * is open. `commit` is the tip it read.
 */
export const EvidenceVerdict = S.Struct({
  reviewer: S.NullOr(S.String),
  verdict: S.String,
  commit: S.NullOr(S.String),
});
export type EvidenceVerdict = typeof EvidenceVerdict.Type;

export const TaskEvidenceView = S.Struct({
  id: S.String,
  project: S.String,
  title: S.String,
  /** The task's last report, or its last log line; null when it has none. */
  summary: S.NullOr(S.String),
  /** The branch the work is on and the commit it forked from; null when git holds no such branch. */
  branch: S.NullOr(S.String),
  base: S.NullOr(S.String),
  /** Newest first, capped; `moreCommits` counts those left out. */
  commits: S.Array(EvidenceCommit),
  moreCommits: S.Int,
  /** Biggest change first, capped; `moreFiles` counts those left out. */
  files: S.Array(EvidenceFile),
  moreFiles: S.Int,
  pr: S.NullOr(PublishedPullRequest),
  /** Review runs, newest first. */
  verdicts: S.Array(EvidenceVerdict),
});
export type TaskEvidenceView = typeof TaskEvidenceView.Type;
