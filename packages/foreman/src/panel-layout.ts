/**
 * Where the operator put the canvas's HUD panels, and the edits that change it
 * (`docs/design/panels.md`).
 *
 * A panel is named by its key, `<plugin id>/<view name>`, which outlives a
 * mount. A side edge holds an ordered list of groups, each a list of keys; a
 * floating panel has a rectangle, in shares of the window, so the layout holds
 * for windows of any size. A panel the layout does not list stands at its
 * default slot after the listed ones. The layout is pure data and the rules are pure functions, so the
 * browser bundle of the contract pulls no file system.
 *
 * The apply rule and the canonical decode exist twice, here and in the
 * canvas's `panel_layout.gd`, because two processes apply an edit: the canvas
 * at once, serve to the saved layout. Both suites read
 * `foreman-canvas/tests/fixtures/panel-layout.json`, so a rule changed in one
 * language fails the other's suite until the fixture changes.
 */
import { Schema as S, SchemaGetter } from "effect";

/** The edges a panel may dock on. */
export const PanelEdge = S.Literals(["left", "right"]);
export type PanelEdge = typeof PanelEdge.Type;

const PANEL_EDGES: ReadonlyArray<PanelEdge> = ["left", "right"];

/** Panels that share one place on an edge, in tab order. */
const PanelGroup = S.Struct({ panels: S.Array(S.String) });

/**
 * One edge: its thickness as a share of the window's width, absent for the
 * default, and its groups in stack order. A share, not a length, because the
 * layout is one for every window and windows differ in size.
 */
const EdgeLayout = S.Struct({
  size: S.optionalKey(S.Finite),
  groups: S.Array(PanelGroup),
});
type EdgeLayout = typeof EdgeLayout.Type;

/**
 * A floating panel's rectangle: position and size as shares of the window (x
 * and w of its width, y and h of its height).
 */
const FloatRect = S.Struct({ x: S.Finite, y: S.Finite, w: S.Finite, h: S.Finite });

const PanelLayoutShape = S.Struct({
  edges: S.Struct({
    left: S.optionalKey(EdgeLayout),
    right: S.optionalKey(EdgeLayout),
  }),
  /** Absent while no panel floats. Keys are in layout order, which is the order a restart stacks them in. */
  floating: S.optionalKey(S.Record(S.String, FloatRect)),
});

/** The layout in the canonical form: see {@link canonicalPanels}. */
export type PanelLayout = typeof PanelLayoutShape.Type;

/**
 * The layout as the file states it, made canonical on decode, so serve sends
 * only a canonical layout and the canvas never meets a panel in two places.
 */
export const PanelLayout = PanelLayoutShape.pipe(
  S.decodeTo(PanelLayoutShape, {
    decode: SchemaGetter.transform((layout: PanelLayout) => canonicalPanels(layout)),
    encode: SchemaGetter.passthrough(),
  }),
);

export const EMPTY_PANELS: PanelLayout = { edges: {} };

/** A move target. A panel docks at the end of an edge's listed groups. */
const Dock = S.TaggedStruct("Dock", { edge: PanelEdge });

/** A move target: float at a rectangle. A panel that floats already is moved or resized. */
const Float = S.TaggedStruct("Float", { x: S.Finite, y: S.Finite, w: S.Finite, h: S.Finite });

/**
 * One change to the layout, to one panel or one edge, so two windows that move
 * different panels never overwrite each other. `EdgeSize` with a null size
 * puts the default back. `Reset` clears the whole layout: every panel stands at
 * its default place and every edge at its default size again.
 */
export const PanelEdit = S.Union([
  S.TaggedStruct("Move", { key: S.String, to: S.Union([Dock, Float]) }),
  S.TaggedStruct("EdgeSize", { edge: PanelEdge, size: S.NullOr(S.Finite) }),
  S.TaggedStruct("Reset", {}),
]);
export type PanelEdit = typeof PanelEdit.Type;

/**
 * The layout with a key listed once, at its first place in the order of the
 * edges, then floating, empty groups dropped, and an edge that holds nothing
 * dropped. `floating` is absent while nothing floats.
 */
export const canonicalPanels = (layout: PanelLayout): PanelLayout => {
  const seen = new Set<string>();
  const edges: { -readonly [E in PanelEdge]?: EdgeLayout } = {};
  for (const edge of PANEL_EDGES) {
    const written = layout.edges[edge];
    if (written === undefined) continue;
    const groups = written.groups.flatMap((group) => {
      const panels = group.panels.filter((key) => !seen.has(key) && seen.add(key));
      return panels.length === 0 ? [] : [{ panels }];
    });
    if (groups.length === 0 && written.size === undefined) continue;
    edges[edge] = written.size === undefined ? { groups } : { size: written.size, groups };
  }
  const floating = Object.fromEntries(
    Object.entries(layout.floating ?? {}).filter(([key]) => !seen.has(key) && seen.add(key)),
  );
  return Object.keys(floating).length === 0 ? { edges } : { edges, floating };
};

/** The layout after `edit`. Never changes `layout`. */
export const applyPanelEdit = (layout: PanelLayout, edit: PanelEdit): PanelLayout => {
  switch (edit._tag) {
    case "Move": {
      const { [edit.key]: _left, ...stayingAfloat } = layout.floating ?? {};
      const without = canonicalPanels({
        edges: Object.fromEntries(
          PANEL_EDGES.flatMap((edge) => {
            const held = layout.edges[edge];
            return held === undefined
              ? []
              : [
                  [
                    edge,
                    {
                      ...held,
                      groups: held.groups.map((group) => ({
                        panels: group.panels.filter((key) => key !== edit.key),
                      })),
                    },
                  ],
                ];
          }),
        ),
        floating: stayingAfloat,
      });
      if (edit.to._tag === "Float") {
        const { x, y, w, h } = edit.to;
        // Last in the record, so the panel that was just moved stands in front after a restart.
        return canonicalPanels({
          ...without,
          floating: { ...without.floating, [edit.key]: { x, y, w, h } },
        });
      }
      const edge = edit.to.edge;
      const target = without.edges[edge] ?? { groups: [] };
      return canonicalPanels({
        ...without,
        edges: {
          ...without.edges,
          [edge]: { ...target, groups: [...target.groups, { panels: [edit.key] }] },
        },
      });
    }
    case "Reset":
      return { edges: {} };
    case "EdgeSize": {
      const held = layout.edges[edit.edge] ?? { groups: [] };
      const { size: _forgotten, ...rest } = held;
      return canonicalPanels({
        ...layout,
        edges: {
          ...layout.edges,
          [edit.edge]: edit.size === null ? rest : { ...rest, size: edit.size },
        },
      });
    }
  }
};
