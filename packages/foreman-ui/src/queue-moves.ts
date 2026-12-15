/**
 * The places a queued row can move to, one visible step either way. A move
 * goes to the place of the nearest visible queued neighbour: `moveInQueue`
 * puts the entry at that place, so it passes that neighbour. Hidden entries
 * (other projects, in-progress work) keep their places, so a step counts only
 * the entries the page shows.
 */
export const queueMoveTargets = (
  visiblePlaces: ReadonlyArray<number>,
  place: number,
): { readonly up: number | null; readonly down: number | null } => {
  const above = visiblePlaces.filter((other) => other < place);
  const below = visiblePlaces.filter((other) => other > place);
  return {
    up: above.length === 0 ? null : Math.max(...above),
    down: below.length === 0 ? null : Math.min(...below),
  };
};
