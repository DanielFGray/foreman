/**
 * What a `user` record of a transcript actually says.
 *
 * Every CLI records more than the person's words under that role. The harness
 * writes its own furniture there: skill replays, environment context, the output
 * of a command run directly, background-task notifications, and the interrupt
 * marker left behind when someone stops a turn. A coordinator also drives agents
 * by sending them messages, which land in the same place. This module is the one
 * home for telling those apart, so the four adapters and the search agree
 * instead of each carrying its own prefix list.
 *
 * A record is one of four things:
 *
 *   human    the person's own words
 *   brief    a coordinator's dispatch to an agent
 *   summary  a compaction the CLI replayed as a message
 *   null     the CLI's own furniture, which is not a message at all
 *
 * Only `brief` is a judgement and it is a heuristic; the other three are read
 * from tags the CLI writes, or from Claude Code's `isMeta` flag on a record it
 * wrote itself (see `ClassifyOptions`). See `isBrief` for what the judgement costs.
 */
import type { SourceName, Turn } from "./types";

export interface Utterance {
  readonly kind: "human" | "brief" | "summary";
  readonly text: string;
}

/**
 * Blocks the harness writes into a `user` record. The text inside each one is
 * the CLI addressing itself, so the whole block goes. These are the tags
 * measured in real transcripts, not a guess at what might appear.
 */
const FURNITURE: Record<SourceName, readonly string[]> = {
  claude: [
    "task-notification",
    "system-reminder",
    "local-command-caveat",
    "local-command-stdout",
    "command-name",
    "command-message",
    "bash-input",
    "bash-stdout",
    "bash-stderr",
  ],
  codex: [
    "skill",
    "user_shell_command",
    "turn_context",
    "subagent_notification",
    "recommended_plugins",
    "codex_internal_context",
  ],
  cursor: [
    "user_info",
    "timestamp",
    "available_subagent_types",
    "available_subagent_models",
    "dynamic_tools",
    "manually_attached_skills",
    "open_and_recently_viewed_files",
    "attached_files",
  ],
  opencode: ["skill", "system-reminder"],
  antigravity: ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"],
};

/**
 * Records the CLI marks as its own (`isMeta` in Claude Code) that still carry
 * words someone else typed. Each is matched before the meta drop, and its
 * prefix is removed. The kind is fixed here, not judged, because the sender is
 * named by the prefix.
 */
const CARRIED_IN_META: readonly { readonly pattern: RegExp; readonly kind: "human" | "brief" }[] = [
  // The person typing while an agent is working, delivered mid-turn.
  { pattern: /^The user sent a new message while you were working:\s*/, kind: "human" },
  // Another session's agent, sending a message into this one.
  { pattern: /^Another Claude session sent a message:\s*/, kind: "brief" },
];

export interface ClassifyOptions {
  /**
   * The record's `isMeta` flag: the CLI wrote the record, not the person. Skill
   * replays (`Base directory for this skill: ...`), caveats and reminders all
   * carry it. Only Claude Code sets it.
   */
  readonly meta?: boolean;
}

/**
 * Records that are furniture from the first character. A block list cannot catch
 * these: some are not closed, and a few are plain lines rather than tags.
 */
const WHOLE_RECORD: Record<SourceName, readonly RegExp[]> = {
  claude: [/^\[Request interrupted by user/],
  codex: [
    /^# AGENTS\.md instructions/,
    /^The following is the Codex agent history/,
    /^<INSTRUCTIONS/,
    /^<environment_context>/,
    /^<user_instructions>/,
    /^<skills_instructions>/,
    /^<multi_agent/,
    // Written without a closing tag, so it is the whole record.
    /^<turn_aborted>/,
    // A tool call echoed back as a user message.
    /^\[\d+\] tool (?:exec )?call/,
  ],
  // Cursor wraps the message in <user_query>, so these are matched on the unwrapped text.
  cursor: [
    // The notice Cursor sends the parent agent when a subagent finishes.
    /^The beginning of the above subagent result is already visible to the user/,
  ],
  opencode: [],
  antigravity: [],
};

/** A compaction, replayed as if the person had pasted it. */
const CONTINUATION = /^This session is being continued from a previous conversation/;

/** The answer to a question tool, which is the person speaking through JSON. */
const QUESTION_REPLY =
  /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>/;

export function classifyUser(
  source: SourceName,
  raw: string,
  options: ClassifyOptions = {},
): Utterance | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (CONTINUATION.test(trimmed)) return { kind: "summary", text: trimmed };
  if (WHOLE_RECORD[source].some((pattern) => pattern.test(trimmed))) return null;

  if (options.meta === true) {
    const carried = CARRIED_IN_META.find((entry) => entry.pattern.test(trimmed));
    if (carried === undefined) return null;
    const text = trimmed.replace(carried.pattern, "").trim();
    return text === "" ? null : { kind: carried.kind, text };
  }

  const text = unwrap(source, trimmed);
  if (text === "") return null;
  if (WHOLE_RECORD[source].some((pattern) => pattern.test(text))) return null;
  return { kind: isBrief(text) ? "brief" : "human", text };
}

