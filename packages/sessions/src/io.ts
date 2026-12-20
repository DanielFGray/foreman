/** Mechanics shared by the source adapters: where transcripts live, and how to read them. */
import {
  createReadStream,
  existsSync,
  openSync,
  closeSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Found } from "./types";

/** Each tool honours its own config override; these are the three real ones. */
export const claudeRoot = (): string => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

export const codexRoot = (): string => process.env.CODEX_HOME ?? join(homedir(), ".codex");

export const cursorRoot = (): string => process.env.CURSOR_HOME ?? join(homedir(), ".cursor");

export const antigravityRoot = (): string =>
  process.env.ANTIGRAVITY_CLI_HOME ?? join(homedir(), ".gemini", "antigravity-cli");

export const opencodeDb = (): string => {
  const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  return join(data, "opencode", "opencode.db");
};

/**
 * Read line by line (or only the last `tailBytes`). A codex rollout can reach tens of megabytes, and only the
 * parsed records are wanted, so never hold the whole file.
 */
export async function* readLines(path: string, tailBytes?: number): AsyncGenerator<string> {
  // With `tailBytes`, start that far from the end. The first line is then
  // probably cut in half, so it is skipped.
  const start = tailBytes === undefined ? 0 : Math.max(0, statSync(path).size - tailBytes);
  const rl = createInterface({ input: createReadStream(path, { start }), crlfDelay: Infinity });
  let first = true;
  try {
    for await (const line of rl) {
      if (first && start > 0) {
        first = false;
        continue;
      }
      first = false;
      yield line;
    }
  } finally {
    rl.close();
  }
}

/** Every file under `root` whose name ends with `suffix`. Missing root yields none. */
export function* walkFiles(root: string, suffix: string): Generator<string> {
  if (!existsSync(root)) return;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.name.endsWith(suffix)) yield path;
    }
  }
}

/** Parse JSON, or return null rather than throw on a truncated final line. */
export function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** The head of a file, so a listing can name a session without reading it whole. */
export function headText(path: string, bytes = 65536): string {
  return readAt(path, 0, bytes);
}

/** The tail of a file, for a record a source rewrites near the end. */
export function tailText(path: string, bytes = 65536): string {
  try {
    const size = statSync(path).size;
    return readAt(path, Math.max(0, size - bytes), bytes);
  } catch {
    return "";
  }
}

/**
 * The first line, however long it is. A codex `session_meta` line carries
 * account ids and can exceed one read, so grow the window until a newline
 * appears rather than guessing a size.
 */
export function headLine(path: string, cap = 1 << 20): string {
  const chunk = Buffer.alloc(65536);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < cap) {
      const read = readSync(fd, chunk, 0, chunk.length, offset);
      if (read <= 0) break;
      const newline = chunk.subarray(0, read).indexOf(10);
      if (newline !== -1) {
        parts.push(Buffer.from(chunk.subarray(0, newline)));
        break;
      }
      parts.push(Buffer.from(chunk.subarray(0, read)));
      offset += read;
    }
    return Buffer.concat(parts).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function readAt(path: string, start: number, bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const read = readSync(fd, buffer, 0, bytes, start);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

export function newestFirst(found: Found[]): Found[] {
  return found.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
}

/**
 * True when a session's working directory is the given directory or below it.
 *
 * The boundary is the point: a bare prefix test also matches a sibling whose
 * name merely starts the same way, so `/work/quill` would fold in the separate
 * checkout `/work/quill-recursion`. `scopeView` in sessions/view.ts writes the
 * same rule in SQL.
 */
export function isUnder(cwd: string | null, root: string): boolean {
  if (cwd === null) return false;
  const base = root.replace(/\/+$/, "");
  if (base === "") return cwd.startsWith("/");
  return cwd === base || cwd.startsWith(`${base}/`);
}

/** Human-readable size, for the report a reader skims before opening the digest. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** A record field as text: a string or number as itself, anything else as `fallback`. */
export function str(value: unknown, fallback = ""): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}
