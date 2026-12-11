import { describe, expect, test } from "bun:test";
import { Effect, Scope, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { POWER } from "foreman-herdr/power-fixture";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { PowerView, type Ran } from "./index.ts";

const settle = Effect.sleep("30 millis");
const GiB = 1024 ** 3;

const reading = { power: POWER, availableMemory: 2 * GiB } as unknown as FactoryView;
const METER = "power  cpu 42%  no power  13 GB/15 GB  load 9.80";

/** Mounts the view over one reading; `ran` collects what it asked to run, and nothing runs. */
const mounted = async (answer: Ran = { code: 0, stderr: "" }) => {
  const ops: Array<Op> = [];
  const ran: Array<[string, ReadonlyArray<string>]> = [];
  const wire = makeWireHost((sent) => ops.push(...sent));
  const open = await Effect.runPromise(SubscriptionRef.make(false));
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    viewOf(
      "power",
      "hud.top",
      PowerView({
        factory: Stream.make(reading),
        open,
        run: (program, args) => Effect.sync(() => (ran.push([program, args]), answer)),
      }),
    )
      .mount(wire, { command: () => Effect.void, ...NO_CANVAS })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  await Effect.runPromise(settle);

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
  const badges = () =>
    ops.flatMap((op) => (op._tag === "Create" && op.tag === "badge" ? [op.id] : []));
  const prop = (id: number, name: string) => {
    const found = ops.findLast((op) => op._tag === "Prop" && op.id === id && op.name === name);
    return found?._tag === "Prop" ? found.value : undefined;
  };
  return { ran, click, texts, badges, prop };
};

describe("the power view", () => {
  test("the meter says what the machine holds, with the pressure state in words", async () => {
    const view = await mounted();
    expect(view.texts()).toContain(METER);
  });

  test("each terminal gets a figure in the colour of its share, with its processes as the tip", async () => {
    const view = await mounted();
    const first = view.badges()[0] ?? -1;
    expect(view.prop(first, "address")).toBe("t371");
    expect(view.prop(first, "text")).toBe("6.1 GB");
    // 6.1 of 15 GB is over the hot share.
    expect(view.prop(first, "role")).toBe("status_blocked");
    expect(JSON.stringify(view.prop(first, "tip"))).toContain("t371");
    expect(view.badges()).toHaveLength(POWER.terminals.length);
  });

  test("the panel is closed until the meter is clicked, and lists the leftovers", async () => {
    const view = await mounted();
    expect(view.texts()).not.toContain("no input");
    await view.click(METER);
    expect(view.texts()).toContain("no input");
    expect(view.texts().some((line) => line.startsWith("bun  3.4 GB"))).toBe(true);
  });

  test("ending a leftover takes two clicks, and runs the floor's guarded command once", async () => {
    const view = await mounted({ code: 0, stderr: "" });
    await view.click(METER);
    await view.click("end");
    expect(view.ran).toEqual([]);
    await view.click("end?");
    expect(view.ran).toHaveLength(1);
    const [program, args] = view.ran[0] ?? ["", []];
    expect(program).toBe("sh");
    // The pid and the name it was read with are positional arguments, never the script.
    expect(args.slice(0, 2)).toEqual(["-c", expect.stringContaining("/proc/$1/comm")]);
    expect(view.texts().some((line) => line.startsWith("ended "))).toBe(true);
  });

  test("a guard that refuses (exit 3) reads as already gone, not as a failure", async () => {
    const view = await mounted({ code: 3, stderr: "" });
    await view.click(METER);
    await view.click("end");
    await view.click("end?");
    expect(view.texts().some((line) => line.endsWith("is already gone"))).toBe(true);
  });
});
