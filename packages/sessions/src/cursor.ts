/**
 * Cursor transcripts: `~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`.
 *
 * Cursor also keeps a `store.db` per conversation under `~/.cursor/chats/`, but
 * its conversation graph is encrypted and content-addressed. The JSONL mirror
 * beside the project is plain text and is the source here.
 *
 * Each line is an Anthropic-shaped message: `{role, message:{content}}`, with
 * text and `tool_use` blocks. There are no tool results and no timestamps, so
 * the metadata comes from the matching `~/.cursor/chats/<hash>/<id>/meta.json`,
 * which carries the title, the working directory and both timestamps.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cursorRoot, mtime, newestFirst, parseJson, readLines, str } from "./io";
import { classifyUser } from "./speech";
import { Tally, type Digest, type Found, type LoadOptions, type Source, type Turn } from "./types";

interface ChatMeta {
  title?: string;
  cwd?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export const cursor: Source = {
  name: "cursor",

  locate(query: string): Found[] {
    const found: Found[] = [];
    const meta = chatMeta();
    for (const [id, path] of transcripts()) {
      if (!id.startsWith(query)) continue;
      const chat = meta.get(id);
      found.push({
        source: "cursor",
        id,
        paths: [path],
        title: chat?.title ?? null,
        cwd: chat?.cwd ?? null,
        updated: chat?.updatedAtMs ?? mtime(path),
        startedAt: chat?.createdAtMs ?? null,
      });
    }
    return newestFirst(found);
  },

  inDirectory(cwd: string): Found[] {
    return this.locate("").filter((one) => one.cwd === cwd);
  },

  recent(limit: number): Found[] {
    return this.locate("").slice(0, limit);
  },

  async load(found: Found, options: LoadOptions): Promise<Digest> {
    const tally = new Tally();
    const turns: Turn[] = [];

    for await (const line of readLines(found.paths[0], options.tailBytes)) {
      if (line.trim() === "") continue;
      const record = parseJson(line) as Record<string, unknown> | null;
      if (record === null) {
        tally.drop("malformed", line.length);
        continue;
      }
      const role = typeof record.role === "string" ? record.role : "";
      if (role !== "user" && role !== "assistant") {
        // `turn_ended` and anything else is bookkeeping, not conversation.
        tally.drop(typeof record.type === "string" ? record.type : "unknown", line.length);
        continue;
      }
      readBlocks(record.message, line.length, tally, turns, role);
    }

    const chat = chatMeta().get(found.id);
    return {
      source: "cursor",
      id: found.id,
      title: found.title ?? chat?.title ?? null,
      cwd: found.cwd ?? chat?.cwd ?? null,
      started: chat?.createdAtMs === undefined ? null : new Date(chat.createdAtMs).toISOString(),
      version: null,
      turns,
      dropped: tally.drops,
    };
  },
};

function readBlocks(
  message: unknown,
  bytes: number,
  tally: Tally,
  turns: Turn[],
  role: string,
): void {
  const content = (message as Record<string, unknown> | null)?.content;
  const isUser = role === "user";

  // Cursor wraps a person's message in tags, and writes its own context and
  // skill replays into the same role, so the text is classified before it lands.
  const say = (text: string): void => {
    if (!isUser) {
      turns.push({ kind: "assistant", text });
      return;
    }
    const said = classifyUser("cursor", text);
    if (said === null) {
      tally.drop("harness", text.length);
      return;
    }
    turns.push({ kind: said.kind, text: said.text });
  };

  if (typeof content === "string") {
    say(content);
    return;
  }
  if (!Array.isArray(content)) {
    tally.drop(`${role}-empty`, bytes);
    return;
  }

  const buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    say(buffer.join("\n\n"));
    buffer.length = 0;
  };

  for (const element of content) {
    const block = element as Record<string, unknown>;
    switch (block.type) {
      case "text":
        buffer.push(str(block.text, ""));
        break;
      case "tool_use":
        // A tool turn keeps the call so `--full` can show it. Cursor records no
        // result and no call id, so there is nothing to pair it with. Flush
        // first: the call happened after the prose that precedes it.
        flush();
        turns.push({
          kind: "tool",
          name: str(block.name, "tool"),
          input: JSON.stringify(block.input ?? {}),
          output: "",
        });
        break;
      default:
        tally.drop(`${role}:${str(block.type, "unknown")}`, 0);
    }
  }
  flush();
}

/** Every transcript mirror on disk, as (conversation id, path). */
function transcripts(): Map<string, string> {
  const found = new Map<string, string>();
  const root = join(cursorRoot(), "projects");
  if (!existsSync(root)) return found;
  for (const slug of readdirSync(root)) {
    const dir = join(root, slug, "agent-transcripts");
    if (!existsSync(dir)) continue;
    for (const id of readdirSync(dir)) {
      const path = join(dir, id, `${id}.jsonl`);
      if (existsSync(path)) found.set(id, path);
    }
  }
  return found;
}

let chatCache: { root: string; at: number; meta: Map<string, ChatMeta> } | null = null;

/** A long-lived server must see new chats, so the cache lives a few seconds only. */
const CHAT_CACHE_MS = 5000;

/**
 * The chat directory holds the conversation's title, cwd and timestamps. Cached
 * per root: the cache is keyed by the directory it was built from, so a changed
 * root rebuilds rather than answering from another one.
 */
function chatMeta(): Map<string, ChatMeta> {
  const root = join(cursorRoot(), "chats");
  if (chatCache !== null && chatCache.root === root && Date.now() - chatCache.at < CHAT_CACHE_MS) {
    return chatCache.meta;
  }

  const found = new Map<string, ChatMeta>();
  chatCache = { root, at: Date.now(), meta: found };
  if (!existsSync(root)) return found;

  for (const bucket of readdirSync(root)) {
    const dir = join(root, bucket);
    if (!isDirectory(dir)) continue;
    for (const id of readdirSync(dir)) {
      const file = join(dir, id, "meta.json");
      if (!existsSync(file)) continue;
      const parsed = parseJson(readFileSync(file, "utf8")) as ChatMeta | null;
      if (parsed !== null) found.set(id, parsed);
    }
  }
  return found;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
