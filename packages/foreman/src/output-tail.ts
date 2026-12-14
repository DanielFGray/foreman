/**
 * The end of a run's output, as a task, a log or an attention row carries it:
 * the last lines, each trimmed to a width a task body keeps readable. The head
 * of a failure is the runner's banner; the failure itself is at the end.
 */
export const outputTail = (output: string, lines = 60, width = 400): string =>
  output
    .split("\n")
    .slice(-lines)
    .map((line) => (line.length > width ? `${line.slice(0, width)} …` : line))
    .join("\n");
