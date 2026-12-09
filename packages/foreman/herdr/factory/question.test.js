import { describe, expect, test } from "bun:test";
import { askOf, keysFor, refusal, staleAsks } from "./question.js";

// Screens as Claude Code draws an AskUserQuestion: one question, then one of two.
const single = `  Ask · Colour
  Which colour?
  ❯ 1. Red
       A warm, bold colour.
    2. Green
       A cool, natural colour.
    3. Blue
       A calm, deep colour.
    4. Type something else
  ↑/↓ to navigate · Enter to select · Esc to cancel`;

const several = `  Ask  Size   Toppings   Submit
  Pick a size?
  ❯ 1. Small
       A smaller portion.
    2. Large
       A bigger portion.
    3. Type something else
  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel`;

const colour = { question: "Which colour?", options: ["Red", "Green", "Blue"] };

describe("askOf", () => {
  test("reads the question and its option labels from hc's status", () => {
    expect(
      askOf({
        app: "claude-code",
        kind: "question",
        msg: "answer: Which colour? (Red · Green · Blue)",
        state: "blocked",
      }),
    ).toEqual(colour);
  });
  test("a status that is no question is none", () => {
    expect(askOf({ kind: "permission", msg: "allow: Bash" })).toBe(null);
    expect(askOf(undefined)).toBe(null);
  });
  test("a question with no listed options keeps its text", () => {
    expect(askOf({ kind: "question", msg: "answer: Go on?" })).toEqual({
      question: "Go on?",
      options: [],
    });
  });
});

describe("keysFor", () => {
  test("the first option is Enter; later ones go down first", () => {
    expect(keysFor(0)).toEqual(["enter"]);
    expect(keysFor(2)).toEqual(["down", "down", "enter"]);
  });
});

describe("refusal", () => {
  test("a lone single-select question on screen can be answered", () => {
    expect(refusal(single, colour)).toBe("");
  });
  test("a screen that does not show the question refuses", () => {
    expect(refusal("$ ls", colour)).toBe("the terminal does not show this question");
    expect(refusal(single, { ...colour, options: ["Red", "Purple"] })).toBe(
      "the terminal does not show this question",
    );
  });
  test("one of several questions refuses: its keys are not known", () => {
    expect(refusal(several, { question: "Pick a size?", options: ["Small", "Large"] })).toBe(
      "it is one of several questions",
    );
  });
  test("a multi-select question refuses", () => {
    const boxes = "Pick toppings?\n ❯ 1. [ ] Cheese\n   2. [ ] Olives";
    expect(refusal(boxes, { question: "Pick toppings?", options: ["Cheese", "Olives"] })).toBe(
      "it takes several answers",
    );
  });
});

describe("staleAsks", () => {
  const agent = (address, status, since, app = "claude-code") => ({ address, status, since, app });
  test("asks for a new wait, again for an empty answer, drops ended waits", () => {
    const known = new Map([
      ["t1", { since: 5, ask: colour }],
      ["t2", { since: 5, ask: null }],
      ["t3", { since: 5, ask: colour }],
    ]);
    const agents = [
      agent("t1", "blocked", 5),
      agent("t2", "blocked", 5),
      agent("t3", "working", 9),
      agent("t4", "blocked", 7),
      agent("t5", "blocked", 7, "codex"),
    ];
    expect(staleAsks(known, agents)).toEqual({ drop: ["t3"], ask: ["t2", "t4"] });
  });
  test("a changed since asks again", () => {
    const known = new Map([["t1", { since: 5, ask: colour }]]);
    expect(staleAsks(known, [agent("t1", "blocked", 6)]).ask).toEqual(["t1"]);
  });
});
