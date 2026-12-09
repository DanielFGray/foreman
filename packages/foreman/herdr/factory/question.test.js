import { describe, expect, test } from "bun:test";
import { answerable, keysFor, onScreen, staleAsks } from "./question.js";

const pending = (extra = {}) => ({
  toolUseId: "a",
  questions: [
    {
      question: "Which `colour` should it be?",
      header: "Colour",
      multiSelect: false,
      options: [
        { label: "Red", description: "" },
        { label: "Blue", description: "" },
      ],
      ...extra,
    },
  ],
});

describe("keysFor", () => {
  test("the first option is Enter; later ones go down first", () => {
    expect(keysFor(0)).toEqual(["enter"]);
    expect(keysFor(2)).toEqual(["down", "down", "enter"]);
  });
});

describe("answerable", () => {
  test("only one single-select question", () => {
    expect(answerable(pending())).toBe(true);
    expect(answerable(pending({ multiSelect: true }))).toBe(false);
    const two = pending();
    two.questions.push(two.questions[0]);
    expect(answerable(two)).toBe(false);
  });
});

describe("onScreen", () => {
  const screen = "\x1b[1mWhich colour should it\x1b[0m\n be?\n 1. Red\n 2. Blue\n 3. Type something";
  test("shows the question and every option", () => {
    expect(onScreen(screen, pending())).toBe(true);
  });
  test("a screen without an option is another prompt", () => {
    expect(onScreen("Which colour should it be?\n 1. Red", pending())).toBe(false);
    expect(onScreen("$ ls", pending())).toBe(false);
  });
});

describe("staleAsks", () => {
  const agent = (address, status, since, app = "claude-code") => ({ address, status, since, app });
  test("asks for a new wait, again for an empty answer, drops ended waits", () => {
    const known = new Map([
      ["t1", { since: 5, pending: pending() }],
      ["t2", { since: 5, pending: null }],
      ["t3", { since: 5, pending: pending() }],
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
    const known = new Map([["t1", { since: 5, pending: pending() }]]);
    expect(staleAsks(known, [agent("t1", "blocked", 6)]).ask).toEqual(["t1"]);
  });
});
