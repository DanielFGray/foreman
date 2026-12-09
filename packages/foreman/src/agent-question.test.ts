import { describe, expect, test } from "bun:test";
import { pendingQuestionOf, projectFolderOf, sessionOf } from "./agent-question.ts";

const ask = (id: string, questions: unknown, extra: object = {}) =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions } }] },
    ...extra,
  });
const answer = (id: string) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "answered" }] },
  });
const colour = [
  {
    question: "Which colour?",
    header: "Colour",
    multiSelect: false,
    options: [{ label: "Red", description: "warm" }, { label: "Blue" }],
  },
];

describe("pendingQuestionOf", () => {
  test("reads an unanswered question with its options", () => {
    const pending = pendingQuestionOf(ask("a", colour));
    expect(pending?.toolUseId).toBe("a");
    expect(pending?.questions[0]?.options).toEqual([
      { label: "Red", description: "warm" },
      { label: "Blue", description: "" },
    ]);
  });

  test("an answered question is not pending", () => {
    expect(pendingQuestionOf([ask("a", colour), answer("a")].join("\n"))).toBeNull();
  });

  test("the newest unanswered question wins", () => {
    const text = [ask("a", colour), answer("a"), ask("b", colour)].join("\n");
    expect(pendingQuestionOf(text)?.toolUseId).toBe("b");
  });

  test("skips a cut first line, a broken line and sub-agent questions", () => {
    const text = ['{"type":"assis', "not json", ask("s", colour, { isSidechain: true })].join("\n");
    expect(pendingQuestionOf(text)).toBeNull();
  });

  test("a call with no usable questions is not a question", () => {
    expect(pendingQuestionOf(ask("a", []))).toBeNull();
  });
});

describe("sessionOf", () => {
  test("finds the resumed or given session", () => {
    expect(sessionOf(["claude", "--resume", "abc"])).toBe("abc");
    expect(sessionOf(["claude", "--session-id=xyz"])).toBe("xyz");
    expect(sessionOf(["claude", "--no-chrome"])).toBeNull();
  });
});

describe("projectFolderOf", () => {
  test("turns every other character into a dash", () => {
    expect(projectFolderOf("/srv/app.one/x_y")).toBe("-srv-app-one-x-y");
  });
});
