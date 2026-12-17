import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Schema, SubscriptionRef } from "effect";
import { PRODUCTION } from "foreman-herdr/production-fixture";
import { ProductionView, type ProductionQuery } from "foreman/production-view";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { ProductionTab } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();
const fixture = Schema.decodeUnknownSync(ProductionView)(PRODUCTION);

type Answer = Effect.Effect<ProductionView, string>;

/** Mounts the tab, until the test's scope closes, over an `ask` that records its queries and answers from `answers` in order. */
const mounted = (answers: ReadonlyArray<Answer>) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const queries: Array<ProductionQuery> = [];
    const wire = makeWireHost((sent) => ops.push(...sent));
    const open = yield* SubscriptionRef.make(false);
    yield* viewOf(
      "production",
      "hud.overlay",
      "Production",
      ProductionTab({
        ask: (query) =>
          Effect.suspend(() => {
            queries.push(query);
            return answers[queries.length - 1] ?? Effect.succeed(fixture);
          }),
        open,
      }),
    ).mount(wire, { command: () => Effect.void, ...NO_CANVAS });
    yield* settle;
    const live = () => {
      const text = new Map<number, string>();
      const parent = new Map<number, number>();
      const tag = new Map<number, string>();
      for (const op of ops) {
        if (op._tag === "Create") tag.set(op.id, op.tag);
        else if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
        else if (op._tag === "Insert") parent.set(op.id, op.parent);
        else if (op._tag === "Remove") parent.delete(op.id);
      }
      return { text, parent, tag };
    };
    const texts = () => {
      const { text, parent } = live();
      return [...text].flatMap(([id, value]) => (parent.has(id) ? [value] : []));
    };
    /** The live elements of `tag`, in creation order. */
    const elements = (name: string) => {
      const { parent, tag } = live();
      return [...tag].flatMap(([id, one]) => (one === name && parent.has(id) ? [id] : []));
    };
    const show = () =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(open, true);
        yield* settle;
      });
    const press = (label: string) =>
      Effect.gen(function* () {
        const { text, parent } = live();
        const target = elements("button").findLast((id) =>
          [...text].some(([node, value]) => parent.get(node) === id && value === label),
        );
        expect(target).toBeDefined();
        wire.event(target ?? -1, "click", {});
        yield* settle;
      });
    const choose = (select: number, index: number) =>
      Effect.gen(function* () {
        wire.event(elements("select")[select] ?? -1, "select", { index });
        yield* settle;
      });
    return { queries, show, texts, press, choose, elements, ops };
  });

describe("the production tab", () => {
  it.live("shows nothing until it is opened, then asks once and lists the rows", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      expect(tab.queries).toEqual([]);
      expect(tab.elements("select")).toEqual([]);
      yield* tab.show();
      expect(tab.queries).toEqual([{ range: "24h", launcher: "all", project: null }]);
      expect(tab.texts()).toContain(
        "[x]  landed  " +
          fixture.steps.find((s) => s.item === "landed")?.total +
          "  " +
          `${fixture.steps.find((s) => s.item === "landed")?.perHour.toFixed(1)}/h`,
      );
      expect(tab.texts()).toContain("production");
      expect(tab.texts()).toContain("consumption");
    }),
  );

  it.live("a range, launcher or project change asks again; a measure change does not", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      yield* tab.show();
      yield* tab.choose(0, 3);
      yield* tab.choose(1, 1);
      yield* tab.choose(2, 1);
      expect(tab.queries.at(-1)).toEqual({ range: "7d", launcher: "foreman", project: "foreman" });
      const asked = tab.queries.length;
      yield* tab.choose(3, 1);
      expect(tab.queries).toHaveLength(asked);
    }),
  );

  it.live("an answer to an older question than the latest is dropped", () =>
    Effect.gen(function* () {
      const slow = yield* Deferred.make<ProductionView, string>();
      const stale = Schema.decodeUnknownSync(ProductionView)({
        ...PRODUCTION,
        projects: ["stale-project"],
      });
      const tab = yield* mounted([Deferred.await(slow), Effect.succeed(fixture)]);
      yield* tab.show();
      yield* tab.choose(0, 1);
      yield* Deferred.succeed(slow, stale);
      yield* settle;
      // The picker still names the newer answer's projects, not the stale one's.
      expect(JSON.stringify(tab.ops)).not.toContain("stale-project");
    }),
  );

  it.live("a failure shows its reason and keeps the last answer", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([Effect.succeed(fixture), Effect.fail("serve is away")]);
      yield* tab.show();
      yield* tab.choose(0, 1);
      expect(tab.texts()).toContain("production: serve is away");
      expect(tab.texts()).toContain("production");
    }),
  );

  it.live("clicking a row toggles its pick", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      yield* tab.show();
      const landed = tab.texts().find((line) => line.startsWith("[x]  landed")) ?? "";
      yield* tab.press(landed);
      expect(tab.texts().some((line) => line.startsWith("[ ]  landed"))).toBe(true);
    }),
  );
});
