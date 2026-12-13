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
import { applyPanelEdit, EMPTY_PANELS, PanelEdit, PanelLayout } from "./panel-layout.ts";

/** One card's top-left corner, at zoom 1. */
export const CardPlace = S.Struct({ x: S.Int, y: S.Int });
export type CardPlace = typeof CardPlace.Type;

/**
 * Where the operator arranged the canvas (the Godot client), in its world
 * units, apart from the factory floor's cards: the two draw at other scales.
 * A project's place is the origin of its box; a terminal's place is its card's
 * offset from its project's origin, keyed by the terminal's address and
 * creation time (`address@created_ms`), so a later terminal at the same
 * address does not inherit it. A terminal with a place is a float: it stands
 * off its project's strip.
 *
 * A project's strip is its free terminals as columns, left to right: each
 * column lists the keys of the terminals that stand in it, top to bottom (a
 * terminal's sub-agents stand under it without being listed). A column with a
 * `width` holds its terminals at that share of the canvas's window; one
 * without is as wide as its cards. A terminal in
 * no column stands in a column of its own after the listed ones. A file
 * written before the canvas had strips decodes with none.
 */
export const StripColumn = S.Struct({
  cards: S.Array(S.String),
  width: S.optionalKey(S.Literals(["1/3", "1/2", "2/3", "1"])),
});
export const StripColumns = S.Array(StripColumn);
export type StripColumns = typeof StripColumns.Type;

export const CanvasLayout = S.Struct({
  projects: S.Record(S.String, CardPlace),
  terminals: S.Record(S.String, CardPlace),
  strips: S.Record(S.String, StripColumns).pipe(S.withDecodingDefault(Effect.succeed({}))),
  panels: PanelLayout.pipe(S.withDecodingDefault(Effect.succeed(EMPTY_PANELS))),
});
export type CanvasLayout = typeof CanvasLayout.Type;

/**
 * The layout file: a place per project name for the factory floor, and the
 * canvas's own arrangement. A file written before the canvas had one decodes
 * with it empty.
 */
export const FloorLayout = S.Struct({
  cards: S.Record(S.String, CardPlace),
  canvas: CanvasLayout.pipe(
    S.withDecodingDefault(
      Effect.succeed({ projects: {}, terminals: {}, strips: {}, panels: EMPTY_PANELS }),
    ),
  ),
});
export type FloorLayout = typeof FloorLayout.Type;

/** One card's new place, as the floor sends it. */
export const PlacedCard = S.Struct({ project: S.String, x: S.Int, y: S.Int });
export type PlacedCard = typeof PlacedCard.Type;

/**
 * The canvas's places to change: a place sets one, null forgets it. Each name
 * is a project, or a terminal's key. A strip, when the edit has any,
 * replaces its project's whole strip; null forgets it. Panel edits apply in
 * order, each to one panel or edge (`panel-layout.ts`).
 */
export const CanvasEdit = S.Struct({
  projects: S.Record(S.String, S.NullOr(CardPlace)),
  terminals: S.Record(S.String, S.NullOr(CardPlace)),
  strips: S.optionalKey(S.Record(S.String, S.NullOr(StripColumns))),
  panels: S.optionalKey(S.Array(PanelEdit)),
});
export type CanvasEdit = typeof CanvasEdit.Type;

export const EMPTY_LAYOUT: FloorLayout = {
  cards: {},
  canvas: { projects: {}, terminals: {}, strips: {}, panels: EMPTY_PANELS },
};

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

const edited = <A>(
  places: Readonly<Record<string, A>>,
  edit: Readonly<Record<string, A | null>>,
): Record<string, A> => {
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
    strips: edited(layout.canvas.strips, edit.strips ?? {}),
    panels: (edit.panels ?? []).reduce(applyPanelEdit, layout.canvas.panels),
  },
});
