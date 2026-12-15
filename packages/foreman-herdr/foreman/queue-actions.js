// The work-queue commands a queue card offers in the pane: `queue it` for a
// ready task the queue does not hold, and `unqueue` with `up` and `down` for
// an entry. Each is the argument list of `foreman queue add|rm|move`, which
// refuses a fleet worker, so the pane needs no guard of its own.
//
// `up` and `down` move past the nearest queued neighbour the pane shows, not
// one place: the queue also holds entries of other projects, which the pane
// does not show and a move must still pass over.

// `row.queued` is the entry's one-based place in the work queue, or null.
// `visiblePlaces` is the place of every queued row the pane shows.
export const queueChoicesOf = (row, visiblePlaces) => {
  if (row === undefined || row === null) return [];
  if (row.queued === null) {
    return row.epic ? [] : [{ label: "queue it", argv: ["queue", "add", row.key] }];
  }
  const above = visiblePlaces.filter((place) => place < row.queued);
  const below = visiblePlaces.filter((place) => place > row.queued);
  const choices = [{ label: "unqueue", argv: ["queue", "rm", row.key] }];
  if (above.length > 0) {
    choices.push({ label: "up", argv: ["queue", "move", row.key, String(Math.max(...above))] });
  }
  if (below.length > 0) {
    choices.push({ label: "down", argv: ["queue", "move", row.key, String(Math.min(...below))] });
  }
  return choices;
};
