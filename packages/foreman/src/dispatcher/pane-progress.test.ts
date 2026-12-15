import { describe, expect, test } from "bun:test";
import { observePane, unchangedSince } from "./pane-progress.ts";

describe("pane progress", () => {
  test("the clock starts at the first read and keeps running while the screen is the same", () => {
    const first = observePane(undefined, "idle", 1_000);
    const again = observePane(first, "idle", 9_000);

    expect(again.changedAt).toBe(1_000);
    expect(unchangedSince(again, 1_000)).toBe(true);
    expect(unchangedSince(again, 999)).toBe(false);
  });

  test("a changed screen restarts the clock", () => {
    const first = observePane(undefined, "idle", 1_000);
    const changed = observePane(first, "editing", 9_000);

    expect(changed).toEqual({ screen: "editing", changedAt: 9_000 });
    expect(unchangedSince(changed, 5_000)).toBe(false);
  });

  test("a pane with no earlier read is not stale", () => {
    expect(unchangedSince(undefined, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});
