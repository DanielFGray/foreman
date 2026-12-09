/**
 * Claude Code transcripts: `~/.claude/projects/<slug>/<uuid>.jsonl`.
 *
 * Every record carries `type`, and only `user` and `assistant` hold the
 * conversation. The file also records attachments, file-history snapshots,
 * mode switches and cost state — several times the size of the turns themselves
 * — so the adapter keeps two record types and counts the rest as dropped.
 */
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  claudeRoot,
  headText,
  mtime,
  newestFirst,
  parseJson,
  readLines,
  str,
  tailText,
} from "./io";
import { classifyUser } from "./speech";
import {
  Tally,
  ToolPairing,
  type Digest,
  type Found,
  type LoadOptions,
  type Source,
  type Turn,
} from "./types";

/** Claude names a project folder after its cwd, every non-alphanumeric character a dash. */
export const projectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, "-");

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function foundAt(path: string): Found {
  // A Claude session keeps its title and cwd inside the transcript, so read
  // only the head rather than a file that may be tens of megabytes.
  const head = headText(path);
  const stamp = firstMatch(head, /"timestamp":"([^"]*)"/);
  return {
    source: "claude",
    id: basename(path, ".jsonl"),
    paths: [path],
    title: lastTitle(head) ?? lastTitle(tailText(path)),
    cwd: firstMatch(head, /"cwd":"([^"]*)"/),
    updated: mtime(path),
    startedAt: stamp === null ? null : Date.parse(stamp) || null,
  };
}

const dropped = (type: string): boolean => type !== "user" && type !== "assistant";

export const claude: Source = {
  name: "claude",

  locate(query: string): Found[] {
    const root = join(claudeRoot(), "projects");
    const found: Found[] = [];
    // One level only: a transcript is `<slug>/<id>.jsonl`; deeper files are
    // subagent and tool-result output, not sessions.
    for (const slug of listDir(root)) {
      for (const name of listDir(join(root, slug))) {
        if (!name.endsWith(".jsonl") || !name.startsWith(query)) continue;
        found.push(foundAt(join(root, slug, name)));
      }
    }
    return newestFirst(found);
  },

  inDirectory(cwd: string, sinceMs: number): Found[] {
    const dir = join(claudeRoot(), "projects", projectSlug(cwd));
    const found = listDir(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(dir, name))
      // A session that began after `sinceMs` was written after it, so older
      // files are skipped without reading them.
      .filter((path) => (mtime(path) ?? 0) >= sinceMs)
      .map(foundAt)
      // The slug is lossy (`/a.b` and `/a-b` share one), so the cwd is checked.
      .filter((one) => one.cwd === cwd);
    return newestFirst(found);
  },

  recent(limit: number): Found[] {
    return this.locate("").slice(0, limit);
  },

  async load(found: Found, options: LoadOptions): Promise<Digest> {
    const tally = new Tally();
    const turns: Turn[] = [];
    const pairing = new ToolPairing(turns);
    let title: string | null = null;
    let cwd: string | null = null;
    let started: string | null = null;
    let version: string | null = null;

    for await (const line of readLines(found.paths[0], options.tailBytes)) {
      if (line.trim() === "") continue;
      const record = parseJson(line) as Record<string, unknown> | null;
      if (record === null) {
        tally.drop("malformed", line.length);
        continue;
      }

      cwd ??= typeof record.cwd === "string" ? record.cwd : null;
      version ??= typeof record.version === "string" ? record.version : null;
      started ??= typeof record.timestamp === "string" ? record.timestamp : null;

      const type = typeof record.type === "string" ? record.type : "unknown";

      if (type === "ai-title") {
        // The session's own title, rewritten as the conversation develops; last wins.
        title = typeof record.aiTitle === "string" ? record.aiTitle : title;
        continue;
      }

      if (dropped(type)) {
        tally.drop(type, line.length);
        continue;
      }

      const message = (record.message ?? {}) as Record<string, unknown>;
      if (type === "user") {
        readUser(message.content, line.length, tally, pairing, turns, record.isMeta === true);
      } else readAssistant(message.content, line.length, tally, pairing, turns, options);
    }

    return {
      source: "claude",
      id: found.id,
      title,
      cwd,
      started,
      version,
      turns,
      dropped: tally.drops,
    };
  },
};

