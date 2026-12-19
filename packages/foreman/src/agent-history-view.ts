/**
 * An agent's last turns as a front end draws them: what was asked, what was
 * reported and the one-line notes between. Schemas only, with no I/O, so a
 * page or a mod can read them; `agent-history.ts` builds the value.
 */
import { Schema as S } from "effect";

export const AGENT_TURN_KINDS = ["ask", "report", "note"] as const;

export const AgentTurn = S.Struct({
  kind: S.Literals(AGENT_TURN_KINDS),
  text: S.String,
});

/** The session a terminal's agent is in, and its last turns, oldest first. */
export const AgentHistoryView = S.Struct({
  source: S.Literals(["antigravity", "claude", "codex", "cursor", "opencode"]),
  sessionId: S.String,
  turns: S.Array(AgentTurn),
});
export type AgentHistoryView = typeof AgentHistoryView.Type;

/** How many turns a call returns when the caller names none. */
export const DEFAULT_HISTORY_TURNS = 4;
