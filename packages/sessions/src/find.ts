/**
 * Which session a running agent is in, from what its terminal shows: the
 * harness's name, its launch argv, the folder it runs in and when the terminal
 * was created.
 */
import { basename } from "node:path";
import type { Found, SourceName } from "./types";

/** What a terminal tells about the agent in it. */
export interface Launch {
  /** The multiplexer's name for the program (`claude-code`, `codex`), when it has one. */
  readonly app: string | null;
  readonly argv: readonly string[];
  readonly cwd: string;
  /** When the terminal was created, epoch ms. */
  readonly createdMs: number;
}

const APPS: Record<string, SourceName> = {
  "claude-code": "claude",
  claude: "claude",
  codex: "codex",
  "cursor-agent": "cursor",
  cursor: "cursor",
  opencode: "opencode",
  antigravity: "antigravity",
  agy: "antigravity",
};

/** The harness a terminal runs: its app name, else the program in its argv. */
export function harnessOf(launch: Pick<Launch, "app" | "argv">): SourceName | null {
  const named = launch.app === null ? undefined : APPS[launch.app];
  if (named !== undefined) return named;
  const program = launch.argv[0];
  return program === undefined ? null : (APPS[basename(program)] ?? null);
}

const SESSION_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ses_\w+)$/i;
const ID_FLAGS = new Set(["--resume", "-r", "--conversation", "--session-id", "--session", "-s"]);

/**
 * The session id the launch line names: the value of `--resume`,
 * `--session-id` or `--session` (also as `--flag=value`), or the id after a
 * `resume` subcommand (`codex resume <id>`). A value that is not an id, such as
 * a search term for `--resume`, names nothing.
 */
export function sessionIdFromArgv(argv: readonly string[]): string | null {
  for (const [index, arg] of argv.entries()) {
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value =
      eq !== -1
        ? ID_FLAGS.has(flag)
          ? arg.slice(eq + 1)
          : undefined
        : ID_FLAGS.has(arg) || arg === "resume"
          ? argv[index + 1]
          : undefined;
    if (value !== undefined && SESSION_ID.test(value)) return value;
  }
  return null;
}

/** Whether the launch asks to continue the folder's last session, which began before the terminal did. */
export const continuesLast = (argv: readonly string[]): boolean =>
  argv.includes("--continue") || argv.includes("-c");

/**
 * The newest session in the terminal's folder that began at or after the
 * terminal was created. Several agents share one checkout, so the newest in
 * the folder alone can be another terminal's agent; a session older than the
 * terminal cannot be its own.
 */
export function chooseSession(
  candidates: readonly Found[],
  cwd: string,
  sinceMs: number,
): Found | null {
  const mine = candidates.filter(
    (one) => one.cwd === cwd && one.startedAt !== null && one.startedAt >= sinceMs,
  );
  return mine.reduce<Found | null>(
    (best, one) => (best === null || (one.updated ?? 0) > (best.updated ?? 0) ? one : best),
    null,
  );
}
