/**
 * opencode sessions live in SQLite: `session_v2` holds the session row, and
 * `session_message` holds one row per turn with its parts inline in
 * `data.content` for an assistant turn and `data.text` for a user turn.
 *
 * The CLI's `session export` is not usable here: it returns every assistant
 * message with empty `text` and no parts. The database is the source.
 */
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { opencodeDb, str } from "./io";
import { classifyUser } from "./speech";
import { Tally, type Digest, type Found, type LoadOptions, type Source, type Turn } from "./types";

/** Message kinds in `session_message.type`. Only these three carry a conversation. */
const KEPT = new Set(["user", "assistant", "compaction"]);

/** Rows a tail read takes; a database has no bytes to count from the end. */
const TAIL_ROWS = 300;

let handle: { path: string; db: Database } | null = null;

/** Open read-only. Another process is writing this database while we read it. */
function db(): Database | null {
  const path = opencodeDb();
  if (handle !== null && handle.path === path) return handle.db;
  handle = null;
  if (!existsSync(path)) return null;
  handle = { path, db: new Database(path, { readonly: true }) };
  return handle.db;
}

interface SessionRow {
  id: string;
  title: string | null;
  directory: string | null;
  version: string | null;
  time_created: number | null;
  time_updated: number | null;
  parent_id: string | null;
}

export const opencode: Source = {
  name: "opencode",

  locate(query: string): Found[] {
    const database = db();
    if (database === null) return [];
    const rows = database
      .query(
        `select id, title, directory, version, time_created, time_updated, parent_id
           from session_v2
          where substr(id, 1, length(?)) = ?
          order by time_updated desc`,
      )
      .all(query, query) as SessionRow[];
    return rows.map(toFound);
  },

  inDirectory(cwd: string, sinceMs: number): Found[] {
    const database = db();
    if (database === null) return [];
    const rows = database
      .query(
        `select id, title, directory, version, time_created, time_updated, parent_id
           from session_v2
          where directory = ? and time_created >= ?
          order by time_updated desc`,
      )
      .all(cwd, sinceMs) as SessionRow[];
    return rows.map(toFound);
  },

  recent(limit: number): Found[] {
    const database = db();
    if (database === null) return [];
    // Top-level sessions only: a subagent's child session is not a starting point.
    const rows = database
      .query(
        `select id, title, directory, version, time_created, time_updated, parent_id
           from session_v2
          where parent_id is null
          order by time_updated desc
          limit ?`,
      )
      .all(limit) as SessionRow[];
    return rows.map(toFound);
  },

  async load(found: Found, options: LoadOptions): Promise<Digest> {
    const database = db();
    const tally = new Tally();
    const turns: Turn[] = [];
    if (database === null) return emptyDigest(found, tally);

    const session = database
      .query(
        `select id, title, directory, version, time_created, time_updated, parent_id
           from session_v2 where id = ?`,
      )
      .get(found.id) as SessionRow | null;

    // A tail read takes the last rows, then puts them back in order.
    const rows = (
      options.tailBytes === undefined
        ? database
            .query("select type, data from session_message where session_id = ? order by seq")
            .all(found.id)
        : database
            .query(
              "select type, data from session_message where session_id = ? order by seq desc limit ?",
            )
            .all(found.id, TAIL_ROWS)
            .reverse()
    ) as { type: string; data: string }[];

    for (const row of rows) {
      if (!KEPT.has(row.type)) {
        tally.drop(row.type, row.data.length);
        continue;
      }
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(row.data) as Record<string, unknown>;
      } catch {
        tally.drop("malformed", row.data.length);
        continue;
      }
      if (row.type === "user") {
        const said = classifyUser("opencode", asText(message.text));
        if (said === null) tally.drop("harness", row.data.length);
        else turns.push({ kind: said.kind, text: said.text });
      } else if (row.type === "compaction") {
        turns.push({ kind: "summary", text: asText(message.summary) });
      } else {
        readAssistant(message.content, row.data.length, tally, turns, options);
      }
    }

    return {
      source: "opencode",
      id: found.id,
      title: session?.title ?? found.title,
      cwd: session?.directory ?? found.cwd,
      started: session?.time_created ? new Date(session.time_created).toISOString() : null,
      version: session?.version ?? null,
      turns,
      dropped: tally.drops,
    };
  },
};

function toFound(row: SessionRow): Found {
  return {
    source: "opencode",
    id: row.id,
    paths: [opencodeDb()],
    title: row.title,
    cwd: row.directory,
    updated: row.time_updated,
    startedAt: row.time_created,
  };
}

function emptyDigest(found: Found, tally: Tally): Digest {
  return {
    source: "opencode",
    id: found.id,
    title: found.title,
    cwd: found.cwd,
    started: null,
    version: null,
    turns: [],
    dropped: tally.drops,
  };
}

/** An assistant turn carries its parts inline: text, reasoning, and tool calls. */
function readAssistant(
  content: unknown,
  bytes: number,
  tally: Tally,
  turns: Turn[],
  options: LoadOptions,
): void {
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
    const part = element as Record<string, unknown>;
    switch (part.type) {
      case "text":
        buffer.push(asText(part.text));
        break;
      case "reasoning":
        // The largest part class, and the least useful to a reader picking work up.
        if (options.reasoning) {
          flush();
          turns.push({ kind: "reasoning", text: asText(part.text) });
        } else {
          tally.drop("reasoning", asText(part.text).length);
        }
        break;
      case "tool": {
        // The call happened after the prose that precedes it, so flush first.
        flush();
        const state = (part.state ?? {}) as Record<string, unknown>;
        turns.push({
          kind: "tool",
          name: asText(part.name ?? part.tool ?? "tool"),
          input: asText(part.input ?? state.input),
          output: asText(state.content ?? state.error ?? ""),
          failed: state.status === "error",
        });
        break;
      }
      default:
        tally.drop(str(part.type, "unknown"), asText(part.text).length);
    }
  }
  flush();
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}
