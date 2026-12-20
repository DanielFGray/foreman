import { Match } from "effect";
import type { NewRunInput, Role } from "tasks";
import { accountName, type Spends } from "./account.ts";
import { countOf, isResearch, SIZE, type Item } from "./records.ts";

/**
 * The runs table's word for the account a run spends.
 *
 * The table names a pool as an operator reads it, one word per wallet, and its
 * rates are pooled by that word, so a run keeps the word earlier runs on the
 * same wallet wrote. A login foreman could not read is written as the harness,
 * the row a run with no account would have anyway.
 */
export const poolFor = (spends: Spends, harness: string): string =>
  spends._tag === "Unread"
    ? harness
    : Match.value(spends.account).pipe(
        Match.when({ vendor: "anthropic" }, () => "Anthropic"),
        Match.when({ vendor: "openai" }, () => "OpenAI"),
        Match.when({ vendor: "opencode", login: "go" }, () => "OpenCode Go"),
        Match.when({ vendor: "opencode", login: "zen" }, () => "OpenCode Zen"),
        Match.when({ vendor: "github-copilot" }, () => "Copilot"),
        Match.when({ vendor: "cursor" }, () => "Cursor"),
        Match.orElse(accountName),
      );

/**
 * The run row foreman opens when it dispatches an agent.
 *
 * Only what foreman knows at the start: which model runs, on which account, at
 * what kind of work. `size` comes from the task's `size:<n>` label and is
 * absent where the label is. `report_accurate` stays empty: it is a judgement
 * about the author's report, and a value foreman cannot derive would put a
 * false fact in the table the operator chooses models from. The `defects` table
 * is left alone for the same reason.
 *
 * A correction round is a run of its own, written with work `correction`: the
 * lap's author answering a reviewer's findings, in the harness session it
 * resumes.
 */
export const newRunFor = (input: {
  readonly task: Pick<Item, "id" | "title" | "project" | "labels">;
  readonly branch: string;
  readonly harness: string;
  readonly model: string | undefined;
  readonly rung: string;
  /** The account the run's seat spends. */
  readonly spends: Spends;
  readonly role: Role;
  /** The pipeline block the run runs at. */
  readonly node: string;
  /** A review run records the branch tip it reads. */
  readonly commit?: string | undefined;
  /** An author on the operator's own branch records the commit it starts from. */
  readonly base?: string | undefined;
  /** The harness session the run starts in or resumes, when foreman chose its id. */
  readonly session?: string | undefined;
  /** The run answers a reviewer's findings as a round of the lap's author. */
  readonly correction?: boolean | undefined;
}): NewRunInput => ({
  project: input.task.project,
  task: input.task.id,
  // What the slice does, in words: the task's own title is the only sentence
  // foreman holds about it.
  slice: input.task.title,
  kind: input.harness,
  pool: poolFor(input.spends, input.harness),
  model: input.model ?? input.harness,
  rung: input.rung,
  node: input.node,
  work:
    input.role === "review"
      ? "review"
      : input.correction === true
        ? "correction"
        : isResearch(input.task)
          ? "research"
          : "build",
  session: input.session,
  commit: input.commit,
  base: input.base,
  // `||`, not `??`: the table starts sizes at 1, so a `size:0` label reads as none.
  size: countOf(input.task, SIZE) || undefined,
  evidence: input.branch,
});
