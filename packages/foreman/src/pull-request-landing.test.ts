import { describe, expect, test } from "@effect/vitest";
import type { RequiredChecks } from "./github.ts";
import { openLandingOf } from "./pull-request-landing.ts";

const open = (mergeState: string, verdict: RequiredChecks["verdict"]) =>
  openLandingOf(
    {
      _tag: "Open",
      pr: {
        number: 7,
        url: "https://github.com/o/r/pull/7",
        state: "OPEN",
        head: "c1",
        base: "main",
        mergeState,
        reviewed: ["c1"],
      },
      checks: { verdict, output: "" },
    },
    "c1",
  );

describe("what an open pull request's merge waits on", () => {
  test("a branch behind its base waits on its checks while they are pending", () => {
    expect(open("BEHIND", "pending")).toMatchObject({ _tag: "Waits", on: "checks" });
  });

  test("a branch behind its base with its checks passed waits to be brought up to date", () => {
    expect(open("BEHIND", "pass")).toEqual({
      _tag: "Waits",
      review: false,
      on: "behind",
      why: "pull request #7 must be brought up to date with its base",
    });
  });

  test("any other state GitHub does not merge waits on GitHub", () => {
    expect(open("BLOCKED", "pass")).toMatchObject({ _tag: "Waits", on: "github" });
  });
});
