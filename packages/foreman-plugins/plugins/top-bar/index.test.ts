import { describe, expect, it } from "@effect/vitest";
import { Effect, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { HEAVY } from "foreman-herdr/heavy-fixture";
import type { Op } from "../../src/contract.ts";
import { TaskActionFailed, type FleetControl } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { TopBar } from "./index.ts";
import { makePanelBoard } from "./panels.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();

const reading = (over: Partial<FactoryView> = {}) =>
  ({
    dispatcher: { state: "running" },
    mode: "running",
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

/** Mounts the bar over one reading until the test's scope closes; `calls` collects the verbs the operator's clicks sent. */
const mounted = (view: FactoryView, refuse?: string) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const calls: Array<string> = [];
    const verb = (name: string) =>
      refuse === undefined
        ? Effect.sync(() => void calls.push(name))
        : Effect.fail(new TaskActionFailed({ detail: refuse }));
    const fleet: FleetControl = {
      pause: verb("pause"),
      resume: verb("resume"),
      drain: verb("drain"),
      setSlots: (count) => verb(`slots ${count}`),
    };
    const wire = makeWireHost((sent) => ops.push(...sent));
    const { board, panels } = yield* makePanelBoard;
    yield* viewOf(
      "bar",
      "hud.top",
      "Top bar",
      TopBar({ factory: Stream.make(view), fleet, panels }),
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
    const click = (label: string) =>
      Effect.gen(function* () {
        const { text, parent, tag } = live();
        const buttons = [...tag].flatMap(([id, name]) =>
          name === "button" && parent.has(id) ? [id] : [],
        );
        const target = buttons.findLast((id) =>
          [...text].some(([node, value]) => parent.get(node) === id && value === label),
        );
        expect(target).toBeDefined();
        wire.event(target ?? -1, "click", {});
        yield* settle;
      });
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
    /** Lists a panel with `label` under `key` until the test's scope closes; answers its open state. */
    const list = (key: string, label: string) =>
      Effect.gen(function* () {
        const open = yield* SubscriptionRef.make(false);
        yield* board.list({ key, label, open });
        yield* settle;
        return open;
      });
    return { calls, texts, inOrder, elements, click, list };
  });

describe("the top bar", () => {
  it.live("it names the dispatcher, the slots, each account's meter and the heavy queue", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading());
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
      expect(meters.map((meter) => meter.role)).toEqual([
        "status_working",
        "",
        "",
        "status_working",
      ]);
      expect(String(meters[1]?.tip)).toContain("5h 42% used");
    }),
  );

  it.live("nothing is sent until the operator clicks, and each click sends one verb", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading());
      expect(bar.calls).toEqual([]);
      yield* bar.click("pause");
      yield* bar.click("+");
      yield* bar.click("−");
      expect(bar.calls).toEqual(["pause", "slots 4", "slots 2"]);
    }),
  );

  it.live("drain sends one request and a draining fleet offers pause and resume", () =>
    Effect.gen(function* () {
      const running = yield* mounted(reading());
      yield* running.click("drain");
      expect(running.calls).toEqual(["drain"]);

      const draining = yield* mounted(
        reading({ mode: "draining", dispatcher: { state: "draining" } }),
      );
      expect(draining.texts()).toContain("fleet draining");
      expect(draining.texts()).not.toContain("drain");
      expect(draining.texts()).toContain("pause");
      yield* draining.click("resume");
      expect(draining.calls).toEqual(["resume"]);
    }),
  );

  it.live("a paused fleet offers resume, and the slot count never goes under one", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(
        reading({ mode: "paused", slots: 1, dispatcher: { state: "paused" } }),
      );
      expect(bar.texts()).toContain("fleet paused");
      yield* bar.click("resume");
      yield* bar.click("−");
      expect(bar.calls).toEqual(["resume"]);
    }),
  );

  it.live("it leads with a button per listed panel, by key, and a click opens or closes it", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading());
      const graph = yield* bar.list("tasks", "tasks");
      const ladder = yield* bar.list("ladder-editor", "ladder");
      const texts = bar.inOrder();
      expect(texts.indexOf("ladder")).toBeLessThan(texts.indexOf("tasks"));
      expect(texts.indexOf("tasks")).toBeLessThan(texts.indexOf("fleet running"));
      yield* bar.click("tasks");
      expect(SubscriptionRef.getUnsafe(graph)).toBe(true);
      expect(SubscriptionRef.getUnsafe(ladder)).toBe(false);
      yield* bar.click("tasks");
      expect(SubscriptionRef.getUnsafe(graph)).toBe(false);
      expect(bar.calls).toEqual([]);
    }),
  );

  it.live("a verb foreman refuses shows its reason", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading(), "the policy file is unreadable");
      yield* bar.click("pause");
      expect(bar.texts()).toContain("the policy file is unreadable");
    }),
  );
});
