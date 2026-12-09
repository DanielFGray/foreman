/**
 * The question a Claude Code agent waits on (its AskUserQuestion tool), read
 * from the session transcript Claude Code writes, so no hook is needed.
 *
 * A question is pending while the transcript holds an AskUserQuestion
 * `tool_use` with no `tool_result` for its id. herdr reports the terminal as
 * `blocked` for the same span; the floor asks only for blocked terminals.
 */
import { Schema as S } from "effect";

export const QuestionOption = S.Struct({
  label: S.String,
  description: S.String,
});

export const AskedQuestion = S.Struct({
  question: S.String,
  header: S.String,
  multiSelect: S.Boolean,
  options: S.Array(QuestionOption),
});

/** What one AskUserQuestion call asks: one to four questions, answered together. */
export const PendingQuestion = S.Struct({
  toolUseId: S.String,
  questions: S.Array(AskedQuestion),
});
export type PendingQuestion = typeof PendingQuestion.Type;

/**
 * The pending AskUserQuestion of a transcript's text (JSONL), or null. The
 * text may begin mid-line (a read of the file's tail), and a line that is not
 * JSON is skipped. Sub-agent (sidechain) lines never ask the operator.
 */
export const pendingQuestionOf = (transcript: string): PendingQuestion | null => {
  const open = new Map<string, PendingQuestion>();
  for (const line of transcript.split("\n")) {
    if (!line.includes("AskUserQuestion") && !line.includes("tool_result")) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = (entry as { message?: { content?: unknown }; isSidechain?: boolean })?.message
      ?.content;
    if (!Array.isArray(content) || (entry as { isSidechain?: boolean }).isSidechain === true)
      continue;
    for (const block of content as ReadonlyArray<Record<string, unknown>>) {
      if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
        open.delete(block["tool_use_id"]);
      } else if (
        block["type"] === "tool_use" &&
        block["name"] === "AskUserQuestion" &&
        typeof block["id"] === "string"
      ) {
        const asked = askedOf(block["input"]);
        if (asked !== null) open.set(block["id"], { toolUseId: block["id"], questions: asked });
      }
    }
  }
  return [...open.values()].at(-1) ?? null;
};

const askedOf = (input: unknown): PendingQuestion["questions"] | null => {
  const questions = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  const asked = questions.flatMap((one: Record<string, unknown>) =>
    typeof one?.["question"] === "string" && Array.isArray(one["options"])
      ? [
          {
            question: one["question"],
            header: typeof one["header"] === "string" ? one["header"] : "",
            multiSelect: one["multiSelect"] === true,
            options: (one["options"] as ReadonlyArray<Record<string, unknown>>).flatMap((option) =>
              typeof option?.["label"] === "string"
                ? [
                    {
                      label: option["label"],
                      description:
                        typeof option["description"] === "string" ? option["description"] : "",
                    },
                  ]
                : [],
            ),
          },
        ]
      : [],
  );
  return asked.length === 0 ? null : asked;
};

/** The session id a Claude Code command line resumes or starts with, or null. */
export const sessionOf = (argv: ReadonlyArray<string>): string | null => {
  for (const [index, word] of argv.entries()) {
    if (word === "--resume" || word === "-r" || word === "--session-id")
      return argv[index + 1] ?? null;
    const joined = /^--(?:resume|session-id)=(.+)$/.exec(word);
    if (joined !== null) return joined[1] ?? null;
  }
  return null;
};

/** Claude Code's folder name for a working directory: every other character becomes "-". */
export const projectFolderOf = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");
