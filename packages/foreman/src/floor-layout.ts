/**
 * Where the operator placed each project's card on the factory floor.
 *
 * The floor (the herdr `factory` mod) lets the operator drag a card; foreman
 * keeps the places, so they survive a reload of the window and follow the
 * operator to another window. A place is the card's top-left corner at zoom 1,
 * in pixels on the floor's snap grid. A card with no place is laid out by the
 * floor itself.
 *
 * The Schemas and pure rules are here, so a browser bundle of the contract
 * pulls no file system; `floor-layout-file.ts` reads and rewrites the file.
 */
import { Effect, Schema as S } from "effect";

/** One card's top-left corner, at zoom 1. */
export const CardPlace = S.Struct({ x: S.Int, y: S.Int });
export type CardPlace = typeof CardPlace.Type;

/**
 * Where the operator arranged the canvas (the Godot client), in its world
 * units, apart from the factory floor's cards: the two draw at other scales.
 * A project's place is the origin of its box; a terminal's place is its card's
 * offset from its project's origin, keyed by the terminal's address and
 * creation time (`address@created_ms`), so a later terminal at the same
 * address does not inherit it.
 */
export const CanvasLayout = S.Struct({
  projects: S.Record(S.String, CardPlace),
  terminals: S.Record(S.String, CardPlace),
});
export type CanvasLayout = typeof CanvasLayout.Type;

/**
 * The layout file: a place per project name for the factory floor, and the
 * canvas's own arrangement. A file written before the canvas had one decodes
 * with it empty.
 */
export const FloorLayout = S.Struct({
  cards: S.Record(S.String, CardPlace),
  canvas: CanvasLayout.pipe(S.withDecodingDefault(Effect.succeed({ projects: {}, terminals: {} }))),
});
export type FloorLayout = typeof FloorLayout.Type;

/** One card's new place, as the floor sends it. */
export const PlacedCard = S.Struct({ project: S.String, x: S.Int, y: S.Int });
export type PlacedCard = typeof PlacedCard.Type;

/**
 * The canvas's places to change: a place sets one, null forgets it. Each name
 * is a project, or a terminal's key.
 */
export const CanvasEdit = S.Struct({
  projects: S.Record(S.String, S.NullOr(CardPlace)),
  terminals: S.Record(S.String, S.NullOr(CardPlace)),
});
export type CanvasEdit = typeof CanvasEdit.Type;

export const EMPTY_LAYOUT: FloorLayout = { cards: {}, canvas: { projects: {}, terminals: {} } };

/** The layout with each of `placed` set; the other cards keep their places. */
export const placeCards = (
  layout: FloorLayout,
  placed: ReadonlyArray<PlacedCard>,
): FloorLayout => ({
  ...layout,
  cards: {
    ...layout.cards,
    ...Object.fromEntries(placed.map(({ project, x, y }) => [project, { x, y }])),
  },
});

const edited = (
  places: Readonly<Record<string, CardPlace>>,
  edit: Readonly<Record<string, CardPlace | null>>,
) => {
  const next = { ...places };
  for (const [name, place] of Object.entries(edit)) {
    if (place === null) delete next[name];
    else next[name] = place;
  }
  return next;
};

/** The layout with the canvas's places set or forgotten as `edit` says. */
export const editCanvas = (layout: FloorLayout, edit: CanvasEdit): FloorLayout => ({
  ...layout,
  canvas: {
    projects: edited(layout.canvas.projects, edit.projects),
    terminals: edited(layout.canvas.terminals, edit.terminals),
  },
});
