/**
 * The one shape every source renders to, so a digest reads the same whichever
 * agent CLI produced the session.
 *
 * A source's whole job is subtraction: read its own record format into these
 * turns, and count what it removed.
 */

/** A tool call and its result. Sources record the two apart; the digest joins them. */
export interface ToolTurn {
  readonly kind: "tool";
  readonly name: string;
  readonly input: string;
  output: string;
  /** Set where the source records it, so a failure keeps more of its output. */
  failed?: boolean;
}

export type Turn =
  | { readonly kind: "human"; readonly text: string }
  /** A coordinator's dispatch to this agent. See `speech.ts` for the rule. */
  | { readonly kind: "brief"; readonly text: string }
  | { readonly kind: "assistant"; readonly text: string }
  | ToolTurn
  /** A compaction summary: the state of play when a session was rewound. */
  | { readonly kind: "summary"; readonly text: string }
  /** The model's own reasoning. Kept only on request: it is the largest class. */
  | { readonly kind: "reasoning"; readonly text: string };

/** Bytes an adapter removed, so the report can say what the digest omits. */
export interface Dropped {
  count: number;
  bytes: number;
}

export type SourceName = "claude" | "codex" | "cursor" | "opencode" | "antigravity";

/** A session that has been located but not read. */
export interface Found {
  readonly source: SourceName;
  readonly id: string;
  /** Transcript files in conversation order, or the source's database file. */
  readonly paths: readonly [string, ...string[]];
  readonly title: string | null;
  readonly cwd: string | null;
  /** Epoch ms of the last write, when the source records one. */
  readonly updated: number | null;
  /** Epoch ms the session began, when the source records one. */
  readonly startedAt: number | null;
}

export interface Digest {
  readonly source: SourceName;
  readonly id: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly started: string | null;
  readonly version: string | null;
  readonly turns: Turn[];
  readonly dropped: Record<string, Dropped>;
}

export interface Source {
  readonly name: SourceName;
  /** Sessions whose id starts with `query`, newest first. */
  locate(query: string): Found[];
  load(found: Found, options: LoadOptions): Promise<Digest>;
  /**
   * Sessions that ran in exactly `cwd` and began at or after `sinceMs`,
   * newest first. Reads only the places such a session can be, not every
   * transcript on the machine.
   */
  inDirectory(cwd: string, sinceMs: number): Found[];
  /** Newest sessions, for the report that lists what is available. */
  recent(limit: number): Found[];
}

export interface LoadOptions {
  /** Keep reasoning blocks, which are dropped by default as the largest class. */
  readonly reasoning: boolean;
  /**
   * Read only the end of the transcript: the last this-many bytes of a file, or
   * the last rows of a database. A transcript can run to tens of megabytes.
   */
  readonly tailBytes?: number;
}

/** Counts what an adapter removes. */
export class Tally {
  readonly drops: Record<string, Dropped> = {};

  drop(what: string, bytes: number): void {
    const seen = this.drops[what] ?? { count: 0, bytes: 0 };
    this.drops[what] = { count: seen.count + 1, bytes: seen.bytes + bytes };
  }
}

/**
 * A tool call and its result arrive in separate records, and a result with no
 * call is evidence too, so unpaired results surface under the call's name.
 */
export class ToolPairing {
  readonly #turns: Turn[];
  readonly #open = new Map<string, ToolTurn>();

  constructor(turns: Turn[]) {
    this.#turns = turns;
  }

  call(callId: string, name: string, input: string): void {
    const turn: ToolTurn = { kind: "tool", name, input, output: "" };
    this.#open.set(callId, turn);
    this.#turns.push(turn);
  }

  /** True when the result found its call. */
  result(callId: string, output: string, failed = false): boolean {
    const turn = this.#open.get(callId);
    if (turn === undefined) return false;
    turn.output = output;
    if (failed) turn.failed = true;
    this.#open.delete(callId);
    return true;
  }
}
