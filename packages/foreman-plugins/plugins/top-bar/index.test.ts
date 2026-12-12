import { describe, expect, test } from "bun:test";
import { Effect, Scope, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { HEAVY } from "foreman-herdr/heavy-fixture";
import type { Op } from "../../src/contract.ts";
import { TaskActionFailed, type FleetControl } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import type { Policy } from "foreman/policy";
import { TopBar } from "./index.ts";

const policy = {
  default: { author: "on", climb: "off", review: "on", publish: "ask", land: "on" },
} as unknown as Policy;

const settle = Effect.sleep("30 millis");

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
  await Effect.runPromise(
    viewOf(
      "bar",
      "hud.top",
      TopBar({ factory: Stream.make(view), fleet, policy: Stream.make(policy) }),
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
  return { calls, texts, click };
};

describe("the top bar", () => {
  test("it names the dispatcher, the slots, each account's meter and the heavy queue", async () => {
    const bar = await mounted(reading());
    const texts = bar.texts();
    expect(texts).toContain("fleet running");
    expect(texts).toContain("2 running / 3 slots");
    expect(texts).toContain("anthropic subscription 5h 42% · 7d 12%");
    expect(texts).toContain("codex login: codex is not signed in");
    expect(texts).toContain("author on · climb off · review on · publish ask · land on");
    expect(
      texts.some((line) => line.startsWith(`heavy ${HEAVY.running.length}/${HEAVY.slots}`)),
    ).toBe(true);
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

  test("a verb foreman refuses shows its reason", async () => {
    const bar = await mounted(reading(), "the policy file is unreadable");
    await bar.click("pause");
    expect(bar.texts()).toContain("the policy file is unreadable");
  });
});
