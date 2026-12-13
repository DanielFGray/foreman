import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Schema, Scope, SubscriptionRef } from "effect";
import { PRODUCTION } from "foreman-herdr/production-fixture";
import { ProductionView, type ProductionQuery } from "foreman/production-view";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { ProductionTab } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = Effect.promise(() => quiet());
const fixture = Schema.decodeUnknownSync(ProductionView)(PRODUCTION);

type Answer = Effect.Effect<ProductionView, string>;

/** Mounts the tab over an `ask` that records its queries and answers from `answers` in order. */
const mounted = async (answers: ReadonlyArray<Answer>) => {
  const ops: Array<Op> = [];
  const queries: Array<ProductionQuery> = [];
  const wire = makeWireHost((sent) => ops.push(...sent));
  const open = await Effect.runPromise(SubscriptionRef.make(false));
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    viewOf(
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
    )
      .mount(wire, { command: () => Effect.void, ...NO_CANVAS })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  await Effect.runPromise(settle);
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
  const show = async () => {
    await Effect.runPromise(SubscriptionRef.set(open, true));
    await Effect.runPromise(settle);
  };
  const press = async (label: string) => {
    const { text, parent } = live();
    const target = elements("button").findLast((id) =>
      [...text].some(([node, value]) => parent.get(node) === id && value === label),
    );
    expect(target).toBeDefined();
    wire.event(target ?? -1, "click", {});
    await Effect.runPromise(settle);
  };
  const choose = async (select: number, index: number) => {
    wire.event(elements("select")[select] ?? -1, "select", { index });
    await Effect.runPromise(settle);
  };
  return { queries, show, texts, press, choose, elements, ops };
};

describe("the production tab", () => {
  test("shows nothing until it is opened, then asks once and lists the rows", async () => {
    const tab = await mounted([]);
    expect(tab.queries).toEqual([]);
    expect(tab.elements("select")).toEqual([]);
    await tab.show();
    expect(tab.queries).toEqual([{ range: "24h", launcher: "all", project: null }]);
    expect(tab.texts()).toContain(
      "[x]  landed  " +
        fixture.steps.find((s) => s.item === "landed")?.total +
        "  " +
        `${fixture.steps.find((s) => s.item === "landed")?.perHour.toFixed(1)}/h`,
    );
    expect(tab.texts()).toContain("production");
    expect(tab.texts()).toContain("consumption");
  });

  test("a range, launcher or project change asks again; a measure change does not", async () => {
    const tab = await mounted([]);
    await tab.show();
    await tab.choose(0, 3);
    await tab.choose(1, 1);
    await tab.choose(2, 1);
    expect(tab.queries.at(-1)).toEqual({ range: "7d", launcher: "foreman", project: "foreman" });
    const asked = tab.queries.length;
    await tab.choose(3, 1);
    expect(tab.queries).toHaveLength(asked);
  });

  test("an answer to an older question than the latest is dropped", async () => {
    const slow = await Effect.runPromise(Deferred.make<ProductionView, string>());
    const stale = Schema.decodeUnknownSync(ProductionView)({
      ...PRODUCTION,
      projects: ["stale-project"],
    });
    const tab = await mounted([Deferred.await(slow), Effect.succeed(fixture)]);
    await tab.show();
    await tab.choose(0, 1);
    await Effect.runPromise(Deferred.succeed(slow, stale));
    await Effect.runPromise(settle);
    // The picker still names the newer answer's projects, not the stale one's.
    expect(JSON.stringify(tab.ops)).not.toContain("stale-project");
  });

  test("a failure shows its reason and keeps the last answer", async () => {
    const tab = await mounted([Effect.succeed(fixture), Effect.fail("serve is away")]);
    await tab.show();
    await tab.choose(0, 1);
    expect(tab.texts()).toContain("production: serve is away");
    expect(tab.texts()).toContain("production");
  });

  test("clicking a row toggles its pick", async () => {
    const tab = await mounted([]);
    await tab.show();
    const landed = tab.texts().find((line) => line.startsWith("[x]  landed")) ?? "";
    await tab.press(landed);
    expect(tab.texts().some((line) => line.startsWith("[ ]  landed"))).toBe(true);
  });
});
