import { describe, expect, test } from "bun:test";
import { sectionsOf, verbsOf } from "./evidence.js";

const evidence = {
  id: "ts-1",
  project: "p",
  title: "Do it",
  summary: "done",
  branch: "foreman/ts-1",
  base: "abc",
  commits: [{ sha: "0123456789", subject: "feat: a" }],
  moreCommits: 2,
  files: [
    { path: "a.ts", added: 3, removed: 1 },
    { path: "b.png", added: null, removed: null },
  ],
  moreFiles: 0,
  pr: { number: 7, url: "https://x/7", state: "open", checks: "passing", waiting: null },
  verdicts: [{ reviewer: "opus", verdict: "approved", commit: "fedcba9876" }],
};

describe("verbsOf", () => {
  test("accept is approve at a gate, adopt for an unreviewed branch", () => {
    expect(verbsOf(["approve"]).accept.action).toEqual({ _tag: "approve" });
    expect(verbsOf(["adopt"]).accept.action).toEqual({ _tag: "adopt" });
  });
  test("send back is reject at a gate, and asks for notes", () => {
    const { sendBack } = verbsOf(["approve", "reject"]);
    expect(sendBack.action).toEqual({ _tag: "reject" });
    expect(sendBack.needsNotes).toBe(true);
  });
  test("a gate no review put the task at offers no send back", () => {
    expect(verbsOf(["approve", "release"]).sendBack).toBeNull();
  });
  test("a task that offers neither has neither", () => {
    expect(verbsOf(["focus"])).toEqual({ accept: null, sendBack: null });
  });
});

describe("sectionsOf", () => {
  test("shows each kind of proof", () => {
    const sections = sectionsOf(evidence);
    expect(sections.map((s) => s.title)).toEqual([
      "summary",
      "commits on foreman/ts-1",
      "files changed",
      "pull request",
      "reviews",
    ]);
    expect(sections[1]).toEqual({
      title: "commits on foreman/ts-1",
      lines: ["0123456 feat: a"],
      more: "and 2 more",
    });
    expect(sections[2].lines).toEqual(["+3 -1  a.ts", "binary  b.png"]);
    expect(sections[3].lines[0]).toBe("#7 open, checks passing  https://x/7");
    expect(sections[4].lines).toEqual(["opus: approved on fedcba9"]);
  });
  test("an empty branch reads as none, with no pull request or review sections", () => {
    const sections = sectionsOf({
      ...evidence,
      summary: null,
      branch: null,
      commits: [],
      moreCommits: 0,
      files: [],
      pr: null,
      verdicts: [],
    });
    expect(sections).toEqual([
      { title: "commits", lines: ["none"], more: null },
      { title: "files changed", lines: ["none"], more: null },
    ]);
  });
});
