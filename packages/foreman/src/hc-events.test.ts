import { describe, expect, test } from "@effect/vitest";
import { hcEventWake, NOTHING_KNOWN, type Known } from "./hc-events.ts";

const snapshot = JSON.stringify({
  seq: 1,
  terminals: [
    {
      address: "t1",
      status: { state: "working" },
      labels: { "fm.task": "ts-1", "herdr.seen": "1" },
    },
    { address: "t2", status: null, labels: {} },
  ],
});
const event = (type: string, terminal: string, data: object) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, data, seq: 2 } });
const status = (terminal: string, state: string, msg: string) =>
  event("status", terminal, { status: { state, msg }, records: {} });

/** Feeds lines in turn and answers each line's wake. */
const feed = (lines: ReadonlyArray<string>, start: Known = NOTHING_KNOWN) => {
  let known = start;
  return lines.map((line) => {
    const [next, wake] = hcEventWake(known, line);
    known = next;
    return wake;
  });
};

describe("hcEventWake", () => {
  test("a snapshot wakes, since a (re)started stream may have missed changes", () => {
    expect(feed([snapshot])).toEqual([true]);
  });

  test("a heartbeat and a title do not wake", () => {
    const heartbeat = JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 3 } });
    expect(feed([snapshot, heartbeat, event("title", "t1", { title: "x" })])).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("a status message that keeps the state does not wake; a new state does", () => {
    expect(
      feed([snapshot, status("t1", "working", "reading"), status("t1", "blocked", "asking")]),
    ).toEqual([true, false, true]);
  });

  test("a terminal's first status wakes", () => {
    expect(feed([snapshot, status("t2", "working", "hi")])).toEqual([true, true]);
  });

  test("a turn wakes only when it changes the state", () => {
    expect(
      feed([
        snapshot,
        event("turn", "t1", { state: "working", turn: 4 }),
        event("turn", "t1", { state: "idle", turn: 5 }),
      ]),
    ).toEqual([true, false, true]);
  });

  test("a label set that differs only in herdr.seen does not wake", () => {
    const same = event("labels", "t1", { labels: { "fm.task": "ts-1", "herdr.seen": "9" } });
    const moved = event("labels", "t1", { labels: { "fm.task": "ts-2", "herdr.seen": "9" } });
    expect(feed([snapshot, same, moved])).toEqual([true, false, true]);
  });

  test("created, finished, removed, lost and doc events wake", () => {
    const types = [
      "created",
      "finished",
      "removed",
      "lost",
      "restarted",
      "keep",
      "foreground",
      "doc",
    ];
    expect(feed([snapshot, ...types.map((type) => event(type, "t1", {}))])).toEqual([
      true,
      ...types.map(() => true),
    ]);
  });

  test("a removed terminal is forgotten, so its next status wakes", () => {
    expect(feed([snapshot, event("removed", "t1", {}), status("t1", "working", "back")])).toEqual([
      true,
      true,
      true,
    ]);
  });

  test("a line it cannot read wakes, and a blank line does not", () => {
    expect(feed(["not json", "[]", "", event("future", "t1", {})])).toEqual([
      true,
      true,
      false,
      true,
    ]);
  });
});
