/**
 * Antigravity CLI (`agy`) transcripts:
 * `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`.
 *
 * Each line is a step record (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`).
 * Conversation metadata (title, workspace URIs, last modified time) lives in
 * `~/.gemini/antigravity-cli/conversation_summaries.db`.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { antigravityRoot, headLine, mtime, newestFirst, parseJson, readLines, str } from "./io";
import { classifyUser } from "./speech";
import {
  Tally,
  type Digest,
  type Found,
  type LoadOptions,
  type Source,
  type ToolTurn,
  type Turn,
} from "./types";

interface SummaryRow {
  conversation_id: string;
  title: string | null;
  last_modified_time: string | null;
  workspace_uris: string | null;
  parent_conversation_id: string | null;
}

interface SummaryMeta {
  readonly title: string | null;
  readonly cwd: string | null;
  readonly updated: number | null;
  readonly parentId: string | null;
}

export const antigravity: Source = {
  name: "antigravity",

  locate(query: string): Found[] {
    const found: Found[] = [];
    const summaries = loadSummaries();
    for (const [id, path] of transcripts()) {
      if (!id.startsWith(query)) continue;
      found.push(toFound(id, path, summaries.get(id)));
    }
    return newestFirst(found);
  },

  inDirectory(cwd: string, sinceMs: number): Found[] {
    return this.locate("").filter(
      (one) => one.cwd === cwd && one.startedAt !== null && one.startedAt >= sinceMs,
    );
  },

  recent(limit: number): Found[] {
    const summaries = loadSummaries();
    const found: Found[] = [];
    for (const [id, path] of transcripts()) {
      const meta = summaries.get(id);
      if (meta?.parentId) continue;
      found.push(toFound(id, path, meta));
    }
    return newestFirst(found).slice(0, limit);
  },

  async load(found: Found, options: LoadOptions): Promise<Digest> {
    const tally = new Tally();
    const turns: Turn[] = [];
    const pendingTools: ToolTurn[] = [];
    let started: string | null = null;

    for await (const line of readLines(found.paths[0], options.tailBytes)) {
      if (line.trim() === "") continue;
      const record = parseJson(line) as Record<string, unknown> | null;
      if (record === null) {
        tally.drop("malformed", line.length);
        continue;
      }
      if (started === null && typeof record.created_at === "string") {
        started = record.created_at;
      }
      const type = typeof record.type === "string" ? record.type : "";
      switch (type) {
        case "USER_INPUT": {
          pendingTools.length = 0;
          const raw = typeof record.content === "string" ? record.content : "";
          const said = classifyUser("antigravity", raw);
          if (said === null) tally.drop("harness", raw.length);
          else turns.push({ kind: said.kind, text: said.text });
          break;
        }
        case "PLANNER_RESPONSE": {
          pendingTools.length = 0;
          const thinking = typeof record.thinking === "string" ? record.thinking.trim() : "";
          if (thinking !== "") {
            if (options.reasoning) turns.push({ kind: "reasoning", text: thinking });
            else tally.drop("reasoning", thinking.length);
          }
          const text = typeof record.content === "string" ? record.content.trim() : "";
          if (text !== "") turns.push({ kind: "assistant", text });
          if (Array.isArray(record.tool_calls)) {
            for (const entry of record.tool_calls) {
              const call = entry as Record<string, unknown> | null;
              const turn: ToolTurn = {
                kind: "tool",
                name: str(call?.name, "tool"),
                input: JSON.stringify(call?.args ?? {}),
                output: "",
              };
              turns.push(turn);
              pendingTools.push(turn);
            }
          }
          break;
        }
        case "GENERIC": {
          const next = pendingTools.shift();
          const content = typeof record.content === "string" ? record.content : "";
          if (next !== undefined) {
            next.output = content;
            if (typeof record.exit_code === "number" && record.exit_code !== 0) {
              next.failed = true;
            }
          } else {
            tally.drop("generic", line.length);
          }
          break;
        }
        default:
          tally.drop(type === "" ? "unknown" : type, line.length);
      }
    }

    const meta = loadSummaries().get(found.id);
    return {
      source: "antigravity",
      id: found.id,
      title: found.title ?? meta?.title ?? null,
      cwd: found.cwd ?? meta?.cwd ?? null,
      started:
        started ?? (found.startedAt === null ? null : new Date(found.startedAt).toISOString()),
      version: null,
      turns,
      dropped: tally.drops,
    };
  },
};

function toFound(id: string, path: string, meta: SummaryMeta | undefined): Found {
  return {
    source: "antigravity",
    id,
    paths: [path],
    title: meta?.title ?? null,
    cwd: meta?.cwd ?? null,
    updated: meta?.updated ?? mtime(path),
    startedAt: firstStepMs(path),
  };
}

/** Every transcript JSONL under `<root>/brain/<id>/.system_generated/logs/`. */
function transcripts(): Map<string, string> {
  const found = new Map<string, string>();
  const brain = join(antigravityRoot(), "brain");
  if (!existsSync(brain)) return found;
  for (const id of readdirSync(brain)) {
    const path = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    if (existsSync(path)) found.set(id, path);
  }
  return found;
}

function firstStepMs(path: string): number | null {
  const first = parseJson(headLine(path)) as Record<string, unknown> | null;
  const created = typeof first?.created_at === "string" ? parseTimestamp(first.created_at) : null;
  if (created !== null) return created;
  try {
    const stat = statSync(path);
    return stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
  } catch {
    return null;
  }
}

/** Parses ISO timestamps and SQLite's `YYYY-MM-DD HH:MM:SS.nnnnnn+00:00` format. */
function parseTimestamp(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const normalized = value.trim().replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function firstWorkspacePath(urisJson: string | null): string | null {
  if (urisJson === null || urisJson.trim() === "") return null;
  const parsed = parseJson(urisJson);
  if (!Array.isArray(parsed)) return null;
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry === "") continue;
    if (entry.startsWith("file://")) {
      try {
        return fileURLToPath(entry);
      } catch {
        continue;
      }
    }
    return entry;
  }
  return null;
}

function loadSummaries(): Map<string, SummaryMeta> {
  const found = new Map<string, SummaryMeta>();
  const dbPath = join(antigravityRoot(), "conversation_summaries.db");
  if (!existsSync(dbPath)) return found;
  let database: Database | null = null;
  try {
    database = new Database(dbPath, { readonly: true });
    const rows = database
      .query(
        `select conversation_id, title, last_modified_time, workspace_uris, parent_conversation_id
           from conversation_summaries`,
      )
      .all() as SummaryRow[];
    for (const row of rows) {
      const title = row.title?.trim() ?? "";
      const parentId = row.parent_conversation_id?.trim() ?? "";
      found.set(row.conversation_id, {
        title: title === "" ? null : title,
        cwd: firstWorkspacePath(row.workspace_uris),
        updated: parseTimestamp(row.last_modified_time),
        parentId: parentId === "" ? null : parentId,
      });
    }
  } catch {
    return found;
  } finally {
    database?.close();
  }
  return found;
}
