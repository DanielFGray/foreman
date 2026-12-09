/**
 * Codex transcripts: `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`.
 *
 * The first line is `session_meta`; the rest are `response_item` records
 * interleaved with `event_msg` records that mirror them for the TUI. The mirror
 * is the single largest part of the file, so the adapter reads only
 * `response_item` and counts everything else as dropped.
 *
 * `thread_history_1.sqlite` holds a parsed projection of the same sessions, but
 * it is written forward from the migration date and omits the older rollouts, so
 * the rollout file remains the source.
 */
import { basename, join } from "node:path";
import { readFileSync } from "node:fs";
import {
  codexRoot,
  headLine,
  mtime,
  newestFirst,
  parseJson,
  readLines,
  str,
  walkFiles,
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

/** Records whose only purpose is redrawing the TUI, or accounting for tokens. */
const MIRROR = new Set(["event_msg", "token_usage_record", "turn_context", "world_state"]);

export const codex: Source = {
  name: "codex",

  locate(query: string): Found[] {
    return locateThreads(query, () => true);
  },

  inDirectory(cwd: string, sinceMs: number): Found[] {
    // A rollout's filename carries its start in local time; a day of slack
    // either way keeps the filename test from missing one at a zone edge.
    const earliest = new Date(sinceMs - 86_400_000).toISOString().slice(0, 10);
    return locateThreads("", (path) => {
      const day = /^rollout-(\d{4}-\d\d-\d\d)T/.exec(basename(path))?.[1];
      return day === undefined || day >= earliest;
    }).filter((one) => one.cwd === cwd);
  },

  recent(limit: number): Found[] {
    return this.locate("").slice(0, limit);
  },

  async load(found: Found, options: LoadOptions): Promise<Digest> {
    const tally = new Tally();
    const turns: Turn[] = [];
    const pairing = new ToolPairing(turns);
    let title = found.title;
    let cwd = found.cwd;
    let started: string | null = null;
    let version: string | null = null;

    // A tail read wants the end of the thread, which is its last segment.
    const paths = options.tailBytes === undefined ? found.paths : found.paths.slice(-1);
    for (const path of paths) {
      for await (const line of readLines(path, options.tailBytes)) {
        if (line.trim() === "") continue;
        const record = parseJson(line) as Record<string, unknown> | null;
        if (record === null) {
          tally.drop("malformed", line.length);
          continue;
        }
        const type = typeof record.type === "string" ? record.type : "unknown";

        if (type === "session_meta") {
          const meta = (record.payload ?? {}) as Record<string, unknown>;
          cwd ??= typeof meta.cwd === "string" ? meta.cwd : null;
          version ??= typeof meta.cli_version === "string" ? meta.cli_version : null;
          started ??= typeof meta.timestamp === "string" ? meta.timestamp : null;
          continue;
        }

        if (type === "compacted") {
          readCompaction(record.payload, turns, tally);
          continue;
        }

        if (type !== "response_item") {
          tally.drop(MIRROR.has(type) ? type : `record:${type}`, line.length);
          continue;
        }

        const payload = (record.payload ?? {}) as Record<string, unknown>;
        const payloadType = typeof payload.type === "string" ? payload.type : "unknown";

        switch (payloadType) {
          case "message":
            readMessage(payload, line.length, tally, turns);
            break;
          // Both spellings appear in real rollouts: `function_call` in older ones,
          // `custom_tool_call` in current ones.
          case "custom_tool_call":
            pairing.call(
              str(payload.call_id, ""),
              str(payload.name, "tool"),
              asText(payload.input),
            );
            break;
          case "function_call":
            pairing.call(
              str(payload.call_id, ""),
              str(payload.name, "tool"),
              asText(payload.arguments),
            );
            break;
          case "custom_tool_call_output":
          case "function_call_output":
            pairing.result(str(payload.call_id, ""), chunks(payload.output));
            break;
          case "reasoning": {
            // The largest class in the file, and the least useful to a reader who
            // is picking the work back up.
            const text = reasoningText(payload);
            if (options.reasoning) turns.push({ kind: "reasoning", text });
            else tally.drop(payloadType, line.length);
            break;
          }
          default:
            tally.drop(payloadType, line.length);
        }
      }
    }

    return {
      source: "codex",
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

/** Threads whose id (or a segment's file name) starts with `query`, from the rollouts `wanted` admits. */
function locateThreads(query: string, wanted: (path: string) => boolean): Found[] {
  const found: Found[] = [];
  const titles = threadNames();
  for (const [id, segments] of threadSegments(wanted)) {
    const [first, ...rest] = segments;
    if (!id.startsWith(query) && !segments.some(({ path }) => basename(path).includes(query)))
      continue;
    found.push({
      source: "codex",
      id,
      paths: [first.path, ...rest.map((segment) => segment.path)],
      title: titles.get(id) ?? null,
      cwd: first.meta.cwd ?? null,
      updated: latestMtime(segments),
      startedAt: segmentStart(first),
    });
  }
  return newestFirst(found);
}

function readMessage(
  payload: Record<string, unknown>,
  bytes: number,
  tally: Tally,
  turns: Turn[],
): void {
  const role = str(payload.role, "");
  const text = blocks(payload.content);

  if (role === "user") {
    const said = classifyUser("codex", text);
    if (said === null) {
      tally.drop("harness", bytes);
      return;
    }
    turns.push({ kind: said.kind, text: said.text });
    return;
  }
  if (role === "assistant") {
    turns.push({ kind: "assistant", text });
    return;
  }
  tally.drop(`role:${role}`, bytes);
}

/**
 * A compaction rewrites the conversation into a fresh window. The summary is the
 * highest-value content in the file, so it becomes its own turn. The older
 * `compaction` record holds only `encrypted_content`, which is unreadable.
 */
function readCompaction(payload: unknown, turns: Turn[], tally: Tally): void {
  const history = (payload as Record<string, unknown> | null)?.replacement_history;
  if (!Array.isArray(history)) {
    tally.drop("compaction (opaque)", 0);
    return;
  }
  const parts: string[] = [];
  for (const entry of history) {
    const message = entry as Record<string, unknown>;
    const role = str(message.role, "");
    if (role !== "user" && role !== "assistant") continue;
    const text = blocks(message.content);
    const said = classifyUser("codex", text);
    if (said !== null) parts.push(said.text);
  }
  if (parts.length > 0) turns.push({ kind: "summary", text: parts.join("\n\n") });
}

/** A reasoning payload carries its text in either `summary` or `content`, as blocks. */
function reasoningText(payload: Record<string, unknown>): string {
  return blocks(payload.summary ?? payload.content ?? "");
}

/** Message content: separate blocks, so keep them apart. */
function blocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return str(content);
  return content
    .map((element) => elementText(element))
    .filter((text) => text !== "")
    .join("\n\n");
}

/** Tool output: chunks of one stream, so join them back together. */
function chunks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return str(content);
  return content.map((element) => elementText(element)).join("");
}

function elementText(element: unknown): string {
  const block = element as Record<string, unknown>;
  if (typeof block?.text === "string") return block.text;
  if (typeof block?.content === "string") return block.content;
  if (block?.type === undefined) return "";
  return `[${str(block.type)}]`;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  return value === undefined ? "" : JSON.stringify(value);
}

interface Meta {
  id?: string;
  cwd?: string;
  timestamp?: string;
  guardianReview?: boolean;
}

interface Segment {
  path: string;
  meta: Meta;
}

/** Codex stores one thread in one or more timestamped rollout segments. */
function threadSegments(wanted: (path: string) => boolean) {
  const threads = new Map<string, [Segment, ...Segment[]]>();
  for (const path of walkFiles(join(codexRoot(), "sessions"), ".jsonl")) {
    if (!wanted(path)) continue;
    const meta = readMeta(path);
    if (meta === null || meta.guardianReview === true) continue;
    const id = meta.id ?? basename(path, ".jsonl");
    const segments = threads.get(id);
    if (segments === undefined) threads.set(id, [{ path, meta }]);
    else segments.push({ path, meta });
  }
  for (const segments of threads.values()) {
    segments.sort((left, right) => {
      return segmentTime(left).localeCompare(segmentTime(right));
    });
  }
  return threads;
}

function segmentTime(segment: Segment): string {
  if (segment.meta.timestamp !== undefined) return segment.meta.timestamp;
  const filenameTime = /^rollout-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-/.exec(
    basename(segment.path),
  );
  return filenameTime === null
    ? basename(segment.path)
    : `${filenameTime[1]}T${filenameTime[2]}:${filenameTime[3]}:${filenameTime[4]}`;
}

function segmentStart(segment: Segment): number | null {
  const parsed = Date.parse(segmentTime(segment));
  return Number.isNaN(parsed) ? null : parsed;
}

function latestMtime(segments: Segment[]): number | null {
  return segments.reduce<number | null>((latest, segment) => {
    const updated = mtime(segment.path);
    return updated === null ? latest : Math.max(latest ?? updated, updated);
  }, null);
}

/** Read only the first line, which carries the session's identity. */
function readMeta(path: string): Meta | null {
  const record = parseJson(headLine(path)) as Record<string, unknown> | null;
  if (record === null || record.type !== "session_meta") return null;
  const payload = (record.payload ?? {}) as Record<string, unknown>;
  return {
    id: typeof payload.id === "string" ? payload.id : undefined,
    cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
    timestamp: typeof payload.timestamp === "string" ? payload.timestamp : undefined,
    guardianReview: payload.thread_source === "guardian_review",
  };
}

/** `~/.codex/session_index.jsonl` maps a thread id to its name; later entries win. */
function threadNames(): Map<string, string> {
  const names = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(join(codexRoot(), "session_index.jsonl"), "utf8");
  } catch {
    return names;
  }
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    const record = parseJson(line) as Record<string, unknown> | null;
    if (record === null) continue;
    const id = record.id;
    const name = record.thread_name;
    if (typeof id === "string" && typeof name === "string" && name !== "") names.set(id, name);
  }
  return names;
}
