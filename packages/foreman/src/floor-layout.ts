/**
 * The order of the project cards on the factory floor, and the separate
 * `canvas` coordinate section in `floor-layout.json`.
 *
 * The floor (the herdr `factory` mod) flows its cards through columns that
 * fill its width, in one order; the operator drags a card to move it in that
 * order. foreman keeps the order, so it survives a reload of the window and
 * follows the operator to another window. A card the order does not name
 * comes after the named ones, in the floor's own order.
 *
 * The Schemas and pure rules are here, so a browser bundle of the contract
 * pulls no file system; `floor-layout-file.ts` reads and rewrites the file.
 */
import { Effect, Schema as S } from "effect";
import { applyPanelEdit, EMPTY_PANELS, PanelEdit, PanelLayout } from "./panel-layout.ts";

/** A top-left corner, in world units. */
export const CardPlace = S.Struct({ x: S.Int, y: S.Int });
export type CardPlace = typeof CardPlace.Type;

/**
 * Separate world-unit coordinates stored under the `canvas` key of
 * `floor-layout.json`, apart from the factory floor's `order` list. No client
 * in this repository currently reads or writes this section or calls
 * `CanvasPlace`; it is kept in the schema until a follow-up task decides
 * whether a remaining client still needs it.
 *
 * A project's place is the origin of its box; a terminal's place is its card's
 * offset from its project's origin, keyed by the terminal's address and
 * creation time (`address@created_ms`), so a later terminal at the same
 * address does not inherit it. A terminal with a place is a float: it stands
 * off its project's strip.
 *
 * A project's strip is its free terminals as columns, left to right: each
 * column lists the keys of the terminals that stand in it, top to bottom (a
 * terminal's sub-agents stand under it without being listed). A column with a
 * `width` holds its terminals at that share of the window; one without is as
 * wide as its cards. A terminal in no column stands in a column of its own
 * after the listed ones. A file without strips decodes with none.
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

const EMPTY_CANVAS: CanvasLayout = {
  projects: {},
  terminals: {},
  strips: {},
  panels: EMPTY_PANELS,
};

/** The layout: the floor's card order by project name, and the canvas's own arrangement. */
export const FloorLayout = S.Struct({
  order: S.Array(S.String),
  canvas: CanvasLayout,
});
export type FloorLayout = typeof FloorLayout.Type;

/**
 * The layout as a file may state it. A file written before the canvas had an
 * arrangement decodes with it empty. A file written while the floor kept a
 * free place per card (`cards`, each a top-left corner) has no order;
 * `layoutOf` derives one from those places.
 */
export const FloorLayoutFile = S.Struct({
  order: S.optionalKey(S.Array(S.String)),
  cards: S.optionalKey(S.Record(S.String, CardPlace)),
  canvas: CanvasLayout.pipe(S.withDecodingDefault(Effect.succeed(EMPTY_CANVAS))),
});
export type FloorLayoutFile = typeof FloorLayoutFile.Type;

/**
 * The layout a file states. Without an order, the cards it placed come in
 * reading order: top to bottom, then left to right.
 */
export const layoutOf = (file: FloorLayoutFile): FloorLayout => ({
  order:
    file.order ??
    Object.entries(file.cards ?? {})
      .sort(([, a], [, b]) => a.y - b.y || a.x - b.x)
      .map(([project]) => project),
  canvas: file.canvas,
});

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

export const EMPTY_LAYOUT: FloorLayout = { order: [], canvas: EMPTY_CANVAS };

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
