import { describe, expect, test } from "@effect/vitest";
import { Schema as S } from "effect";
import { applyPanelEdit, PanelEdit, PanelLayout } from "./panel-layout.ts";
import fixture from "../../foreman-canvas/tests/fixtures/panel-layout.json";

// The canvas's GDScript suite reads the same file (`tests/run.gd`): a rule
// changed in one language fails the other's suite until the fixture changes.

describe("the canonical decode", () => {
  for (const { name, written, canonical } of fixture.decode) {
    test(name, () => {
      expect(S.decodeUnknownSync(PanelLayout)(written)).toEqual(canonical as PanelLayout);
    });
  }
});

describe("applying a panel edit", () => {
  for (const { name, layout, edit, expect: after } of fixture.apply) {
    test(name, () => {
      const before = S.decodeUnknownSync(PanelLayout)(layout);
      const snapshot = structuredClone(before);
      expect(applyPanelEdit(before, S.decodeUnknownSync(PanelEdit)(edit))).toEqual(
        after as PanelLayout,
      );
      expect(before).toEqual(snapshot);
    });
  }
});

describe("the order of the floating panels", () => {
  const rect = { x: 0, y: 0, w: 0.5, h: 0.5 };
  test("a panel that was just moved stands last, so a restart puts it in front", () => {
    const before = S.decodeUnknownSync(PanelLayout)({
      edges: {},
      floating: { "a/x": rect, "b/y": rect },
    });
    const after = applyPanelEdit(before, {
      _tag: "Move",
      key: "a/x",
      to: { _tag: "Float", ...rect },
    });
    expect(Object.keys(after.floating ?? {})).toEqual(["b/y", "a/x"]);
  });
});