/** A user record is either a real turn (string, or text blocks) or a tool result carrier. */ function readUser(
  content: unknown,
  bytes: number,
  tally: Tally,
  pairing: ToolPairing,
  turns: Turn[],
  meta: boolean,
): void {
  if (typeof content === "string") {
    pushUser(turns, tally, content, bytes, meta);
    return;
  }
  if (!Array.isArray(content)) {
    tally.drop("user-empty", bytes);
    return;
  }

  const texts: string[] = [];
  let results = 0;
  let unknown = 0;

  for (const element of content) {
    const block = element as Record<string, unknown>;
    switch (block.type) {
      case "text":
        texts.push(str(block.text, ""));
        break;
      case "image":
        texts.push("[image]");
        break;
      case "tool_result": {
        results += 1;
        const id = str(block.tool_use_id, "");
        // Claude records failure explicitly, which is the one output worth keeping whole.
        if (!pairing.result(id, resultText(block.content), block.is_error === true)) unknown += 1;
        break;
      }
      default:
        unknown += 1;
    }
  }

  if (texts.length > 0) pushUser(turns, tally, texts.join("\n\n"), bytes, meta);
  // A record that is only tool results was consumed into its call, so nothing is lost.
  if (texts.length === 0 && results === 0) tally.drop(`user:${unknown} unreadable`, bytes);
}

/** A `user` record is the person, a coordinator, a compaction, or the CLI's furniture. */
function pushUser(turns: Turn[], tally: Tally, text: string, bytes: number, meta: boolean): void {
  const said = classifyUser("claude", text, { meta });
  if (said === null) {
    tally.drop("harness", bytes);
    return;
  }
  turns.push({ kind: said.kind, text: said.text });
}

function readAssistant(
  content: unknown,
  bytes: number,
  tally: Tally,
  pairing: ToolPairing,
  turns: Turn[],
  options: LoadOptions,
): void {
  if (typeof content === "string") {
    turns.push({ kind: "assistant", text: content });
    return;
  }
  if (!Array.isArray(content)) {
    tally.drop("assistant-empty", bytes);
    return;
  }

  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    turns.push({ kind: "assistant", text: buffer.join("\n\n") });
    buffer = [];
  };

  for (const element of content) {
    const block = element as Record<string, unknown>;
    switch (block.type) {
      case "text":
        buffer.push(str(block.text, ""));
        break;
      case "tool_use":
        // The call happened after the prose that precedes it, so flush first.
        flush();
        pairing.call(str(block.id, ""), str(block.name, "tool"), JSON.stringify(block.input ?? {}));
        break;
      case "thinking":
      case "redacted_thinking": {
        // The reasoning is the largest class in the file, and the least useful
        // to a reader who is picking the work back up.
        const thinking = str(block.thinking, "");
        if (options.reasoning) {
          flush();
          turns.push({ kind: "reasoning", text: thinking });
        } else {
          tally.drop("thinking", thinking.length);
        }
        break;
      }
      default:
        tally.drop(`assistant:${str(block.type, "unknown")}`, 0);
    }
  }
  flush();
}

/** A tool result's content is a string, or text blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((element) => {
        const block = element as Record<string, unknown>;
        return block.type === "text" ? str(block.text, "") : `[${str(block.type)}]`;
      })
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

/** The session's title, as recorded in the head of the transcript; last one wins. */
function lastTitle(head: string): string | null {
  let title: string | null = null;
  for (const line of head.split("\n")) {
    if (!line.includes('"ai-title"')) continue;
    const record = parseJson(line) as Record<string, unknown> | null;
    if (record !== null && typeof record.aiTitle === "string") title = record.aiTitle;
  }
  return title;
}

function firstMatch(head: string, pattern: RegExp): string | null {
  const match = pattern.exec(head);
  return match?.[1] ?? null;
}
