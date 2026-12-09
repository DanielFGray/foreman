/**
 * The last turns of the agent in an hc terminal, read from the session history
 * its harness keeps (the `sessions` package).
 *
 * The terminal says which program runs in it, how it was launched, where, and
 * since when. That finds the session (`locateSession`): its id from the launch
 * line when it names one, else the harness's newest session in that folder
 * begun after the terminal was created. A terminal that runs no known harness,
 * or whose session cannot be told, has no history.
 */
import { Effect } from "effect";
import { lastTurns, locateSession, type Launch } from "sessions";
import { type AgentHistoryView } from "./agent-history-view.ts";
import { readTerminal, type HandTerminal } from "./runs-record.ts";

/** What a terminal reports about the agent in it, in the shape the finder reads. */
export const launchOf = (terminal: HandTerminal): Launch => ({
  app: terminal.status?.app ?? null,
  argv: terminal.foreground?.argv ?? [],
  cwd: terminal.foreground?.cwd ?? terminal.cwd ?? "",
  createdMs: terminal.created_ms,
});

/**
 * The agent's history, or null when the terminal is gone, runs no known
 * harness, or has no session that can be told from the others. A history that
 * cannot be read is also null, logged: the caller shows the screen instead.
 */
export const agentHistory = (options: { readonly terminal: string; readonly turns: number }) =>
  readTerminal(options.terminal).pipe(
    Effect.flatMap((terminal) =>
      Effect.tryPromise(async (): Promise<AgentHistoryView | null> => {
        const found = locateSession(launchOf(terminal));
        if (found === null) return null;
        const turns = await lastTurns(found, options.turns);
        return { source: found.source, sessionId: found.id, turns };
      }),
    ),
    Effect.catch((error) =>
      Effect.logWarning(`agent history of ${options.terminal}: ${String(error)}`).pipe(
        Effect.as(null),
      ),
    ),
  );
