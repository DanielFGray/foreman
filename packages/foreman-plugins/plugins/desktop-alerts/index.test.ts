import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, test } from "@effect/vitest";
import { Effect, Stream } from "effect";
import type { Item } from "../../src/attention.ts";
import { announce, desktopAnnouncer } from "./index.ts";

const item = (address: string, key: string): Item => ({
  address,
  urgency: "blocked",
  key,
  title: address,
  since: 1,
});

it.effect("announces each new wait once, and nothing that already waited at the start", () =>
  Effect.gen(function* () {
    const raised: Array<string> = [];
    const old = item("t1", "blocked@1");
    const fresh = item("t2", "blocked@2");
    yield* announce(
      // hc sends the same list again after a reconnect.
      Stream.make([old], [old, fresh], [old, fresh], [old], [old, item("t2", "blocked@3")]),
      { raise: ({ address, key }) => void raised.push(`${address} ${key}`) },
    );
    expect(raised).toEqual(["t2 blocked@2", "t2 blocked@3"]);
  }),
);

test("desktop channels follow edits independently on the next arrival", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-options-"));
  try {
    const calls: string[][] = [];
    const desktop = desktopAnnouncer((args) => calls.push(args), dir);
    const raise = () => {
      desktop.raise({ address: "t1", urgency: "done", key: "done@1", title: "test", since: 1 });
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
