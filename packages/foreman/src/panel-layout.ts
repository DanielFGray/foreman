/**
 * Where the operator put the canvas's HUD panels, and the edits that change it
 * (`docs/design/panels.md`).
 *
 * A panel is named by its key, `<plugin id>/<view name>`, which outlives a
 * mount. A side edge holds an ordered list of groups, each a list of keys; a
 * panel the layout does not list stands at its default slot after the listed
 * ones. The layout is pure data and the rules are pure functions, so the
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

const PanelLayoutShape = S.Struct({
  edges: S.Struct({
    left: S.optionalKey(EdgeLayout),
    right: S.optionalKey(EdgeLayout),
  }),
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

/**
 * One change to the layout, to one panel or one edge, so two windows that move
 * different panels never overwrite each other. `EdgeSize` with a null size
 * puts the default back.
 */
export const PanelEdit = S.Union([
  S.TaggedStruct("Move", { key: S.String, to: Dock }),
  S.TaggedStruct("EdgeSize", { edge: PanelEdge, size: S.NullOr(S.Finite) }),
]);
export type PanelEdit = typeof PanelEdit.Type;

/**
 * The layout with a key listed once, at its first place in the order of the
 * edges, empty groups dropped, and an edge that holds nothing dropped.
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
  return { edges };
};

/** The layout after `edit`. Never changes `layout`. */
export const applyPanelEdit = (layout: PanelLayout, edit: PanelEdit): PanelLayout => {
  switch (edit._tag) {
    case "Move": {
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
      });
      const target = without.edges[edit.to.edge] ?? { groups: [] };
      return canonicalPanels({
        edges: {
          ...without.edges,
          [edit.to.edge]: { ...target, groups: [...target.groups, { panels: [edit.key] }] },
        },
      });
    }
    case "EdgeSize": {
      const held = layout.edges[edit.edge] ?? { groups: [] };
      const { size: _forgotten, ...rest } = held;
      return canonicalPanels({
        edges: {
          ...layout.edges,
          [edit.edge]: edit.size === null ? rest : { ...rest, size: edit.size },
        },
      });
    }
  }
};
