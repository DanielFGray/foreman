import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option, Scope, Stream } from "effect";
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import type { RowAction } from "foreman/ui-contract";
import type { CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import { viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { INTERVENTIONS } from "foreman/view-names";
import { offersOf } from "./card.ts";
import { TaskCard } from "./index.ts";
import { said } from "../command-card/offers.ts";

const token = (actions: ReadonlyArray<string>): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "authoring",
  state: "running",
  node: "author",
  via: null,
  waitsFor: [],
  actions,
  url: null,
  terminal: "t1",
  startedAt: new Date(Date.now() - 125_000).toISOString(),
  changes: null,
});

const reading = (tokens: ReadonlyArray<FactoryToken>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  paused: false,
  slots: 1,
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [
    {
      project: "demo",
      column: 0,
      row: 0,
      directory: "/work/demo",
      stopped: [],
      unreachable: null,
      tokens: [...tokens],
      starved: [],
    },
  ],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

const picked = (id: string): Option.Option<Selectable> =>
  Option.some<Selectable>({ _tag: "Task", id, project: "demo" });

/** The card, mounted on a wire host, with a task board that has one log and runner that records. */
const mounted = async (selection: Stream.Stream<Option.Option<Selectable>>) => {
  const ops: Array<Op> = [];
  const commands: Array<CanvasCommand> = [];
  const wire = makeWireHost((patch) => ops.push(...patch));
  const scope = Scope.makeUnsafe();
  const component = TaskCard({
    board: {
      logs: () =>
        Effect.succeed([
          { message: "picked up", createdAt: new Date(0) },
          { message: "tests green", createdAt: new Date(1) },
        ]),
    },
    factory: Stream.make(reading([token(["kill", "reject", "intervene"])])),
    selection,
  });
  await Effect.runPromise(
    viewFor("task-card", "hud.right", "Task", () => component)
      .mount(wire, {
        command: (command) => Effect.sync(() => void commands.push(command)),
        focus: Stream.make(Option.none<string>()),
        selection,
        floor: Stream.empty,
        camera: Stream.empty,
        room: Stream.empty,
        actions: Stream.empty,
      })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const texts = () =>
    ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : []));
  /** The button whose text is now `label`, or undefined. */
  const buttonId = (label: string) => {
    const tags = new Map<number, string>();
    const text = new Map<number, string>();
    const parent = new Map<number, number>();
    for (const op of ops) {
      if (op._tag === "Create") tags.set(op.id, op.tag);
      if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
      if (op._tag === "Insert") parent.set(op.id, op.parent);
      if (op._tag === "Remove") text.delete(op.id);
    }
    for (const [id, shown] of text) {
      const owner = parent.get(id);
      if (shown === label && owner !== undefined && tags.get(owner) === "button") return owner;
    }
    return undefined;
  };
  /** The id of the first element with `tag`, or -1. */
  const idOf = (tag: string) => {
    const made = ops.find((op) => op._tag === "Create" && op.tag === tag);
    return made?._tag === "Create" ? made.id : -1;
  };
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) {
      await Effect.runPromise(Effect.sleep("25 millis"));
    }
    expect(check()).toBe(true);
  };
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return { wire, texts, buttonId, idOf, until, commands, close };
};

describe("the task card", () => {
  test("a selected task shows its title, step, time in step and log", async () => {
    const card = await mounted(Stream.make(picked("ts-1")));
    await card.until(() => card.texts().includes("tests green"));
    expect(card.texts()).toContain("Fix the belt");
    await card.until(() =>
      card.texts().some((line) => line.startsWith("ts-1 · demo · step author · 2m")),
    );
    expect(card.texts()).toContain("picked up");
    await card.close();
  });

  test("nothing is shown while the selection is not a task", async () => {
    const card = await mounted(
      Stream.make(Option.some<Selectable>({ _tag: "Card", address: "t1" })),
    );
    await Effect.runPromise(Effect.sleep("150 millis"));
    expect(card.texts()).not.toContain("Fix the belt");
    await card.close();
  });

  test("the card shows facts only: no buttons", async () => {
    const card = await mounted(Stream.make(picked("ts-1")));
    await card.until(() => card.texts().includes("tests green"));
    expect(card.idOf("button")).toBe(-1);
    expect(card.idOf("input")).toBe(-1);
    await card.close();
  });
});

describe("the task card's offers", () => {
  test("each row action is a command-card offer on its task, sent as TaskAction", async () => {
    const sent: Array<[string, RowAction]> = [];
    const offers = offersOf(reading([token(["kill", "reject", "intervene"])]), {
      run: (id, action) => Effect.sync(() => void sent.push([id, action])),
    });
    expect(offers.map((offer) => [offer.label, offer.confirm, offer.needsNotes])).toEqual([
      ["kill", true, false],
      ["reject", false, true],
      ...INTERVENTIONS.map((how) => [`intervene: ${how}`, false, false]),
    ]);
    expect(
      offers.every((offer) => offer.target._tag === "Task" && offer.target.id === "ts-1"),
    ).toBe(true);
    expect(await Effect.runPromise(offers[0]!.run(""))).toEqual(said("kill ts-1"));
    expect(sent[0]).toEqual(["ts-1", { _tag: "kill", reason: Option.none() }]);
    expect(await Effect.runPromise(offers[1]!.run("two defects"))).toEqual(said("reject ts-1"));
    expect(sent[1]).toEqual(["ts-1", { _tag: "reject", notes: "two defects" }]);
  });
});
