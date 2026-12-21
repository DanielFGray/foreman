import { describe, expect, test } from "@effect/vitest";
import { Option } from "effect";
import {
  COMMIT_CAP,
  FIELD,
  FILE_CAP,
  parseCommits,
  parseNumstat,
  summaryOf,
  verdictsOf,
} from "./task-evidence.ts";

const at = (n: number) => new Date(1_700_000_000_000 + n * 1000);

describe("parseCommits", () => {
  test("splits sha from subject, keeping a subject that holds the separator-free colon", () => {
    const log = `aaa${FIELD}feat(x): one\nbbb${FIELD}fix: two\n`;
    expect(parseCommits(log)).toEqual([
      { sha: "aaa", subject: "feat(x): one" },
      { sha: "bbb", subject: "fix: two" },
    ]);
  });
  test("an empty log has no commits", () => {
    expect(parseCommits("")).toEqual([]);
  });
  test("the caps are positive", () => {
    expect(COMMIT_CAP).toBeGreaterThan(0);
    expect(FILE_CAP).toBeGreaterThan(0);
  });
});

describe("parseNumstat", () => {
  test("reads counts and paths, binary files as null", () => {
    const text = "3\t1\tsrc/a.ts\0-\t-\timg/b.png\0\t";
    expect(parseNumstat(text)).toEqual([
      { path: "src/a.ts", added: 3, removed: 1 },
      { path: "img/b.png", added: null, removed: null },
    ]);
  });
});

describe("summaryOf", () => {
  test("prefers the last line an agent wrote over foreman's", () => {
    expect(
      summaryOf([
        { message: "report one", createdAt: at(1) },
        { message: "foreman: landed", createdAt: at(2) },
      ]),
    ).toBe("report one");
  });
  test("falls back to foreman's line, and to null with no log", () => {
    expect(summaryOf([{ message: "foreman: x", createdAt: at(1) }])).toBe("foreman: x");
    expect(summaryOf([])).toBeNull();
  });
  test("cuts a long report", () => {
    expect(summaryOf([{ message: "x".repeat(2000), createdAt: at(1) }])?.length).toBeLessThan(700);
  });
});

describe("verdictsOf", () => {
  test("lists review runs newest first, an open run as reading", () => {
    const run = (id: number, role: "author" | "review", ending: string | undefined) =>
      ({
        id,
        task: "t",
        role,
        work: role === "review" ? "review" : "build",
        session: Option.none(),
        rung: Option.some(`r${id}`),
        node: Option.none(),
        commit: Option.some(`c${id}`),
        base: Option.none(),
        ending: Option.fromNullishOr(ending),
        rounds: Option.none(),
        open: ending === undefined,
        landed: false,
        startedAt: Option.none(),
        wall: Option.none(),
        turnEndedAt: Option.none(),
      }) as const;
    expect(
      verdictsOf([
        run(1, "author", "done"),
        run(2, "review", "returned"),
        run(3, "review", undefined),
      ]),
    ).toEqual([
      { reviewer: "r3", verdict: "reading", commit: "c3" },
      { reviewer: "r2", verdict: "returned", commit: "c2" },
    ]);
  });
});
