import { describe, expect, test } from "@effect/vitest";
import { Effect, Schema as S } from "effect";
import { HEAVY } from "foreman-herdr/heavy-fixture";
import { recentHeavyRuns, recordHeavyRun } from "./heavy-records.ts";
import { HeavyView } from "./heavy-view.ts";
import { Policy } from "./policy.ts";
import { scratchStore } from "./scratch-store.ts";
import {
  heavyRow,
  cpusForSlot,
  holderText,
  parseHolder,
  parseCpuList,
  parseTicket,
  scopeUnit,
  slotFile,
  slotOrder,
  summarizeRuns,
  taskOfBranch,
  ticketName,
  turnOf,
  viewOf,
  waitingMessage,
  type HeavyRunRow,
  type Ticket,
} from "./heavy.ts";

const holder = {
  pid: 4242,
  cwd: "/work/app",
  since: "2026-12-08T10:00:00.000Z",
  command: "scripts/verify",
  label: "gate",
};

describe("slotFile", () => {
  test("slot 0 is the stopgap's lock, the others live under foreman-heavy", () => {
    expect(slotFile("/run/u", 0)).toBe("/run/u/heavy-run.lock");
    expect(slotFile("/run/u", 2)).toBe("/run/u/foreman-heavy/slot-2.lock");
  });
});

describe("slotOrder", () => {
  test("tries slots that look free before slots with a live holder", () => {
    expect(slotOrder(3, new Set([0]))).toEqual([1, 2, 0]);
    expect(slotOrder(2, new Set())).toEqual([0, 1]);
  });
});

describe("CPU shares", () => {
  test("parses the kernel CPU list format", () => {
    expect(parseCpuList("0-2,5,7-8")).toEqual([0, 1, 2, 5, 7, 8]);
  });

  test("gives each slot a disjoint, even share, with remainder CPUs first", () => {
    const cpus = [2, 4, 6, 8, 10];
    const shares = [0, 1].map((slot) => cpusForSlot(cpus, 2, slot));
    expect(shares).toEqual([
      [2, 4, 6],
      [8, 10],
    ]);
    expect(new Set(shares.flat()).size).toBe(cpus.length);
  });

  test("rejects more slots than available CPUs", () => {
    expect(() => cpusForSlot([0, 1], 3, 0)).toThrow("2 available CPUs");
  });
});

describe("holders", () => {
  test("round-trips a holder through its text", () => {
    expect(parseHolder(holderText(holder))).toEqual(holder);
  });

  test("reads the stopgap's one-line holder", () => {
    expect(parseHolder("/work/lib (pid 77, since 09:41): bun run test --all\n")).toEqual({
      pid: 77,
      cwd: "/work/lib",
      since: "09:41",
      command: "bun run test --all",
      label: null,
    });
  });

  test("a line it cannot read is no holder", () => {
    expect(parseHolder("")).toBeUndefined();
    expect(parseHolder("garbage")).toBeUndefined();
    expect(parseHolder('{"pid":"x"}')).toBeUndefined();
  });
});

describe("tickets", () => {
  test("names sort oldest first, and a name keeps its order across digit counts", () => {
    const early = ticketName(9, 100, "aaaa");
    const late = ticketName(10, 5, "bbbb");
    expect(early < late).toBe(true);
  });

  test("a ticket reads back what it was written with", () => {
    const text = JSON.stringify({ pid: 5, cwd: "/w", command: "x", label: null, since: "t" });
    expect(parseTicket("0000000000001-5-abcd", text)).toEqual({
      name: "0000000000001-5-abcd",
      pid: 5,
      cwd: "/w",
      command: "x",
      label: null,
      since: "t",
    });
    expect(parseTicket("n", "not json")).toBeUndefined();
  });
});

const ticket = (name: string, pid: number): Ticket => ({
  name,
  pid,
  cwd: "/w",
  command: "x",
  label: null,
  since: "t",
});

describe("turnOf", () => {
  const alive = (pid: number) => pid !== 99;

  test("only the oldest live ticket may try the slots", () => {
    const tickets = [ticket("1-a", 1), ticket("2-b", 2), ticket("3-c", 3)];
    expect(turnOf(tickets, "1-a", alive)).toMatchObject({ position: 1, mayTry: true });
    expect(turnOf(tickets, "2-b", alive)).toMatchObject({ position: 2, mayTry: false });
    expect(turnOf(tickets, "3-c", alive)).toMatchObject({ position: 3, total: 3 });
  });

  test("a ticket whose process died is skipped and reported for removal", () => {
    const tickets = [ticket("1-a", 99), ticket("2-b", 2)];
    expect(turnOf(tickets, "2-b", alive)).toMatchObject({
      position: 1,
      mayTry: true,
      dead: ["1-a"],
    });
  });

  test("orders by name whatever order the directory listed them in", () => {
    const tickets = [ticket("2-b", 2), ticket("1-a", 1)];
    expect(turnOf(tickets, "1-a", alive).mayTry).toBe(true);
  });
});

describe("waitingMessage", () => {
  test("names the position and each run ahead", () => {
    const text = waitingMessage({
      position: 2,
      total: 2,
      slots: 1,
      running: [{ slot: 0, ...holder }],
    });
    expect(text).toContain("position 2 of 2");
    expect(text).toContain("/work/app");
    expect(text).toContain("scripts/verify");
    expect(text).toContain("gate");
  });
});

describe("naming", () => {
  test("the task of a foreman branch", () => {
    expect(taskOfBranch("foreman/ts-1d4f12")).toBe("ts-1d4f12");
    expect(taskOfBranch("main")).toBeNull();
    expect(taskOfBranch(undefined)).toBeNull();
  });

  test("a scope unit has no characters systemd rejects", () => {
    expect(scopeUnit("12-ab")).toBe("foreman-heavy-12-ab");
  });
});

