import { describe, expect, test } from "bun:test";
import { doingNow, minutesText, paceOf, paceText, stepOf, titleWords } from "./progress.js";

describe("titleWords", () => {
  test("drops a spinner glyph and keeps the words", () => {
    expect(titleWords("⠋ Fix the login bug")).toBe("Fix the login bug");
    expect(titleWords("✳ Refactor parser")).toBe("Refactor parser");
  });
  test("an idle title that is only the program name says nothing", () => {
    expect(titleWords("✳ Claude Code")).toBe("");
    expect(titleWords("codex")).toBe("");
  });
  test("drops a program prefix or suffix with its separator", () => {
    expect(titleWords("codex - write the tests")).toBe("write the tests");
    expect(titleWords("Claude Code: write the tests")).toBe("write the tests");
    expect(titleWords("write the tests - Claude Code")).toBe("write the tests");
  });
  test("keeps a word that merely begins with a program name", () => {
    expect(titleWords("pipeline cleanup")).toBe("pipeline cleanup");
    expect(titleWords("piano tuner")).toBe("piano tuner");
  });
  test("handles a missing title", () => {
    expect(titleWords(null)).toBe("");
  });
});

describe("doingNow", () => {
  test("prefers the pane title, else the agent's", () => {
    expect(doingNow("⠙ Add retries", "Other")).toBe("Add retries");
    expect(doingNow("✳ Claude Code", "⠙ Add retries")).toBe("Add retries");
    expect(doingNow("", "")).toBe("");
  });
});

describe("paceOf", () => {
  const started = "2026-12-08T00:00:00.000Z";
  const at = (minutes) => Date.parse(started) + minutes * 60000;
  const step = { p50: 10, coverage: { covered: 3, of: 4 } };
  test("elapsed with the time left from the median once enough runs exist", () => {
    expect(paceOf({ startedAt: started, step, now: at(4) })).toEqual({
      elapsed: 4,
      left: 6,
      fraction: 0.4,
    });
  });
  test("elapsed alone with too few runs or none", () => {
    const few = { p50: 10, coverage: { covered: 2, of: 2 } };
    expect(paceOf({ startedAt: started, step: few, now: at(4) })).toEqual({
      elapsed: 4,
      left: null,
      fraction: null,
    });
    expect(paceOf({ startedAt: started, step: null, now: at(4) }).left).toBeNull();
  });
  test("past the median the time left stops at zero and progress at full", () => {
    expect(paceOf({ startedAt: started, step, now: at(15) })).toMatchObject({
      left: 0,
      fraction: 1,
    });
  });
  test("a task with no start has no pace", () => {
    expect(paceOf({ startedAt: null, step, now: at(1) })).toBeNull();
  });
});

describe("text", () => {
  test("minutesText", () => {
    expect(minutesText(0.4)).toBe("<1 min");
    expect(minutesText(4.4)).toBe("4 min");
    expect(minutesText(65)).toBe("1 h 05 min");
  });
  test("paceText", () => {
    expect(paceText(null)).toBe("");
    expect(paceText({ elapsed: 4, left: null, fraction: null })).toBe("4 min");
    expect(paceText({ elapsed: 4, left: 6, fraction: 0.4 })).toBe("4 min, ~6 min left");
    expect(paceText({ elapsed: 12, left: 0, fraction: 1 })).toBe("12 min, due now");
  });
});

describe("stepOf", () => {
  const time = { p50: 5, coverage: { covered: 3, of: 3 } };
  const blocks = [
    { project: "app", node: "author", time },
    { project: "web", node: "author", time: null },
  ];
  test("finds the project's block at the token's node", () => {
    expect(stepOf(blocks, { project: "app", node: "author" })).toBe(time);
    expect(stepOf(blocks, { project: "web", node: "author" })).toBeNull();
    expect(stepOf(blocks, { project: "app", node: "review" })).toBeNull();
    expect(stepOf(null, { project: "app", node: "author" })).toBeNull();
  });
});
