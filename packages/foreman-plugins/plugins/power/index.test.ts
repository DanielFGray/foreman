import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { POWER } from "foreman-herdr/power-fixture";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { said } from "../command-card/offers.ts";
import { endLeftover, leftoverOffers, PowerView, type Ran, type RunProgram } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();
const GiB = 1024 ** 3;

const reading = { power: POWER, availableMemory: 2 * GiB } as unknown as FactoryView;
const METER = "cpu 42%  no power  load 9.80";

/** A runner that records what it was asked to run and answers `answer`; nothing runs. */
const recording = (answer: Ran = { code: 0, stderr: "" }) => {
  const ran: Array<[string, ReadonlyArray<string>]> = [];
  const run: RunProgram = (program, args) => Effect.sync(() => (ran.push([program, args]), answer));
  return { ran, run };
};

/** Mounts the view over one reading, until the test's scope closes. */
const mounted = () =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const wire = makeWireHost((sent) => ops.push(...sent));
    const open = yield* SubscriptionRef.make(false);
    yield* viewOf(
      "power",
      "hud.top",
      "Power",
      PowerView({
        factory: Stream.make(reading),
        open,
      }),
    ).mount(wire, { command: () => Effect.void, ...NO_CANVAS });
    yield* settle;

    /** The tree as the ops left it: each node's text, parent and tag. */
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
    const created = (tagName: string) =>
      ops.flatMap((op) => (op._tag === "Create" && op.tag === tagName ? [op.id] : []));
    const badges = () => created("badge");
    const prop = (id: number, name: string) => {
      const found = ops.findLast((op) => op._tag === "Prop" && op.id === id && op.name === name);
      return found?._tag === "Prop" ? found.value : undefined;
    };
    const buttons = () => {
      const { parent, tag } = live();
      return [...tag].filter(([id, name]) => name === "button" && parent.has(id)).length;
    };
    return { click, texts, badges, created, prop, buttons };
  });

describe("the power view", () => {
  it.live("the meter says what the machine holds, with the pressure state in words", () =>
    Effect.gen(function* () {
      const view = yield* mounted();
      expect(view.texts()).toContain(METER);
      const [ram] = view.created("meter");
      expect(view.prop(ram ?? -1, "label")).toBe("ram");
      expect(view.prop(ram ?? -1, "figure")).toBe("13 GB/15 GB");
      expect(view.prop(ram ?? -1, "role")).toBe("status_blocked");
      expect(view.prop(ram ?? -1, "wide")).toBe(true);
      expect(view.created("shapes")).toEqual([]);
    }),
  );

  it.live(
    "each terminal gets a figure in the colour of its share, with its processes as the tip",
    () =>
      Effect.gen(function* () {
        const view = yield* mounted();
        const first = view.badges()[0] ?? -1;
        expect(view.prop(first, "address")).toBe("t371");
        expect(view.prop(first, "text")).toBe("6.1 GB");
        // 6.1 of 15 GB is over the hot share.
        expect(view.prop(first, "role")).toBe("status_blocked");
        expect(JSON.stringify(view.prop(first, "tip"))).toContain("t371");
        expect(view.badges()).toHaveLength(POWER.terminals.length);
      }),
  );

  it.live("the panel is closed until the meter is clicked, and lists the leftovers", () =>
    Effect.gen(function* () {
      const view = yield* mounted();
      expect(view.texts()).not.toContain("no input");
      yield* view.click(METER);
      expect(view.texts()).toContain("no input");
      expect(view.texts().some((line) => line.startsWith("bun  3.4 GB"))).toBe(true);
    }),
  );

  it.live("the panel shows facts: its only button is the meter", () =>
    Effect.gen(function* () {
      const view = yield* mounted();
      yield* view.click(METER);
      expect(view.buttons()).toBe(1);
    }),
  );
});

describe("ending a leftover from the command card", () => {
  it.live(
    "each leftover is an offer on its task, asking twice, that runs the floor's guarded command",
    () =>
      Effect.gen(function* () {
        const { ran, run } = recording();
        const offers = leftoverOffers(POWER as never, run);
        expect(offers.map((offer) => [offer.label, offer.target, offer.confirm])).toEqual([
          ["end bun 455310", { _tag: "Task", id: "ts-9f01aa", project: "foreman" }, true],
        ]);
        expect(yield* offers[0]!.run("")).toEqual(said("ended bun 455310"));
        expect(ran).toHaveLength(1);
        const [program, args] = ran[0] ?? ["", []];
        expect(program).toBe("sh");
        // The pid and the name it was read with are positional arguments, never the script.
        expect(args.slice(0, 2)).toEqual(["-c", expect.stringContaining("/proc/$1/comm")]);
      }),
  );

  test("only an orphan is offered: a heavy run ends by itself, and a running one is its owner's", () => {
    const { run } = recording();
    const [orphan] = POWER.leftovers;
    const power = {
      ...POWER,
      leftovers: [
        orphan,
        { ...orphan, pid: 1, kind: "heavy" },
        { ...orphan, pid: 2, kind: "running" },
      ],
    };
    expect(leftoverOffers(power as never, run).map((offer) => offer.key)).toEqual([
      `power:${orphan?.pid}`,
    ]);
  });

  it.live("a guard that refuses (exit 3) reads as already gone, not as a failure", () =>
    Effect.gen(function* () {
      const { run } = recording({ code: 3, stderr: "" });
      expect(yield* endLeftover(run, { pid: 7, name: "bun" })).toBe("bun 7 is already gone");
    }),
  );
});
