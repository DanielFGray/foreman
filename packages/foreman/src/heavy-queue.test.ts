import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { HELD_ENV, STOPGAP_HELD_ENV, readQueue, withHeavySlot } from "./heavy-queue.ts";
import type { HeavyRunRow } from "./heavy.ts";
import { ticketName } from "./heavy.ts";

// Real flock on a scratch runtime directory: the stopgap's lock name is made
// there, never in the operator's own runtime directory.
let runtime: string;
const saved = {
  held: process.env[HELD_ENV],
  stopgap: process.env[STOPGAP_HELD_ENV],
};

beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "foreman-heavy-"));
  delete process.env[HELD_ENV];
  delete process.env[STOPGAP_HELD_ENV];
});

afterEach(() => {
  rmSync(runtime, { recursive: true, force: true });
  for (const [name, value] of [
    [HELD_ENV, saved.held],
    [STOPGAP_HELD_ENV, saved.stopgap],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const HOLD_MS = 500;

/** One run that holds its slot for `HOLD_MS` and reports when it started and ended. */
const run = (slots: number, name: string, log: Array<string>, rows: Array<HeavyRunRow> = []) =>
  withHeavySlot(
    {
      argv: [name],
      cwd: runtime,
      label: null,
      runtime,
      slots: Effect.succeed(slots),
      say: (text) => log.push(`${name} says ${text}`),
      record: (row) => Effect.sync(() => void rows.push(row)),
    },
    () =>
      Effect.gen(function* () {
        log.push(`${name} start ${Date.now()}`);
        yield* Effect.sleep(HOLD_MS);
        log.push(`${name} end ${Date.now()}`);
        return 0;
      }),
    (code) => code,
  );

const stamp = (log: ReadonlyArray<string>, name: string, kind: "start" | "end") =>
  Number(log.find((line) => line.startsWith(`${name} ${kind} `))!.split(" ")[2]);

const startOrder = (log: ReadonlyArray<string>) =>
  log.filter((line) => line.includes(" start ")).map((line) => line.split(" ")[0]);

describe("withHeavySlot", () => {
  test("with one slot the second run waits for the first and says who runs", async () => {
    const log: Array<string> = [];
    await Effect.runPromise(
      Effect.all([run(1, "a", log), Effect.sleep(100).pipe(Effect.andThen(run(1, "b", log)))], {
        concurrency: "unbounded",
      }),
    );
    expect(stamp(log, "b", "start")).toBeGreaterThanOrEqual(stamp(log, "a", "end"));
    const said = log.find((line) => line.startsWith("b says"))!;
    expect(said).toContain("position 1 of 1");
    expect(said).toContain("a");
  });

  test("with two slots both run at once", async () => {
    const log: Array<string> = [];
    await Effect.runPromise(
      Effect.all([run(2, "a", log), Effect.sleep(100).pipe(Effect.andThen(run(2, "b", log)))], {
        concurrency: "unbounded",
      }),
    );
    expect(stamp(log, "b", "start")).toBeLessThan(stamp(log, "a", "end"));
  });

  test("waiters take the slot in the order they arrived", async () => {
    const log: Array<string> = [];
    const later = (ms: number, name: string) =>
      Effect.sleep(ms).pipe(Effect.andThen(run(1, name, log)));
    await Effect.runPromise(
      Effect.all([run(1, "a", log), later(80, "b"), later(160, "c"), later(240, "d")], {
        concurrency: "unbounded",
      }),
    );
    expect(startOrder(log)).toEqual(["a", "b", "c", "d"]);
  });

  test("a ticket of a dead process does not hold the line", async () => {
    mkdirSync(join(runtime, "foreman-heavy", "queue"), { recursive: true });
    writeFileSync(
      join(runtime, "foreman-heavy", "queue", ticketName(1, 2_000_000_000, "dead")),
      JSON.stringify({ pid: 2_000_000_000, cwd: "/", since: "t", command: "x", label: null }),
    );
    const log: Array<string> = [];
    await Effect.runPromise(run(1, "a", log));
    expect(log.some((line) => line.startsWith("a end"))).toBe(true);
  });

  test("a run records one row and leaves no holder or ticket behind", async () => {
    const rows: Array<HeavyRunRow> = [];
    await Effect.runPromise(run(1, "a", [], rows));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "a", exitCode: 0, cwd: runtime });
    expect(rows[0]!.wallMinutes).toBeGreaterThan(0);
    const view = readQueue(runtime, 1, []);
    expect(view.running).toEqual([]);
    expect(view.waiting).toEqual([]);
  });

  test("while it runs the holder is readable", async () => {
    const during = await Effect.runPromise(
      withHeavySlot(
        {
          argv: ["bun", "test"],
          cwd: runtime,
          label: "gate",
          runtime,
          slots: Effect.succeed(1),
          say: () => {},
          record: () => Effect.void,
        },
        () => Effect.sync(() => readQueue(runtime, 1, []).running.length),
        () => 0,
      ),
    );
    expect(during).toBe(1);
  });

  test("a call inside a held slot runs at once and records nothing", async () => {
    process.env[HELD_ENV] = "1";
    const rows: Array<HeavyRunRow> = [];
    const log: Array<string> = [];
    await Effect.runPromise(
      Effect.all([run(1, "a", log, rows), run(1, "b", log, rows)], { concurrency: "unbounded" }),
    );
    expect(stamp(log, "b", "start")).toBeLessThan(stamp(log, "a", "end"));
    expect(rows).toEqual([]);
  });

  test("honours the stopgap's held marker too", async () => {
    process.env[STOPGAP_HELD_ENV] = "1";
    const rows: Array<HeavyRunRow> = [];
    await Effect.runPromise(run(1, "a", [], rows));
    expect(rows).toEqual([]);
  });

  test("slot 0 is the stopgap's lock file, so a holder there makes a run wait", async () => {
    const lock = join(runtime, "heavy-run.lock");
    const holder = Bun.spawn(["flock", lock, "sleep", "1"], { stdout: "ignore" });
    await Bun.sleep(150);
    const log: Array<string> = [];
    const began = Date.now();
    await Effect.runPromise(run(1, "a", log));
    expect(stamp(log, "a", "start") - began).toBeGreaterThan(500);
    await holder.exited;
  });
});
