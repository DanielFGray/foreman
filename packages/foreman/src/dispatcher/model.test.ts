import { describe, expect, test } from "@effect/vitest";
import { noAuthorBlock, notAuthored } from "./model.ts";

describe("why a hand dispatch finds no author block", () => {
  test("a project with no drawing says so, and how to draw one", () => {
    const refusal = noAuthorBlock({ _tag: "Runs", pipeline: { nodes: [] }, drawn: false }, "quill");
    expect(refusal).toEqual({ _tag: "Undrawn", project: "quill" });
    if (refusal._tag === "Started") throw new Error("a refusal starts nothing");
    expect(notAuthored(refusal)).toContain("quill has no pipeline drawn");
    expect(notAuthored(refusal)).toContain("foreman pipeline edit quill");
  });

  test("a stopped pipeline names its problems", () => {
    const refusal = noAuthorBlock({ _tag: "Stopped", problems: ["no route from a"] }, "quill");
    if (refusal._tag === "Started") throw new Error("a refusal starts nothing");
    expect(notAuthored(refusal)).toBe("quill's pipeline is stopped: no route from a");
  });

  test("a drawn, running pipeline blames the task's route", () => {
    expect(noAuthorBlock({ _tag: "Runs", pipeline: { nodes: [] }, drawn: true }, "quill")).toEqual({
      _tag: "NoAuthorBlock",
      project: "quill",
    });
  });
});
