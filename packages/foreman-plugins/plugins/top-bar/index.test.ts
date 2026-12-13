import { describe, expect, test } from "bun:test";
import { Effect, Scope, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { HEAVY } from "foreman-herdr/heavy-fixture";
import type { Op } from "../../src/contract.ts";
import { TaskActionFailed, type FleetControl } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import type { Policy } from "foreman/policy";
import { TopBar } from "./index.ts";
import { makePanelBoard } from "./panels.ts";
import { quiet } from "foreman/test-wait";

const policy = {
  default: { author: "on", climb: "off", review: "on", publish: "ask", land: "on" },
} as unknown as Policy;

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = Effect.promise(() => quiet());

const reading = (over: Partial<FactoryView> = {}) =>
  ({
    dispatcher: { state: "running" },
    paused: false,
    slots: 3,
    running: 2,
    meters: [
      {
        account: "anthropic subscription",
        plan: null,
        unreadable: null,
        windows: [
          { window: "5h", usedPercent: 41.6, resetsAt: null },
          { window: "7d", usedPercent: 12, resetsAt: null },
        ],
      },
      { account: "codex login", plan: null, unreadable: "codex is not signed in", windows: [] },
    ],
    heavy: HEAVY,
    ...over,
  }) as unknown as FactoryView;

/** Mounts the bar over one reading; `calls` collects the verbs the operator's clicks sent. */
const mounted = async (view: FactoryView, refuse?: string) => {
  const ops: Array<Op> = [];
  const calls: Array<string> = [];
  const verb = (name: string) =>
    refuse === undefined
      ? Effect.sync(() => void calls.push(name))
      : Effect.fail(new TaskActionFailed({ detail: refuse }));
  const fleet: FleetControl = {
    pause: verb("pause"),
    resume: verb("resume"),
    setSlots: (count) => verb(`slots ${count}`),
  };
  const wire = makeWireHost((sent) => ops.push(...sent));
  const scope = Scope.makeUnsafe();
  const { board, panels } = await Effect.runPromise(makePanelBoard);
  await Effect.runPromise(
    viewOf(
      "bar",
      "hud.top",
      "Top bar",
      TopBar({ factory: Stream.make(view), fleet, policy: Stream.make(policy), panels }),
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
  /** The live texts in the order they stand in the tree. */
  const inOrder = () => {
    const kids = new Map<number, Array<number>>();
    const text = new Map<number, string>();
    const detach = (id: number) => {
      for (const [parent, list] of kids)
        kids.set(
          parent,
          list.filter((one) => one !== id),
        );
    };
    for (const op of ops) {
      if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
      else if (op._tag === "Remove") detach(op.id);
      else if (op._tag === "Insert") {
        detach(op.id);
        const list = kids.get(op.parent) ?? [];
        const at = op.before === null ? list.length : list.indexOf(op.before);
        list.splice(at < 0 ? list.length : at, 0, op.id);
        kids.set(op.parent, list);
      }
    }
    const walk = (id: number): Array<string> => [
      ...(text.has(id) ? [text.get(id)!] : []),
      ...(kids.get(id) ?? []).flatMap(walk),
    ];
    return walk(0);
  };
  const texts = () => {
    const { text, parent } = live();
    return [...text].flatMap(([id, value]) => (parent.has(id) ? [value] : []));
  };
  const click = async (label: string) => {
    const { text, parent, tag } = live();
    const buttons = [...tag].flatMap(([id, name]) =>
      name === "button" && parent.has(id) ? [id] : [],
    );
    const target = buttons.findLast((id) =>
      [...text].some(([node, value]) => parent.get(node) === id && value === label),
    );
    expect(target).toBeDefined();
    wire.event(target ?? -1, "click", {});
    await Effect.runPromise(settle);
  };
  /** Each live element of `tagName`, as its props by name. */
  const elements = (tagName: string) => {
    const { parent, tag } = live();
    return [...tag].flatMap(([id, name]) => {
      if (name !== tagName || !parent.has(id)) return [];
      const props: Record<string, unknown> = {};
      for (const op of ops) if (op._tag === "Prop" && op.id === id) props[op.name] = op.value;
      return [props];
    });
  };
  /** Lists a panel with `label` under `key` until the bar's scope closes; answers its open state. */
  const list = async (key: string, label: string) => {
    const open = await Effect.runPromise(SubscriptionRef.make(false));
    await Effect.runPromise(
      board.list({ key, label, open }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    await Effect.runPromise(settle);
    return open;
  };
  return { calls, texts, inOrder, elements, click, list };
};

describe("the top bar", () => {
  test("it names the dispatcher, the slots, each account's meter and the heavy queue", async () => {
    const bar = await mounted(reading());
    expect(bar.texts()).toContain("fleet running");
    expect(bar.elements("dot")).toEqual([expect.objectContaining({ role: "status_working" })]);
    const meters = bar.elements("meter");
    expect(meters.map((meter) => [meter.label, meter.value, meter.figure])).toEqual([
      ["slots", 2 / 3, "2/3"],
      ["anthropic subscription", expect.closeTo(0.416), "42% · 12%"],
      ["codex login", null, "codex is not signed in"],
      [
        "heavy",
        HEAVY.running.length / HEAVY.slots,
        `${HEAVY.running.length}/${HEAVY.slots} · ${HEAVY.waiting.length} waiting`,
      ],
    ]);
    // The slots and the heavy queue fill with work, which is no warning; a
    // quota is coloured by the canvas from how full it is.
    expect(meters.map((meter) => meter.role)).toEqual(["status_working", "", "", "status_working"]);
    expect(String(meters[1]?.tip)).toContain("5h 42% used");
  });

  test("each step is a chip coloured by its mode", async () => {
    const bar = await mounted(reading());
    expect(bar.texts()).toEqual(
      expect.arrayContaining(["author", "climb", "review", "publish", "land"]),
    );
    expect(bar.elements("chip").map((chip) => [chip.role, chip.tip])).toEqual([
      ["status_done", "author: on"],
      ["status_blocked", "climb: off"],
      ["status_done", "review: on"],
      ["status_working", "publish: ask"],
      ["status_done", "land: on"],
    ]);
  });

  test("nothing is sent until the operator clicks, and each click sends one verb", async () => {
    const bar = await mounted(reading());
    expect(bar.calls).toEqual([]);
    await bar.click("pause");
    await bar.click("+");
    await bar.click("−");
    expect(bar.calls).toEqual(["pause", "slots 4", "slots 2"]);
  });

  test("a paused fleet offers resume, and the slot count never goes under one", async () => {
    const bar = await mounted(reading({ paused: true, slots: 1, dispatcher: { state: "paused" } }));
    expect(bar.texts()).toContain("fleet paused");
    await bar.click("resume");
    await bar.click("−");
    expect(bar.calls).toEqual(["resume"]);
  });

  test("it leads with a button per listed panel, by key, and a click opens or closes it", async () => {
    const bar = await mounted(reading());
    const graph = await bar.list("tech-tree", "task graph");
    const ladder = await bar.list("ladder-editor", "ladder");
    const texts = bar.inOrder();
    expect(texts.indexOf("ladder")).toBeLessThan(texts.indexOf("task graph"));
    expect(texts.indexOf("task graph")).toBeLessThan(texts.indexOf("fleet running"));
    await bar.click("task graph");
    expect(SubscriptionRef.getUnsafe(graph)).toBe(true);
    expect(SubscriptionRef.getUnsafe(ladder)).toBe(false);
    await bar.click("task graph");
    expect(SubscriptionRef.getUnsafe(graph)).toBe(false);
    expect(bar.calls).toEqual([]);
  });

  test("a verb foreman refuses shows its reason", async () => {
    const bar = await mounted(reading(), "the policy file is unreadable");
    await bar.click("pause");
    expect(bar.texts()).toContain("the policy file is unreadable");
  });
});
