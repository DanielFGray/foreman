import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option, Scope, Stream } from "effect";
import type { FactoryToken, FactoryView } from "foreman/factory-view";
import type { CanvasCommand, Op } from "../../src/contract.ts";
import { viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { ProjectCardView, slotOf } from "./index.ts";

const token = (over: Partial<FactoryToken> = {}): FactoryToken => ({
  key: "ts-1",
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "queue",
  state: "waiting",
  node: null,
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: null,
  startedAt: null,
  changes: null,
  ...over,
});

const boxOf = (project: string, tokens: ReadonlyArray<FactoryToken>) => ({
  project,
  column: 0,
  row: 0,
  directory: `/work/${project}`,
  stopped: [],
  unreachable: null,
  tokens: [...tokens],
  starved: [],
});

const reading = (boxes: ReadonlyArray<ReturnType<typeof boxOf>>): FactoryView => ({
  observedAt: null,
  dispatcher: null,
  paused: false,
  slots: 1,
  running: 0,
  availableMemory: null,
  power: null,
  lanes: [],
  boxes: [...boxes],
  links: [],
  alerts: [],
  meters: [],
  heavy: { slots: 1, running: [], waiting: [], commands: [] },
});

/** One project's card, mounted on a wire host, and the commands it sent. */
const mounted = async (project: string, view: FactoryView) => {
  const ops: Array<Op> = [];
  const commands: Array<CanvasCommand> = [];
  const wire = makeWireHost((patch) => ops.push(...patch));
  const scope = Scope.makeUnsafe();
  await Effect.runPromise(
    viewFor(`dashboard/${project}`, slotOf(project), () =>
      ProjectCardView(project, Stream.make(view)),
    )
      .mount(wire, {
        command: (command) => Effect.sync(() => void commands.push(command)),
        focus: Stream.make(Option.none<string>()),
        selection: Stream.make(Option.none<never>()),
        floor: Stream.empty,
        camera: Stream.empty,
        actions: Stream.empty,
      })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const texts = () =>
    ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : []));
  /** The button whose text names `label`, or undefined. */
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
      if (!shown.includes(label)) continue;
      // The text may sit inside another element (a text inside a button), so
      // the button is the nearest ancestor that is one.
      let owner = parent.get(id);
      while (owner !== undefined && tags.get(owner) !== "button") owner = parent.get(owner);
      if (owner !== undefined) return owner;
    }
    return undefined;
  };
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) {
      await Effect.runPromise(Effect.sleep("25 millis"));
    }
    expect(check()).toBe(true);
  };
  /** The colour role of the count before the step named `label`. */
  const roleOf = (label: string) => {
    const text = new Map<number, string>();
    const parent = new Map<number, number>();
    const roles = new Map<number, string>();
    for (const op of ops) {
      if (op._tag === "Text" || op._tag === "SetText") text.set(op.id, op.text);
      if (op._tag === "Insert") parent.set(op.id, op.parent);
      if (op._tag === "Prop" && op.name === "role") roles.set(op.id, op.value as string);
    }
    // The element whose text is the step's name, and the one before it in the
    // same row: the count.
    let name: number | undefined;
    for (const [id, shown] of text) {
      if (shown === label) name = parent.get(id);
    }
    if (name === undefined) return undefined;
    const row = parent.get(name);
    if (row === undefined) return undefined;
    const before = [...parent.keys()].filter((id) => parent.get(id) === row && id < name);
    const count = before[before.length - 1];
    if (count === undefined) return undefined;
    return roles.get(count);
  };
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return { wire, texts, buttonId, roleOf, until, commands, close };
};

describe("a project's card", () => {
  test("it shows the project's tasks and steps", async () => {
    const card = await mounted(
      "alpha",
      reading([
        boxOf("alpha", [
          token({ key: "a", lane: "queue" }),
          token({ key: "b", lane: "authoring" }),
        ]),
      ]),
    );
    await card.until(() => card.texts().some((line) => line.includes("alpha")));
    expect(card.texts().join("\n")).toContain("2 tasks");
    await card.close();
  });

  test("it shows only its own project", async () => {
    const card = await mounted(
      "alpha",
      reading([
        boxOf("alpha", [token({ key: "a", lane: "queue" })]),
        boxOf("bravo", [token({ key: "b", project: "bravo" })]),
      ]),
    );
    await card.until(() => card.texts().some((line) => line.includes("alpha")));
    expect(card.texts().join("\n")).toContain("alpha");
    expect(card.texts().join("\n")).not.toContain("bravo");
    await card.close();
  });

  test("a card says what needs the operator", async () => {
    const card = await mounted(
      "alpha",
      reading([boxOf("alpha", [token({ key: "a", lane: "needs-you", state: "waiting" })])]),
    );
    await card.until(() => card.texts().some((line) => line.includes("alpha")));
    expect(card.texts().join("\n")).toContain("1 need you");
    await card.close();
  });

  test("a step's count wears the colour of its tasks' state", async () => {
    const card = await mounted(
      "alpha",
      reading([
        boxOf("alpha", [
          token({ key: "a", lane: "queue", state: "waiting" }),
          token({ key: "b", lane: "authoring", state: "running", node: "author" }),
        ]),
      ]),
    );
    await card.until(() => card.texts().some((line) => line.includes("alpha")));
    // The waiting task's step wears the waiting colour, the running task's
    // step the running colour.
    expect(card.roleOf("queued")).toBe("token_waiting");
    expect(card.roleOf("author")).toBe("token_running");
    await card.close();
  });

  test("a click on the project flies the camera to it", async () => {
    const card = await mounted("alpha", reading([boxOf("alpha", [])]));
    await card.until(() => card.buttonId("alpha") !== undefined);
    const button = card.buttonId("alpha") ?? -1;
    card.wire.event(button, "click", {});
    await card.until(() => card.commands.length === 1);
    expect(card.commands).toEqual([{ _tag: "PanTo", project: "alpha" }]);
    await card.close();
  });

  test("the card stands in the world's slot of its project", async () => {
    expect(slotOf("alpha")).toBe("world.project:alpha");
  });
});
