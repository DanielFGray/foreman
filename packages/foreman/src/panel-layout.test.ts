import { describe, expect, test } from "bun:test";
import { Schema as S } from "effect";
import { applyPanelEdit, PanelEdit, PanelLayout } from "./panel-layout.ts";
import fixture from "../../foreman-canvas/tests/fixtures/panel-layout.json";

// The canvas's GDScript suite reads the same file (`tests/run.gd`): a rule
// changed in one language fails the other's suite until the fixture changes.

describe("the canonical decode", () => {
  for (const { name, written, canonical } of fixture.decode) {
    test(name, () => {
      expect(S.decodeUnknownSync(PanelLayout)(written)).toEqual(canonical);
    });
  }
});

describe("applying a panel edit", () => {
  for (const { name, layout, edit, expect: after } of fixture.apply) {
    test(name, () => {
      const before = S.decodeUnknownSync(PanelLayout)(layout);
      const snapshot = structuredClone(before);
      expect(applyPanelEdit(before, S.decodeUnknownSync(PanelEdit)(edit))).toEqual(after);
      expect(before).toEqual(snapshot);
    });
  }
});
