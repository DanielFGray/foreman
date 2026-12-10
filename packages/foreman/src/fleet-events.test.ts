import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import type { ParkRecord, RunRecord } from "tasks";
import { fleetEventsOf } from "./fleet-events.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 12, minute));

const run = (over: Partial<RunRecord>): RunRecord => ({
  id: 1,
  project: "p",
  task: "ts-1",
  work: "build",
  rung: Option.some("cheap"),
  model: Option.some("m"),
  node: Option.some("author"),
  commit: Option.none(),
  ending: Option.none(),
  outcome: Option.none(),
  rounds: Option.none(),
  notes: Option.none(),
  startedAt: Option.some(at(0)),
  closedAt: Option.none(),
  costUsd: Option.none(),
  activeMinutes: Option.none(),
  tokens: Option.none(),
  ...over,
});

const closed = (over: Partial<RunRecord>) =>
  run({ closedAt: Option.some(at(5)), outcome: Option.some("handed-off"), ...over });

const kinds = (runs: ReadonlyArray<RunRecord>, parks: ReadonlyArray<ParkRecord> = []) =>
  fleetEventsOf(runs, parks, () => null).map((event) => event.kind);

describe("fleetEventsOf", () => {
  test("an open run is a dispatch", () => {
    const [event] = fleetEventsOf([run({})], [], (task) => (task === "ts-1" ? "term-9" : null));
    expect(event).toEqual({
      id: "run:1:dispatched",
      at: at(0).toISOString(),
      kind: "dispatched",
      subject: { task: "ts-1", project: "p", terminal: "term-9" },
      text: "ts-1 dispatched to cheap at author",
    });
  });

  test("a closed run gives its dispatch, then what its ending was", () => {
    expect(kinds([closed({ ending: Option.some("done") })])).toEqual(["dispatched", "returned"]);
    expect(kinds([closed({ ending: Option.some("walled") })])).toEqual(["dispatched", "wall"]);
    expect(kinds([closed({ work: "review", ending: Option.some("approved") })])).toEqual([
      "dispatched",
      "decided",
    ]);
    expect(
      kinds([closed({ ending: Option.some("done"), outcome: Option.some("committed") })]),
    ).toEqual(["dispatched", "landed"]);
  });

  test("a run that stopped with no exit is not an event beyond its dispatch", () => {
    for (const ending of ["stopped", "vanished", "released", "canceled"]) {
      expect(kinds([closed({ ending: Option.some(ending) })])).toEqual(["dispatched"]);
    }
  });

  test("an operator's verdict has no rung, so it is a decision with no dispatch", () => {
    const verdict = closed({
      work: "review",
      rung: Option.none(),
      ending: Option.some("approved"),
    });
    const events = fleetEventsOf([verdict], [], () => null);
    expect(events.map((event) => event.kind)).toEqual(["decided"]);
    expect(events[0]?.text).toBe("ts-1: operator at author decided approved");
  });

  test("a park is an event with its reason on one line", () => {
    const park: ParkRecord = {
      task: "ts-2",
      project: "q",
      reason: "every rung\nhas failed",
      at: at(3),
    };
    const [event] = fleetEventsOf([], [park], () => null);
    expect(event).toMatchObject({
      kind: "parked",
      subject: { task: "ts-2", project: "q" },
      text: "ts-2 needs you: every rung has failed",
    });
  });

  test("events come oldest first, and only the newest `limit` stay", () => {
    const runs = [
      closed({
        id: 1,
        startedAt: Option.some(at(0)),
        closedAt: Option.some(at(5)),
        ending: Option.some("done"),
      }),
      run({ id: 2, task: "ts-2", startedAt: Option.some(at(7)) }),
    ];
    expect(fleetEventsOf(runs, [], () => null).map((event) => event.at)).toEqual([
      at(0).toISOString(),
      at(5).toISOString(),
      at(7).toISOString(),
    ]);
    expect(fleetEventsOf(runs, [], () => null, 2).map((event) => event.id)).toEqual([
      "run:1:returned",
      "run:2:dispatched",
    ]);
  });
});