/** The person's words inside whatever wrapper this CLI put around them. */
function unwrap(source: SourceName, raw: string): string {
  if (source === "codex") {
    const reply = QUESTION_REPLY.exec(raw);
    if (reply !== null) return questionAnswers(reply[1] as string);
  }
  let text = raw;
  // Cursor puts the person's message inside <user_query>, so that is a wrapper
  // to open rather than furniture to strip.
  if (source === "cursor") {
    const query = /<user_query>([\s\S]*?)<\/user_query>/.exec(text);
    if (query !== null) text = query[1] as string;
  }
  if (source === "antigravity") {
    const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
    if (request !== null) text = request[1] as string;
  }
  // The words typed after a slash command (`/model haiku`) are the person's; the
  // command name around them is the CLI's echo and is stripped below.
  if (source === "claude") text = text.replace(/<command-args>([\s\S]*?)<\/command-args>/, "$1");
  return stripBlocks(text, FURNITURE[source]).trim();
}

/** Removes each tag and everything it holds. These tags do not nest. */
function stripBlocks(text: string, tags: readonly string[]): string {
  let stripped = text;
  for (const tag of tags) {
    stripped = stripped.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "gi"), "\n");
  }
  return stripped;
}

/** A question's answer arrives as a JSON array of answer objects. */
function questionAnswers(body: string): string {
  const parsed = tryParse(body);
  if (!Array.isArray(parsed)) return body;
  const answers = parsed
    .map((entry) => {
      const answer = (entry as Record<string, unknown> | null)?.answer;
      return typeof answer === "string" ? answer : "";
    })
    .filter((answer) => answer !== "");
  return answers.length > 0 ? answers.join("\n") : body;
}

/**
 * The marks of a coordinator's dispatch: the herd skill's two prompt templates
 * (`Read .../shared-tree/SKILL.md ... tasks show <id>` and `Execute correction
 * round <n> in ...`), plus the vocabulary its reviews and finish conditions use.
 * Sessions from before the task store was `tasks` name the `prog` command.
 *
 * Measured on 1393 user turns across three projects, it reads 29% as briefs, and
 * the sampled flags were dispatches. It matches commands, not intent: a
 * coordinator message that names no task and uses none of these words reads as
 * the person. Recall is partial by design, and every surface that applies the
 * rule reports how many turns it moved.
 */
const BRIEF_MARKS: readonly RegExp[] = [
  /\b(?:prog|tasks) (?:show|log|append|done|edit|blocks|start|review|open)\b/i,
  /\bcorrection round\b/i,
  /\bherdr agent\b/i,
  // hc types a message from another terminal into the session wrapped in this tag.
  /^\s*<hc from="/,
  /^\s*(?:coordinator|orchestrator)\b/i,
  /\bDONE WHEN\b/,
  /\bDecision \(coordinator\)/i,
  /\bdo not mark the task done\b/i,
  // Cursor's prompt to the agent after its work, written in the third person.
  /^Briefly inform the user about the task result\b/,
];

export function isBrief(text: string): boolean {
  return BRIEF_MARKS.some((mark) => mark.test(text));
}

/** A request: the person's own words, or a coordinator's brief. */
export function isAsk(turn: Turn): boolean {
  return turn.kind === "human" || turn.kind === "brief";
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
