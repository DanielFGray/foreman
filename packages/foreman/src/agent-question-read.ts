/**
 * Reads the question a Claude Code agent waits on from its session transcript
 * (`agent-question.ts` holds the pure parts the UI contract shares).
 */
import { Config, Effect } from "effect";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pendingQuestionOf, projectFolderOf, sessionOf } from "./agent-question.ts";
import { readTerminal } from "./runs-record.ts";

/** How much of a transcript's end is read: lines are large, and the question is the newest. */
const TAIL_BYTES = 2 * 1024 * 1024;

/**
 * The pending question of the Claude Code agent in a terminal, or null: the
 * terminal runs no Claude Code, its transcript is missing, or it asks
 * nothing. A command line with no session id (a fresh `claude`) reads the
 * folder's newest transcript.
 */
export const agentQuestion = (terminal: string) =>
  Effect.gen(function* () {
    const hand = yield* readTerminal(terminal);
    const argv = hand.foreground?.argv ?? [];
    const cwd = hand.foreground?.cwd ?? hand.cwd;
    if (cwd === null || cwd === undefined || !/(^|\/)claude$/.test(argv[0] ?? "")) return null;
    const home = yield* Config.String("HOME");
    const root = process.env["CLAUDE_CONFIG_DIR"] ?? join(home, ".claude");
    const folder = join(root, "projects", projectFolderOf(cwd));
    const session = sessionOf(argv);
    return yield* Effect.tryPromise(async () => {
      const file = session === null ? await newestTranscript(folder) : `${folder}/${session}.jsonl`;
      if (file === null) return null;
      const size = (await stat(file)).size;
      return pendingQuestionOf(
        await Bun.file(file)
          .slice(Math.max(0, size - TAIL_BYTES))
          .text(),
      );
    }).pipe(Effect.orElseSucceed(() => null));
  }).pipe(Effect.orElseSucceed(() => null));

/** The folder's most recently written transcript, or null. */
const newestTranscript = async (folder: string): Promise<string | null> => {
  const names = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
  const times = await Promise.all(
    names.map(async (name) => ({ name, at: (await stat(join(folder, name))).mtimeMs })),
  );
  const newest = times.sort((a, b) => b.at - a.at)[0];
  return newest === undefined ? null : join(folder, newest.name);
};
