import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Scope, Stream } from "effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import type { Item } from "./attention.ts";
import { AttentionList, desktopAnnouncer, watch, type Announcer } from "./index.ts";

const settle = Effect.sleep("30 millis");

const snapshot = (...terminals: ReadonlyArray<object>) => JSON.stringify({ terminals });
const status = (terminal: string, state: string, extra: object = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: { type: "status", terminal, data: { status: { state }, ...extra }, seq: 1 },
  });

describe("the list of agents waiting", () => {
  test("shows one row per item, and a click flies to that terminal's card", async () => {
    const items: ReadonlyArray<Item> = [
      { address: "t7", urgency: "blocked", title: "alpha / 1", since: 1 },
      { address: "t9", urgency: "done", title: "beta / 1", since: 2 },
    ];
    const commands: Array<unknown> = [];
    const patches: Array<Op> = [];
    const wire = makeWireHost((ops) => patches.push(...ops));
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(
      viewOf("agent-attention", "hud.right", AttentionList(Stream.make(items)))
        .mount(wire, {
          command: (command) => Effect.sync(() => void commands.push(command)),
          ...NO_CANVAS,
        })
        .pipe(Effect.provideService(Scope.Scope, scope)),
    );
    await Effect.runPromise(settle);
    const texts = patches.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? [op.text] : [],
    );
    expect(texts).toContain("agents waiting: 2");
    expect(texts).toContain("blocked  alpha / 1");
    expect(texts).toContain("done  beta / 1");
    const buttons = patches.flatMap((op) =>
      op._tag === "Create" && op.tag === "button" ? [op.id] : [],
    );
    expect(buttons).toHaveLength(2);
    wire.event(buttons[1]!, "click", {});
    await Effect.runPromise(settle);
    expect(commands).toEqual([{ _tag: "FocusTerminal", address: "t9" }]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});

describe("watching hc events", () => {
  test("announces a terminal once as it begins to need the operator, and lists it oldest first", async () => {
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
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
        yield* watch(Stream.fromIterable(lines), waiting, announcer);
        return yield* SubscriptionRef.get(waiting);
      }),
    );
    expect(raised).toEqual(["t2:blocked", "t2:done"]);
    expect(result.map((item) => [item.address, item.urgency])).toEqual([
      ["t1", "blocked"],
      ["t2", "done"],
    ]);
  });

  test("a repeated snapshot, as after a reconnect, does not announce again", async () => {
    const raised: Array<string> = [];
    const announcer: Announcer = { raise: (item) => void raised.push(item.address) };
    const waiting = {
      address: "t1",
      turn: 0,
      status: { state: "blocked" },
      status_ms: 50,
      labels: {},
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const ref = yield* SubscriptionRef.make<ReadonlyArray<Item>>([]);
        yield* watch(
          Stream.fromIterable([snapshot(), snapshot(waiting), snapshot(waiting)]),
          ref,
          announcer,
        );
      }),
    );
    expect(raised).toEqual(["t1"]);
  });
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
