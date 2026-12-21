import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Stream } from "effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { fold, queueOf, type Item } from "./attention.ts";
import { desktopAnnouncer, watch, type Announcer } from "./index.ts";

const snapshot = (...terminals: ReadonlyArray<object>) => JSON.stringify({ terminals });
const status = (terminal: string, state: string, extra: object = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: { type: "status", terminal, data: { status: { state }, ...extra }, seq: 1 },
  });

describe("watching hc events", () => {
  it.live(
    "announces a terminal once as it begins to need the operator, and lists it oldest first",
    () =>
      Effect.gen(function* () {
        const raised: Array<string> = [];
        const announcer: Announcer = {
          raise: (item) => void raised.push(`${item.address}:${item.urgency}`),
        };
        const lines = [
          // The snapshot is the baseline: t1 already waits and is not announced.
          snapshot(
            { address: "t1", turn: 0, status: { state: "blocked" }, status_ms: 50, labels: {} },
            { address: "t2", turn: 0, status: { state: "working" }, status_ms: 10, labels: {} },
          ),
          status("t2", "blocked", { status_ms: 100 }),
          status("t2", "blocked", { status_ms: 100 }),
          status("t2", "working", { status_ms: 120 }),
          status("t2", "done", { status_ms: 130, turn: 1 }),
        ];
        const result = yield* Effect.gen(function* () {
          const waiting = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
          yield* watch(Stream.fromIterable(lines), waiting, announcer);
          return yield* SubscriptionRef.get(waiting);
        });
        expect(raised).toEqual(["t2:blocked", "t2:done"]);
        expect(result.map((item) => [item.address, item.urgency])).toEqual([
          ["t1", "blocked"],
          ["t2", "done"],
        ]);
      }),
  );

  it.live("a repeated snapshot, as after a reconnect, does not announce again", () =>
    Effect.gen(function* () {
      const raised: Array<string> = [];
      const announcer: Announcer = { raise: (item) => void raised.push(item.address) };
      const waiting = {
        address: "t1",
        turn: 0,
        status: { state: "blocked" },
        status_ms: 50,
        labels: {},
      };
      yield* Effect.gen(function* () {
        const ref = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
        yield* watch(
          Stream.fromIterable([snapshot(), snapshot(waiting), snapshot(waiting)]),
          ref,
          announcer,
        );
      });
      expect(raised).toEqual(["t1"]);
    }),
  );
});

test("desktop channels follow edits independently on the next arrival", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-options-"));
  try {
    const calls: string[][] = [];
    const desktop = desktopAnnouncer((args) => calls.push(args), dir);
    const raise = () => {
      desktop.raise({ address: "t1", urgency: "done", title: "test", since: 1 });
      return calls.splice(0);
    };
    const edit = (options: string) => writeFileSync(join(dir, "options.json"), options);
    expect(raise().map((args) => args[0])).toEqual(["notify-send", "canberra-gtk-play"]);
    edit('{"alerts.notifications":false}');
    expect(raise()).toEqual([["canberra-gtk-play", "--id", "complete"]]);
    edit('{"alerts.sounds":false}');
    const notice = raise();
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain("--hint=boolean:suppress-sound:true");
    edit('{"alerts.notifications":false,"alerts.sounds":false}');
    expect(raise()).toEqual([]);
    edit("{");
    expect(raise()).toEqual([]);
    edit("{}");
    expect(raise()).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a terminal with the checkup label is marked as the checkup", () => {
  const line = JSON.stringify({
    terminals: [
      { address: "t1", status: { state: "blocked" }, labels: { "fm.checkup": "2026-01-02" } },
      { address: "t2", status: { state: "blocked" }, labels: {} },
    ],
  });
  expect(queueOf(fold(new Map(), line)).map((item) => [item.address, item.checkup])).toEqual([
    ["t1", true],
    ["t2", undefined],
  ]);
});
