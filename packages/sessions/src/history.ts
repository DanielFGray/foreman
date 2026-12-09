/**
 * What a reader of one session wants from its last turns: what was asked, what
 * was reported, and the one-line notes between. Tool calls and reasoning are
 * left out.
 */
import { statSync } from "node:fs";
import { isAsk } from "./speech";
import type { Found, Turn } from "./types";
import { load } from "./registry";

export type HistoryKind = "ask" | "report" | "note";

export interface HistoryTurn {
  readonly kind: HistoryKind;
  readonly text: string;
}

/** A turn is cut to this many characters, so one long report cannot fill a reply. */
const MAX_TURN_CHARS = 1200;

/**
 * The last `count` turns worth showing, oldest first.
 *
 * A report spans more than one line; a note is one line (the rule the pick-up
 * digest uses). A request is the person's words or a coordinator's brief.
 */
export function shapeTurns(turns: readonly Turn[], count: number): HistoryTurn[] {
  const shaped: HistoryTurn[] = [];
  for (const turn of turns) {
    if (turn.kind === "tool" || turn.kind === "reasoning" || turn.kind === "summary") continue;
    const text = turn.text.trim();
    if (text === "") continue;
    const kind: HistoryKind = isAsk(turn) ? "ask" : text.includes("\n") ? "report" : "note";
    shaped.push({ kind, text: cut(text) });
  }
  return shaped.slice(-count);
}

const cut = (text: string): string =>
  text.length <= MAX_TURN_CHARS ? text : `${text.slice(0, MAX_TURN_CHARS - 1)}…`;

/** Tail sizes tried in turn: most sessions end in a few turns, a long tool result needs more. */
const TAILS = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024] as const;

const cache = new Map<string, { updated: number | null; turns: HistoryTurn[] }>();

/**
 * The last `count` turns of a session, reading only the end of its transcript:
 * the tail grows until it holds enough turns or the whole file. Cached by the
 * transcript's path and last write, so a session nobody is typing into is read
 * once.
 */
export async function lastTurns(found: Found, count: number): Promise<HistoryTurn[]> {
  const key = `${found.paths.join("\n")}\n${count}`;
  const hit = cache.get(key);
  if (hit !== undefined && hit.updated === found.updated) return hit.turns;

  const lastPath = found.paths[found.paths.length - 1] as string;
  const size = found.source === "opencode" ? 0 : sizeOf(lastPath);
  let turns: HistoryTurn[] = [];
  for (const tailBytes of TAILS) {
    const digest = await load(found, { reasoning: false, tailBytes });
    turns = shapeTurns(digest.turns, count);
    if (turns.length >= count || size <= tailBytes) break;
  }
  cache.set(key, { updated: found.updated, turns });
  return turns;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
