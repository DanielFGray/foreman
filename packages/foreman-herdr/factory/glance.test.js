import { describe, expect, test } from "bun:test";
import { glanceText, shouldAskHistory, turnLines } from "./glance.js";

describe("turnLines", () => {
  test("labels each turn and puts it on one line", () => {
    expect(
      turnLines([
        { kind: "ask", text: "fix the bug" },
        { kind: "note", text: "looking" },
        { kind: "report", text: "Fixed.\n\nTests   pass." },
      ]),
    ).toBe("asked: fix the bug\nnote: looking\nreported: Fixed. Tests pass.");
  });

  test("cuts a long turn to the width, label included", () => {
    expect(turnLines([{ kind: "ask", text: "abcdefghijklmnop" }], 12)).toBe("asked: abcd…");
  });
});

describe("glanceText", () => {
  const screen = "screen line";
  test("shows the turns when the history has some", () => {
    const history = { turns: [{ kind: "report", text: "done" }] };
    expect(glanceText(history, screen)).toBe("reported: done");
  });

  test("shows the screen while the call is pending, on null, and on no turns", () => {
    expect(glanceText(undefined, screen)).toBe(screen);
    expect(glanceText(null, screen)).toBe(screen);
    expect(glanceText({ turns: [] }, screen)).toBe(screen);
  });
});

describe("shouldAskHistory", () => {
  test("asks when never asked, or when the last answer is old and not in flight", () => {
    expect(shouldAskHistory(undefined, 100)).toBe(true);
    expect(shouldAskHistory({ at: 0, pending: false }, 5000)).toBe(true);
  });

  test("does not ask again within the refresh, or while a call is in flight", () => {
    expect(shouldAskHistory({ at: 0, pending: false }, 3000)).toBe(false);
    expect(shouldAskHistory({ at: 0, pending: true }, 60_000)).toBe(false);
  });
});
