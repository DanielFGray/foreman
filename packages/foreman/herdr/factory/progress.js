// What an agent is doing now and how far along its step is: pure rules for
// the floor's chips and task tokens, so `bun test` runs them.

// Past runs of a step needed before the floor trusts its median as an estimate.
export const MIN_RUNS = 3;

// The words an agent's title says, without the spinner glyph or program name
// the agent puts around them. Claude Code and Codex title a pane with a
// spinner or status glyph then the task ("⠋ Fix the login bug"), an idle one
// with the program name alone ("✳ Claude Code"). Empty when nothing is left
// but the program name.
const PROGRAMS = ["claude code", "claude", "codex", "opencode", "pi", "cursor", "gemini", "amp"];
const SEPARATOR = String.raw`\s*[-:|·•–—]\s+`;
// Braille spinners, dingbats, geometric shapes and dots that lead a title.
const LEADING = /^[\s⠀-⣿✀-➿⬀-⯿■-◿•·*]+/u;

// Each program's name as a title prefix and as a suffix, built once: the
// floor reads every pane's title on every render.
const NAMES = PROGRAMS.map((program) => {
  const name = program.replace(" ", String.raw`\s+`);
  return [new RegExp(`^${name}(?:${SEPARATOR}|$)`, "iu"), new RegExp(`(?:${SEPARATOR})${name}$`, "iu")];
});

export const titleWords = (title) => {
  let words = (title ?? "").replace(LEADING, "").trim();
  for (const [prefix, suffix] of NAMES) words = words.replace(prefix, "").replace(suffix, "").trim();
  return words.replace(LEADING, "").replace(/\s+/gu, " ");
};

// The line that says what a terminal is doing: the pane's title, else the
// agent's own. Empty when neither says more than the program's name.
export const doingNow = (paneTitle, agentTitle) => {
  const words = titleWords(paneTitle);
  return words !== "" ? words : titleWords(agentTitle);
};

// Elapsed minutes and, with enough history, time left and progress. `startedAt`
// is when the step's run began (ISO) and `step` the project's past runs of it
// (`BlockStat.time`: p50 minutes and how many runs reported a start), or
// null. `left` and `fraction` are null without an estimate; past the median
// they stay at 0 and 1.
export const paceOf = ({ startedAt, step, now }) => {
  const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
  if (Number.isNaN(started)) return null;
  const elapsed = Math.max(0, (now - started) / 60000);
  const known = step !== null && step.coverage.covered >= MIN_RUNS && step.p50 > 0;
  return {
    elapsed,
    left: known ? Math.max(0, step.p50 - elapsed) : null,
    fraction: known ? Math.min(1, elapsed / step.p50) : null,
  };
};

// "4 min", "1 h 05 min", "<1 min".
export const minutesText = (minutes) => {
  if (minutes < 1) return "<1 min";
  const whole = Math.round(minutes);
  return whole < 60
    ? `${whole} min`
    : `${Math.floor(whole / 60)} h ${String(whole % 60).padStart(2, "0")} min`;
};

// "4 min", or "4 min, ~3 min left" when there is an estimate.
export const paceText = (pace) =>
  pace === null
    ? ""
    : pace.left === null
      ? minutesText(pace.elapsed)
      : `${minutesText(pace.elapsed)}, ${pace.left < 1 ? "due now" : `~${minutesText(pace.left)} left`}`;

// The past runs of the step a token stands at: its project's block stats
// (`ProductionView.blocks`) at the token's node.
export const stepOf = (blocks, token) =>
  blocks?.find((block) => block.project === token.project && block.node === token.node)?.time ??
  null;
