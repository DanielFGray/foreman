// Shapes a terminal's screen (`hc read`) into the few lines a thumbnail shows.

// CSI sequences, OSC strings (ended by BEL or ST) and lone two-byte escapes.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** The last `count` lines of `text` after dropping trailing blank lines, each cut to `width` characters. */
export const lastLines = (text, count, width = 100) => {
  const lines = text
    .replace(ANSI, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines
    .slice(-count)
    .map((line) => (line.length > width ? `${line.slice(0, width - 1)}…` : line))
    .join("\n");
};
