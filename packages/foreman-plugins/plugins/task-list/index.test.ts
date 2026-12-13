import { world } from "foreman/scratch-demo-world";
import { connectionAt } from "tasks";
import { beforeAll, describe, expect, test } from "bun:test";
import { Context, Effect, Exit, Layer, Option, Scope, Stream } from "effect";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { setProjectStep } from "foreman/policy";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewFor } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import { TaskListPanel } from "./index.ts";

beforeAll(() => Effect.runPromise(seedLadder(world.tasksDb)));

/**
 * The panel over a real board on the scratch world and an idle fleet, drawn to
 * a wire host. The panel is driven by the client events a canvas would send.
 */
const mounted = async () => {
  const patches: Array<Op> = [];
  const wire = makeWireHost((ops) => patches.push(...ops));
  const scope = Scope.makeUnsafe();
  const board = await Effect.runPromise(
    Layer.buildWithScope(
      TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer),
      scope,
    ).pipe(Effect.map((context) => Context.get(context, TaskBoard))),
  );
  await Effect.runPromise(
    viewFor("task-list", "hud.left", "Tasks", () =>
      TaskListPanel({ board, focus: Stream.make(Option.some("demo")) }),
    )
      .mount(wire, {
        command: () => Effect.void,
        ...NO_CANVAS,
        focus: Stream.make(Option.some("demo")),
      })
      .pipe(Effect.provideService(Scope.Scope, scope)),
  );

  /** The ids of the elements with `tag`, in the order the view draws them. */
  const ids = (tag: string) =>
    patches.flatMap((op) => (op._tag === "Create" && op.tag === tag ? [op.id] : []));
  const prop = (id: number, name: string) =>
    patches
      .flatMap((op) => (op._tag === "Prop" && op.id === id && op.name === name ? [op.value] : []))
      .at(-1);
  const texts = () =>
    patches.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : [],
    );
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) {
      await Effect.runPromise(Effect.sleep("25 millis"));
    }
    expect(check()).toBe(true);
  };
  return {
    board,
    ids,
    prop,
    texts,
    until,
    send: (id: number, event: string, payload: unknown) => wire.event(id, event, payload),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

describe("task-list panel", () => {
  test("creates a task, edits it, moves its status and dispatches past an off step once confirmed", async () => {
    const panel = await mounted();
    // An empty project says so, with no empty list under the filters.
    await panel.until(() => panel.texts().includes("no task matches"));
    expect(panel.ids("list")).toEqual([]);
    const inputs = panel.ids("input") as [number, number, number];
    const [create, save, open, , , , propose, , dispatch] = panel.ids("button") as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const [, , , , priority] = panel.ids("select") as [number, number, number, number, number];

    world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "off"));
    // Create.
    panel.send(inputs[0], "change", { value: "write the docs" });
    await panel.until(() => panel.prop(create, "disabled") === false);
    panel.send(create, "click", {});
    await panel.until(() => panel.ids("list").length === 1);
    const [list] = panel.ids("list") as [number];
    await panel.until(() => (panel.prop(list, "items") as ReadonlyArray<string>)?.length === 1);
    const id = (await Effect.runPromise(panel.board.tasks("demo")))[0]!.id;
    expect(panel.prop(list, "items")).toEqual([`${id} [open] p2 write the docs`]);
    // Nothing is selected, so nothing can be saved or moved.
    expect(panel.prop(save, "disabled")).toBe(true);
    expect(panel.prop(propose, "disabled")).toBe(true);

    // Edit.
    panel.send(list, "select", { index: 0 });
    await panel.until(() => panel.prop(inputs[1], "value") === "write the docs");
    panel.send(inputs[1], "change", { value: "write the manual" });
    panel.send(inputs[2], "change", { value: "docs, urgent" });
    panel.send(priority, "select", { index: 0 });
    await panel.until(() => panel.prop(save, "disabled") === false);
    panel.send(save, "click", {});
    await panel.until(() => panel.texts().includes(`saved ${id}`));
    const edited = (await Effect.runPromise(panel.board.tasks("demo")))[0]!;
    expect(edited).toMatchObject({
      title: "write the manual",
      priority: 1,
      labels: ["docs", "urgent"],
    });

    // Dispatch: the panel shows the off step first, asks to confirm, then
    // dispatches through the operator's override, which reaches the (idle) fleet.
    await panel.until(() => panel.texts().includes("the author step is off for this task"));
    panel.send(dispatch, "click", {});
    await panel.until(() =>
      panel.texts().includes("the author step is off for this task; dispatch anyway?"),
    );
    expect(panel.texts()).toContain("confirm dispatch");
    panel.send(dispatch, "click", {});
    await panel.until(() => panel.texts().some((line) => line.includes("this fleet is idle")));

    // Move: a moves the status allows are enabled, the rest are not.
    expect(panel.prop(propose, "disabled")).toBe(false);
    expect(panel.prop(open, "disabled")).toBe(true);
    panel.send(propose, "click", {});
    await panel.until(() => panel.texts().includes(`${id}: propose`));
    expect((await Effect.runPromise(panel.board.tasks("demo")))[0]!.status).toBe("proposed");
    panel.send(open, "click", {});
    await panel.until(() => panel.texts().includes(`${id}: open`));

    await panel.close();
  }, 30_000);
});
