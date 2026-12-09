import { describe, expect, test } from "bun:test";
import { findingsOf, findingText } from "./findings.js";
import { POWER } from "./power-fixture.js";

const block = (id, kind) => ({ id, kind, x: 0, y: 0, w: 100, h: 40 });
const waiting = (node, n) =>
  Array.from({ length: n }, () => ({ node, state: "waiting", lane: "active" }));
const stat = (node, perHour, p50 = null, p90 = p50) => ({
  project: "p",
  node,
  passed: 1,
  perHour,
  time: p50 === null ? null : { p50, p90, total: p50 * 3, coverage: { covered: 3, of: 3 } },
});
const view = (blocks, byRung = []) => ({ blocks, waste: { byRung } });
const line = (drawing, tokens = []) => ({ project: "p", drawing, tokens });
const drawing = { blocks: [block("author", "agent"), block("verify", "check")] };

describe("findingsOf", () => {
  test("a check whose p50 reaches the threshold is slow, with the time its runs took and its queue", () => {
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
        total: 24,
        runs: 3,
        waiting: 3,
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
    total: 150,
    runs: 12,
    waiting: 3,
  };
  const bottleneck = {
    kind: "bottleneck",
    project: "p",
    block: "author",
    waiting: 4,
    perHour: 2,
    clearsInHours: 2,
  };

  test("a slow check names its time, what its runs took in all, and its queue", () => {
    expect(findingText(slow)).toBe(
      "verify in foreman takes 8 min (p90 14 min): 2.5 h over 12 runs; 3 tasks wait",
    );
    expect(findingText({ ...slow, total: 40, runs: 5, waiting: 1 })).toBe(
      "verify in foreman takes 8 min (p90 14 min): 40 min over 5 runs; 1 task waits",
    );
    expect(findingText({ ...slow, runs: 1, total: 8, waiting: 0 })).toBe(
      "verify in foreman takes 8 min (p90 14 min): 8 min over 1 run",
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

describe("findingsOf with power", () => {
  const hogs = (power) => findingsOf(null, [], power).filter((one) => one.kind === "hog");
  const GiB = 1024 ** 3;
  const calm = { ...POWER, machine: { ...POWER.machine, psi: { some: 1, full: 0 } } };

  test("a task over its share of the machine is a hog, and its line is not named twice", () => {
    expect(hogs(POWER)).toEqual([
      {
        kind: "hog",
        scope: "task",
        name: "ts-ed85e7",
        project: "foreman",
        pss: POWER.tasks[0].pss,
        share: POWER.tasks[0].pss / POWER.machine.total,
        brownout: true,
      },
    ]);
  });

  test("a line over its share with no hog task inside is a hog itself", () => {
    const power = {
      ...calm,
      tasks: [{ task: "a", project: "p", pss: 2 * GiB, cpu: 0 }],
      projects: [{ project: "p", pss: 9 * GiB, cpu: 0 }],
    };
    expect(hogs(power).map((one) => [one.scope, one.name, one.brownout])).toEqual([
      ["line", "p", false],
    ]);
  });

  test("under pressure the top consumer is named even below the share", () => {
    const power = {
      ...POWER,
      tasks: [
        { task: "a", project: "p", pss: 2 * GiB, cpu: 0 },
        { task: "b", project: "p", pss: GiB, cpu: 0 },
      ],
      projects: [{ project: "p", pss: 3 * GiB, cpu: 0 }],
    };
    expect(hogs(power).map((one) => [one.name, one.brownout])).toEqual([["a", true]]);
    expect(hogs({ ...power, machine: calm.machine })).toEqual([]);
  });

  test("a leftover over the minimum is a finding; a small one is not", () => {
    const small = { ...POWER.leftovers[0], pid: 9, pss: 10 * 1024 ** 2 };
    const found = findingsOf(null, [], { ...calm, leftovers: [POWER.leftovers[0], small] });
    expect(found.filter((one) => one.kind === "leftover")).toEqual([
      { kind: "leftover", ...POWER.leftovers[0] },
    ]);
  });

  test("no power gives no power findings", () => {
    expect(findingsOf(null, [], null)).toEqual([]);
  });
});

describe("findingText for power", () => {
  test("a hog says its size and share, and the pressure when there is some", () => {
    const hog = {
      kind: "hog",
      scope: "task",
      name: "ts-1",
      project: "p",
      pss: 6 * 1024 ** 3,
      share: 0.4,
      brownout: false,
    };
    expect(findingText(hog)).toBe("ts-1 in p holds 6 GB, 40% of the machine");
    expect(findingText({ ...hog, brownout: true })).toBe(
      "ts-1 in p holds 6 GB, 40% of the machine, while memory is under pressure",
    );
    expect(findingText({ ...hog, scope: "line", name: "p", project: "p" })).toBe(
      "line p holds 6 GB, 40% of the machine",
    );
  });

  test("a leftover says what runs, how big, and where", () => {
    expect(findingText({ kind: "leftover", ...POWER.leftovers[0] })).toBe(
      "bun (3.4 GB) still runs in ts-9f01aa after its terminal ended",
    );
    expect(findingText({ kind: "leftover", ...POWER.leftovers[0], task: null, project: "p" })).toBe(
      "bun (3.4 GB) still runs in p after its terminal ended",
    );
  });
});
