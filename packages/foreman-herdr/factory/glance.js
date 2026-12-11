// Shapes an agent's last turns (the `AgentHistory` call) into the few lines a
// hover shows, and decides when a terminal's history is asked for again.

const LABELS = { ask: "asked", report: "reported", note: "note" };

/** How many turns a hover asks for. */
export const GLANCE_TURNS = 4;

/** A terminal's history is asked for again after this long. */
export const HISTORY_REFRESH_MS = 4000;

/** The turns as one line each, labelled, each cut to `width` characters. */
export const turnLines = (turns, width = 100) =>
  turns
    .map((turn) => {
      const label = `${LABELS[turn.kind] ?? turn.kind}: `;
      const text = turn.text.replace(/\s+/g, " ").trim();
      const room = Math.max(1, width - label.length);
      return `${label}${text.length > room ? `${text.slice(0, room - 1)}…` : text}`;
    })
    .join("\n");

/**
 * What a hover shows: the agent's last turns when its history has any, else the
 * screen lines (while the call is pending, and when it found no session).
 */
export const glanceText = (history, screen) =>
  history != null && history.turns.length > 0 ? turnLines(history.turns) : screen;

/**
 * Whether a terminal's history should be asked for now: never asked, or asked
 * longer ago than the refresh and not still in flight. `entry` is
 * `{ at, pending }` or undefined.
 */
export const shouldAskHistory = (entry, now, refreshMs = HISTORY_REFRESH_MS) =>
  entry === undefined || (!entry.pending && now - entry.at >= refreshMs);
