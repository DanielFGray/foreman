// The work-queue commands a task row offers in the pane: `queue it` for a
// ready task the queue does not hold, and `unqueue` with `up` and `down` for
// an entry. Each is the argument list of `foreman queue add|rm|move`, which
// refuses a fleet worker, so the pane needs no guard of its own.

// `row.queued` is the entry's one-based place in the work queue, or null.
// `queuedCount` is how many entries the queue holds.
export const queueChoicesOf = (row, queuedCount) => {
  if (row === undefined || row === null) return [];
  if (row.queued === null) {
    return row.epic ? [] : [{ label: "queue it", argv: ["queue", "add", row.key] }];
  }
  const choices = [{ label: "unqueue", argv: ["queue", "rm", row.key] }];
  if (row.queued > 1) choices.push({ label: "up", argv: ["queue", "move", row.key, String(row.queued - 1)] });
  if (row.queued < queuedCount) choices.push({ label: "down", argv: ["queue", "move", row.key, String(row.queued + 1)] });
  return choices;
};
