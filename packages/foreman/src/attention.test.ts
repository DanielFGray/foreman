import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Stream } from "effect";
import {
  merge,
  readingsOf,
  type AttentionItem,
  type AttentionSource,
  type Reading,
} from "./attention.ts";

const open = { _tag: "task", id: "ts-1" } as const;

const item = (
  key: string,
  kind: AttentionItem["kind"],
  since: number,
  extra: { priority?: 1 | 2 | 3 } = {},
): AttentionItem =>
  kind === "question"
    ? { key, kind, since, reason: key, open, priority: extra.priority ?? 2 }
    : { key, kind, since, reason: key, open };

const items = (source: string, ...list: ReadonlyArray<AttentionItem>): Reading => ({
  _tag: "Items",
  source,
  items: list,
});

describe("merge order", () => {
  test("blocked and error share one group, oldest first", () => {
    const { items: merged } = merge([
      items("a", item("late-block", "blocked", 300), item("early-error", "error", 100)),
      items("b", item("mid-block", "blocked", 200)),
    ]);
    expect(merged.map((i) => i.key)).toEqual(["early-error", "mid-block", "late-block"]);
  });

  test("gates come after blocks, then questions by priority and then age, proposals last", () => {
    const { items: merged } = merge([
      items(
        "s",
        item("proposals", "proposals", 1),
        item("q-p3-old", "question", 10, { priority: 3 }),
        item("q-p1-new", "question", 500, { priority: 1 }),
        item("gate", "gate", 900),
        item("q-p1-old", "question", 50, { priority: 1 }),
        item("block", "blocked", 999),
      ),
    ]);
    expect(merged.map((i) => i.key)).toEqual([
      "block",
      "gate",
      "q-p1-old",
      "q-p1-new",
      "q-p3-old",
      "proposals",
    ]);
  });

  test("gates order oldest first", () => {
    const { items: merged } = merge([
      items("a", item("new-gate", "gate", 300)),
      items("b", item("old-gate", "gate", 100)),
    ]);
    expect(merged.map((i) => i.key)).toEqual(["old-gate", "new-gate"]);
  });

  test("equal items order by key, so the same readings always merge the same way", () => {
    const { items: merged } = merge([items("s", item("b", "gate", 5), item("a", "gate", 5))]);
    expect(merged.map((i) => i.key)).toEqual(["a", "b"]);
  });

  test("equal items from two sources keep their order whichever source comes first", () => {
    const a = items("a", item("same", "gate", 5));
    const b = items("b", item("same", "gate", 5));
    const merged = merge([b, a]).items;
    expect(merged.map((i) => i.source)).toEqual(["a", "b"]);
    expect(merged).toEqual(merge([a, b]).items);
  });

  test("an item opening a terminal still carries its task", () => {
    const blocked: AttentionItem = {
      key: "k",
      kind: "blocked",
      since: 1,
      reason: "waits",
      task: "ts-9",
      terminal: "t1",
      open: { _tag: "terminal", address: "t1" },
    };
    const [out] = merge([items("hc", blocked)]).items;
    expect(out?.task).toBe("ts-9");
    expect(out?.open).toEqual({ _tag: "terminal", address: "t1" });
  });

  test("sources merge into one list whatever order they arrive in", () => {
    const first = items("x", item("x1", "gate", 2));
    const second = items("y", item("y1", "blocked", 9));
    expect(merge([first, second]).items).toEqual(merge([second, first]).items);
  });
});

describe("a failing source", () => {
  test("its items drop, the others stay, and the failure is one problem", () => {
    const result = merge([
      items("tracker", item("t1", "blocked", 1)),
      { _tag: "Failed", source: "github", message: "gh: 503" },
      items("terminals", item("term1", "gate", 2)),
    ]);
    expect(result.items.map((i) => i.key)).toEqual(["t1", "term1"]);
    expect(result.problems).toEqual([{ source: "github", message: "gh: 503" }]);
  });

  test("a source with no failure reports no problem", () => {
    expect(merge([items("a", item("k", "gate", 1))]).problems).toEqual([]);
  });
});

describe("readingsOf", () => {
  it.effect("a source's list becomes a reading; a stream failure becomes one failed reading", () =>
    Effect.gen(function* () {
      const source: AttentionSource = {
        name: "tracker",
        items: Stream.make([item("k", "blocked", 1)], [item("k2", "gate", 2)]).pipe(
          Stream.concat(Stream.fail({ message: "boom" })),
        ),
      };
      const readings = yield* readingsOf(source).pipe(Stream.runCollect);
      expect(readings).toEqual([
        { _tag: "Items", source: "tracker", items: [item("k", "blocked", 1)] },
        { _tag: "Items", source: "tracker", items: [item("k2", "gate", 2)] },
        { _tag: "Failed", source: "tracker", message: "boom" },
      ]);
    }),
  );
});
