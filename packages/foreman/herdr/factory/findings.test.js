import { describe, expect, test } from "bun:test";
import { findingsOf, findingText } from "./findings.js";

const block = (id, kind) => ({ id, kind, x: 0, y: 0, w: 100, h: 40 });
const waiting = (node, n) =>
  Array.from({ length: n }, () => ({ node, state: "waiting", lane: "active" }));
const stat = (node, perHour, p50 = null, p90 = p50) => ({
  project: "p",
  node,
  passed: 1,
  perHour,
  time: p50 === null ? null : { p50, p90, coverage: { covered: 3, of: 3 } },
});
const view = (blocks, byRung = []) => ({ blocks, waste: { byRung } });
const line = (drawing, tokens = []) => ({ project: "p", drawing, tokens });
const drawing = { blocks: [block("author", "agent"), block("verify", "check")] };

describe("findingsOf", () => {
  test("a check whose p50 reaches the threshold is slow, and says what its queue costs", () => {
    const found = findingsOf(view([stat("verify", 2, 8, 14)]), [
      line(drawing, waiting("verify", 3)),
    ]);
    expect(found.filter((one) => one.kind === "slow-check")).toEqual([
      {
        kind: "slow-check",
        project: "p",
        block: "verify",
        p50: 8,
        p90: 14,
        waiting: 3,
        waitingMinutes: 24,
      },
    ]);
  });

  test("a quick check, an agent block and a check with no time are not slow checks", () => {
    const stats = [stat("verify", 2, 1), stat("author", 1, 30), stat("other", 1)];
    expect(findingsOf(view(stats), [line(drawing)])).toEqual([]);
    expect(findingsOf(view([stat("verify", 2)]), [line(drawing)])).toEqual([]);
  });

  test("a bottleneck needs a queue worth naming, and says how long it takes to clear", () => {
    const one = findingsOf(view([stat("author", 2)]), [line(drawing, waiting("author", 1))]);
    expect(one).toEqual([]);
    const many = findingsOf(view([stat("author", 2)]), [line(drawing, waiting("author", 4))]);
    expect(many).toEqual([
      {
        kind: "bottleneck",
        project: "p",
        block: "author",
        waiting: 4,
        perHour: 2,
        clearsInHours: 2,
      },
    ]);
  });

  test("a bottleneck at rate zero never clears", () => {
    const [found] = findingsOf(view([]), [line(drawing, waiting("author", 3))]);
    expect(found.clearsInHours).toBeNull();
  });

  test("a rung that failed often enough is waste; a rare failure or a small sample is not", () => {
    const byRung = [
      { rung: "cheap", ended: 10, failed: 4 },
      { rung: "good", ended: 20, failed: 1 },
      { rung: "new", ended: 2, failed: 2 },
    ];
    expect(findingsOf(view([], byRung), [])).toEqual([
      { kind: "waste", rung: "cheap", ended: 10, failed: 4 },
    ]);
  });

  test("no production answer, or a line with no drawing, gives no findings", () => {
    expect(findingsOf(null, [line(drawing)])).toEqual([]);
    expect(findingsOf(view([stat("verify", 2, 9)]), [line(undefined)])).toEqual([]);
  });
});

describe("findingText", () => {
  const slow = {
    kind: "slow-check",
    project: "foreman",
    block: "verify",
    p50: 8,
    p90: 14,
    waiting: 3,
    waitingMinutes: 24,
  };
  const bottleneck = {
    kind: "bottleneck",
    project: "p",
    block: "author",
    waiting: 4,
    perHour: 2,
    clearsInHours: 2,
  };

  test("a slow check names its time and what its queue costs", () => {
    expect(findingText(slow)).toBe(
      "verify in foreman takes 8 min (p90 14 min); 3 tasks wait, about 24 min of checks",
    );
    expect(findingText({ ...slow, waiting: 1, waitingMinutes: 8 })).toBe(
      "verify in foreman takes 8 min (p90 14 min); 1 task waits, about 8 min of checks",
    );
    expect(findingText({ ...slow, waiting: 0, waitingMinutes: 0 })).toBe(
      "verify in foreman takes 8 min (p90 14 min)",
    );
  });

  test("a bottleneck names its queue and how long it takes to clear", () => {
    expect(findingText(bottleneck)).toBe(
      "author in p is the bottleneck: 4 tasks wait, about 2 h to clear",
    );
    expect(findingText({ ...bottleneck, waiting: 1, perHour: 0, clearsInHours: null })).toBe(
      "author in p is the bottleneck: 1 task waits and nothing has finished in this range",
    );
  });

  test("waste names the rung and its failures", () => {
    expect(findingText({ kind: "waste", rung: "cheap", ended: 10, failed: 4 })).toBe(
      "rung cheap failed 4 of 10 runs",
    );
  });
});