describe("heavyRow", () => {
  test("measures wall and wait in minutes", () => {
    const row = heavyRow({
      startedAt: new Date("2026-12-08T10:00:00.000Z"),
      endedAt: new Date("2026-12-08T10:03:00.000Z"),
      waitedMs: 90_000,
      exitCode: 1,
      peakBytes: 2048,
      cwd: "/w/app",
      project: "app",
      task: null,
      argv: ["bun", "run", "test"],
      label: null,
      tree: null,
      prefix: "",
    });
    expect(row).toEqual({
      startedAt: "2026-12-08T10:00:00.000Z",
      endedAt: "2026-12-08T10:03:00.000Z",
      exitCode: 1,
      wallMinutes: 3,
      waitedMinutes: 1.5,
      peakBytes: 2048,
      cwd: "/w/app",
      project: "app",
      task: null,
      command: "bun run test",
      label: null,
      tree: null,
      prefix: "",
      reused: false,
    });
  });
});

const run = (over: Partial<HeavyRunRow>): HeavyRunRow => ({
  startedAt: "2026-12-08T10:00:00.000Z",
  endedAt: "2026-12-08T10:01:00.000Z",
  exitCode: 0,
  wallMinutes: 1,
  waitedMinutes: 0,
  peakBytes: null,
  cwd: "/w",
  project: "app",
  task: null,
  command: "scripts/verify",
  label: null,
  tree: null,
  prefix: null,
  reused: false,
  ...over,
});

describe("summarizeRuns", () => {
  test("gives each command its p50 time and its largest peak", () => {
    const runs = [
      run({ wallMinutes: 1, peakBytes: 100, endedAt: "2026-12-08T10:01:00.000Z" }),
      run({ wallMinutes: 9, peakBytes: 500, endedAt: "2026-12-08T11:09:00.000Z" }),
      run({ wallMinutes: 3, peakBytes: null, endedAt: "2026-12-08T12:03:00.000Z", exitCode: 2 }),
      run({ command: "bun build", wallMinutes: 2, endedAt: "2026-12-08T09:00:00.000Z" }),
    ];
    const [verify, build] = summarizeRuns(runs);
    expect(verify).toEqual({
      command: "scripts/verify",
      project: "app",
      runs: 3,
      p50Minutes: 3,
      maxPeakBytes: 500,
      lastExit: 2,
      lastAt: "2026-12-08T12:03:00.000Z",
    });
    expect(build?.maxPeakBytes).toBeNull();
  });

  test("an even count takes the mean of the middle two", () => {
    const [stat] = summarizeRuns([run({ wallMinutes: 2 }), run({ wallMinutes: 4 })]);
    expect(stat?.p50Minutes).toBe(3);
  });

  test("reads only the newest runs of a command", () => {
    const runs = Array.from({ length: 30 }, (_, i) =>
      run({
        wallMinutes: i < 10 ? 100 : 1,
        endedAt: `2026-12-08T10:${String(i).padStart(2, "0")}:00.000Z`,
      }),
    );
    expect(summarizeRuns(runs, 20)[0]?.p50Minutes).toBe(1);
  });
});

describe("viewOf", () => {
  test("lists holders by slot and waiters oldest first", () => {
    const view = viewOf({
      slots: 2,
      holders: [
        { slot: 1, ...holder, pid: 2 },
        { slot: 0, ...holder },
      ],
      tickets: [ticket("2-b", 2), ticket("1-a", 1)],
      alive: () => true,
      runs: [],
    });
    expect(view.slots).toBe(2);
    expect(view.running.map((h) => h.slot)).toEqual([0, 1]);
    expect(view.waiting.map((w) => w.pid)).toEqual([1, 2]);
  });

  test("leaves out a holder or waiter whose process died", () => {
    const view = viewOf({
      slots: 1,
      holders: [{ slot: 0, ...holder }],
      tickets: [ticket("1-a", 1)],
      alive: () => false,
      runs: [],
    });
    expect(view.running).toEqual([]);
    expect(view.waiting).toEqual([]);
  });
});

describe("the floor's view", () => {
  test("the mod's fixture decodes", () => {
    expect(() => S.decodeUnknownSync(HeavyView)(HEAVY)).not.toThrow();
  });

  test("the policy's heavy slots default to one and decode from the file", () => {
    expect(S.decodeSync(Policy)({}).heavy.slots).toBe(1);
    expect(S.decodeSync(Policy)({ heavy: { slots: 3 } }).heavy.slots).toBe(3);
    expect(() => S.decodeSync(Policy)({ heavy: { slots: 0 } })).toThrow();
  });
});

describe("heavy_runs", () => {
  test("a recorded run reads back, and only the newest of a command are read", async () => {
    const scratch = scratchStore();
    try {
      const rows = Array.from({ length: 3 }, (_, i) =>
        run({ endedAt: `2026-12-08T10:0${i}:00.000Z`, wallMinutes: i + 1, peakBytes: 100 * i }),
      );
      const read = await Effect.runPromise(
        Effect.gen(function* () {
          for (const row of rows) yield* recordHeavyRun(row);
          return yield* recentHeavyRuns(2);
        }).pipe(Effect.provide(scratch.layer)),
      );
      expect(read.map((row) => row.wallMinutes)).toEqual([3, 2]);
      expect(read[0]).toEqual(rows[2]!);
    } finally {
      scratch.cleanup();
    }
  });
});
