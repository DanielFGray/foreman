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
import { Schema as S } from "effect";

/** One card's top-left corner, at zoom 1. */
export const CardPlace = S.Struct({ x: S.Int, y: S.Int });
export type CardPlace = typeof CardPlace.Type;

/** The layout file: a place per project name. */
export const FloorLayout = S.Struct({ cards: S.Record(S.String, CardPlace) });
export type FloorLayout = typeof FloorLayout.Type;

/** One card's new place, as the floor sends it. */
export const PlacedCard = S.Struct({ project: S.String, x: S.Int, y: S.Int });
export type PlacedCard = typeof PlacedCard.Type;

export const EMPTY_LAYOUT: FloorLayout = { cards: {} };

/** The layout with each of `placed` set; the other cards keep their places. */
export const placeCards = (
  layout: FloorLayout,
  placed: ReadonlyArray<PlacedCard>,
): FloorLayout => ({
  cards: {
    ...layout.cards,
    ...Object.fromEntries(placed.map(({ project, x, y }) => [project, { x, y }])),
  },
});
