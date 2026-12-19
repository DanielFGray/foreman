/** Which source owns an id, and how to read it once found. */
import { antigravity } from "./antigravity";
import { claude } from "./claude";
import { codex } from "./codex";
import { cursor } from "./cursor";
import { opencode } from "./opencode";
import { chooseSession, continuesLast, harnessOf, sessionIdFromArgv, type Launch } from "./find";
import type { Found, LoadOptions, Source, SourceName } from "./types";

const sources: Record<SourceName, Source> = { antigravity, claude, codex, cursor, opencode };

/**
 * opencode ids carry a `ses_` prefix, so the source needs no scan. The other
 * three key sessions by a bare uuid, so a bare uuid is looked for in all of
 * them — and may match more than once.
 */
const OPENCODE_PREFIX = "ses_";

export function isSourceName(value: string): value is SourceName {
  return (
    value === "antigravity" ||
    value === "claude" ||
    value === "codex" ||
    value === "cursor" ||
    value === "opencode"
  );
}

export function resolve(query: string, only?: SourceName): Found[] {
  if (only !== undefined) return sources[only].locate(query);
  if (query.startsWith(OPENCODE_PREFIX)) return opencode.locate(query);
  return [
    ...antigravity.locate(query),
    ...claude.locate(query),
    ...codex.locate(query),
    ...cursor.locate(query),
  ];
}

export function load(found: Found, options: LoadOptions) {
  return sources[found.source].load(found, options);
}

/**
 * The session an agent's terminal is in, or null when none can be told.
 *
 * With an id on the launch line the answer is that session. Without one, it is
 * the newest session of the harness in the terminal's folder that began after
 * the terminal was created (`chooseSession`). A launch that continues the last
 * session began before the terminal, so for it any start counts.
 */
export function locateSession(launch: Launch): Found | null {
  const harness = harnessOf(launch);
  if (harness === null) return null;
  const id = sessionIdFromArgv(launch.argv);
  if (id !== null) {
    const matches = sources[harness].locate(id);
    return matches.find((one) => one.id === id) ?? matches[0] ?? null;
  }
  const since = continuesLast(launch.argv) ? 0 : launch.createdMs;
  return chooseSession(sources[harness].inDirectory(launch.cwd, since), launch.cwd, since);
}

/** Newest sessions across every source, for the report that lists what exists. */
export function recent(limit: number): Found[] {
  const all = [
    ...antigravity.recent(limit),
    ...claude.recent(limit),
    ...codex.recent(limit),
    ...cursor.recent(limit),
    ...opencode.recent(limit),
  ];
  return all.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0)).slice(0, limit);
}

export type { Digest, Found, SourceName } from "./types";
