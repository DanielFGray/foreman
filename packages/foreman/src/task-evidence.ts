/**
 * The evidence a task shows before it lands (`task-evidence-view.ts`). The
 * shaping is pure; `taskEvidence` reads the task, its branch and the reading.
 */
import { Effect, Option } from "effect";
import { Refused } from "./errors.ts";
import { labelFor } from "./fleet.ts";
import type { Published } from "./published-schema.ts";
import { Records, type Item } from "./records.ts";
import { Repository } from "./repository.ts";
import type {
  EvidenceCommit,
  EvidenceFile,
  EvidenceVerdict,
  TaskEvidenceView,
} from "./task-evidence-view.ts";

export const COMMIT_CAP = 10;
export const FILE_CAP = 12;
export const VERDICT_CAP = 6;
export const SUMMARY_CAP = 600;

/** The separator `Repository.history` puts between a commit's sha and subject. */
export const FIELD = "\u001f";

type Logs = ReadonlyArray<{ readonly message: string; readonly createdAt: Date }>;

/** Commits from `git log --format=%H<FIELD>%s`, newest first as git prints them. */
export const parseCommits = (log: string): ReadonlyArray<EvidenceCommit> =>
  log.split("\n").flatMap((line) => {
    const at = line.indexOf(FIELD);
    return at < 0 ? [] : [{ sha: line.slice(0, at), subject: line.slice(at + 1) }];
  });

/**
 * Files from `git diff --numstat -z --no-renames`: `added<TAB>removed<TAB>path`
 * records ended by NUL. A binary file prints `-` for both counts.
 */
export const parseNumstat = (numstat: string): ReadonlyArray<EvidenceFile> =>
  numstat.split("\0").flatMap((record) => {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(record);
    if (match === null) return [];
    const [, added, removed, path] = match;
    return [
      {
        path: path!,
        added: added === "-" ? null : Number(added),
        removed: removed === "-" ? null : Number(removed),
      },
    ];
  });

const sizeOf = (file: EvidenceFile) => (file.added ?? 0) + (file.removed ?? 0);

/** The first `cap` of `items`, and how many were left out. */
const capped = <T>(items: ReadonlyArray<T>, cap: number) =>
  [items.slice(0, cap), Math.max(0, items.length - cap)] as const;

/**
 * The report a reader sees: the last log line an agent wrote, else the last
 * line at all (foreman's own lines open with `foreman:`), cut to a length a
 * card can hold.
 */
export const summaryOf = (logs: Logs): string | null => {
  const ordered = [...logs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const last = ordered.findLast((entry) => !entry.message.startsWith("foreman:")) ?? ordered.at(-1);
  if (last === undefined) return null;
  const text = last.message.trim();
  return text.length > SUMMARY_CAP ? `${text.slice(0, SUMMARY_CAP)}...` : text;
};

/** The review runs of a task, newest first. */
export const verdictsOf = (runs: Item["runs"]): ReadonlyArray<EvidenceVerdict> =>
  runs
    .filter((run) => run.role === "review")
    .map((run) => ({
      reviewer: Option.getOrNull(run.rung),
      verdict: Option.getOrElse(run.ending, () => "reading"),
      commit: Option.getOrNull(run.commit),
    }))
    .reverse()
    .slice(0, VERDICT_CAP);

/** The evidence of a task from what was read about it. */
export const evidenceOf = (input: {
  readonly task: Item;
  readonly logs: Logs;
  readonly branch: string | null;
  readonly base: string | null;
  readonly log: string;
  readonly numstat: string;
  readonly pr: TaskEvidenceView["pr"];
}): TaskEvidenceView => {
  const [commits, moreCommits] = capped(parseCommits(input.log), COMMIT_CAP);
  const [files, moreFiles] = capped(
    [...parseNumstat(input.numstat)].sort(
      (a, b) => sizeOf(b) - sizeOf(a) || a.path.localeCompare(b.path),
    ),
    FILE_CAP,
  );
  return {
    id: input.task.id,
    project: input.task.project,
    title: input.task.title,
    summary: summaryOf(input.logs),
    branch: input.branch,
    base: input.base,
    commits: [...commits],
    moreCommits,
    files: [...files],
    moreFiles,
    pr: input.pr,
    verdicts: [...verdictsOf(input.task.runs)],
  };
};

/**
 * Reads one task's evidence. The pull request comes from the reading, which the
 * landing code already keeps current; the commits and files are what git says
 * the branch holds since it forked from the branch it lands on. A branch git
 * does not have (a direct task, or a landed one) shows none.
 */
export const taskEvidence = (input: { readonly id: string }, reading: Published) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const repository = yield* Repository;
    const detail = Option.getOrUndefined(yield* records.detail(input.id));
    if (detail === undefined) {
      return yield* new Refused({ detail: `no task ${input.id} to show evidence for` });
    }
    const { logs, ...task } = detail;
    const directory = reading.projects.find((project) => project.name === task.project)?.directory;
    const branch = labelFor(task.id);
    const base = directory === undefined ? undefined : yield* repository.base(directory, branch);
    const history =
      directory === undefined || base === undefined
        ? { log: "", numstat: "" }
        : yield* repository.history(directory, base, branch);
    return evidenceOf({
      task,
      logs,
      branch: base === undefined ? null : branch,
      base: base ?? null,
      ...history,
      pr: reading.rows.find((row) => row.key === task.id && row.pr !== null)?.pr ?? null,
    });
  });
