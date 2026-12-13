import "foreman/scratch-demo-world";
import { scratchWorld } from "foreman/scratch-world";
import { connectionAt } from "tasks";
import { expect, test } from "bun:test";
import { Context, Effect, Exit, Layer, Option, Scope, Stream, SubscriptionRef } from "effect";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { setProjectStep } from "foreman/policy";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { Op, CanvasCommand } from "../../src/contract.ts";
import { NO_CANVAS, viewFor } from "../../src/views.ts";
import { makeWireHost, type WireNode } from "../../src/wire-host.ts";
import { TechTree } from "./index.ts";
import { drawing, layout, height } from "./layout.ts";
import { sample } from "./sample.ts";

const filter = {
  projects: ["Studio"],
  query: "",
  label: "",
  epic: "",
  priority: "",
  status: "",
  done: true,
};
test("filtering reflows visible dependencies and keeps the fleet ranks", () => {
  for (const priority of [false, true]) {
    const tree = layout(sample, filter, priority);
    expect(tree.ready.map((t) => t.id)).toEqual(["a", "f", "b"]);
    const draw = drawing(tree, 900, { x: 0, y: 0 }, priority);
    const ready = draw.shapes.flatMap((s) =>
      s._tag === "Rect" && s.tip?.endsWith("ready") ? [s] : [],
    );
    expect(ready.length).toBe(3);
    for (const axis of ["x", "y"] as const) {
      const positions = ready.map((r) => r[axis] + (axis === "x" ? r.w : r.h) / 2);
      expect(Math.min(...positions) + Math.max(...positions)).toBe(axis === "x" ? 900 : height);
    }
    expect(draw.shapes.some((s) => s._tag === "Text" && s.text.startsWith("#1 "))).toBe(true);
    expect(tree.nodes.has("i")).toBe(false);
    expect(layout(sample, { ...filter, done: false }, priority).nodes.has("e")).toBe(false);
    for (const projects of [[], ["Hosting", "Studio"]]) {
      const wide = layout(sample, { ...filter, projects }, priority);
      expect(wide.links.some((l) => l.from.task.id === "g" && l.to.task.id === "i")).toBe(true);
    }
    const search = layout(sample, { ...filter, query: "FOCUS" }, priority);
    expect([...search.nodes.keys()]).toEqual(["d"]);
    expect(search.nodes.get("d")).toMatchObject({ x: 0, y: 28 });
    expect(tree.nodes.get("d")).not.toMatchObject({ x: 0, y: 28 });
    expect([
      ...layout(
        sample,
        { ...filter, label: "design", epic: "ep1", status: "ready", priority: "2" },
        priority,
      ).nodes.keys(),
    ]).toEqual(["b"]);
  }
  expect(
    drawing(layout(sample, filter, false), 900, { x: 0, y: 0 }, false).shapes.some(
      (s) => s._tag === "Rect" && s.tip?.includes("2 open · 1 in_progress · 1 blocked · 1 done"),
    ),
  ).toBe(true);
});

test("card loads the board, edits priority, confirms a held dispatch and flies to the selected task", async () => {
  const world = scratchWorld();
  const scope = Scope.makeUnsafe();
  const run = Effect.runPromise;
  try {
    await run(seedLadder(world.tasksDb));
    world.writePolicy((p) => setProjectStep(p, "demo", "author", "off"));
    const board = Context.get(
      await run(
        Layer.buildWithScope(
          TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer),
          scope,
        ),
      ),
      TaskBoard,
    );
    const id = await run(
      board.create({
        title: "Tree card",
        description: "Read from tracker",
        labels: [],
        project: "demo",
      }),
    );
    const graph = [...sample, { ...sample[1]!, id, project: "demo", epic: null }];
    const open = await run(SubscriptionRef.make(false));
    const ops: Op[] = [];
    const commands: CanvasCommand[] = [];
    const wire = makeWireHost((patch) => ops.push(...patch));
    await run(
      viewFor("tree", "hud.float", "Task graph", () =>
        TechTree(
          Stream.make(graph),
          board,
          Stream.make(Option.some("demo")),
          Stream.make(Option.some({ w: 900, h: 640 })),
          open,
        ),
      )
        .mount(wire, {
          ...NO_CANVAS,
          command: (c) =>
            Effect.sync(() => {
              commands.push(c);
            }),
        })
        .pipe(Effect.provideService(Scope.Scope, scope)),
    );
    const nodes = (n: WireNode): WireNode[] => [n, ...n.children.flatMap(nodes)];
    const text = (n: WireNode) =>
      ops.findLast(
        (o) => (o._tag === "Text" || o._tag === "SetText") && o.id === n.children[0]?.id,
      );
    const button = (s: string) =>
      nodes(wire.root).find((n) => {
        const op = text(n);
        return n.tag === "button" && op && "text" in op && op.text === s;
      });
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 150 && !check(); i++) await Bun.sleep(15);
      expect(check()).toBe(true);
    };
    const click = async (s: string) => {
      await until(() => !!button(s));
      expect(wire.event(button(s)!.id, "click", {})).toBe(true);
    };
    const send = (tag: string, event: string, payload: unknown) =>
      expect(wire.event(nodes(wire.root).find((n) => n.tag === tag)!.id, event, payload)).toBe(
        true,
      );
    const seen = (s: string) =>
      ops.some((o) => o._tag === "Prop" && typeof o.value === "string" && o.value.includes(s));
    // Closed, it draws nothing: its button is the top bar's.
    await Bun.sleep(30);
    expect(nodes(wire.root).filter((n) => n.tag === "button")).toEqual([]);
    await run(SubscriptionRef.set(open, true));
    await until(() => ops.some((o) => "text" in o && o.text.includes("1 tasks")));
    send("shapes", "press", { x: 450, y: height / 2 });
    await until(() => seen("Read from tracker"));
    send("select", "select", { index: 0 });
    await until(() => seen("Saved P1"));
    expect((await run(board.tasks("demo"))).find((t) => t.id === id)?.priority).toBe(1);
    await click("Dispatch");
    await click("Confirm dispatch");
    await until(() => seen("this fleet is idle"));
    await click("Fly to task");
    await until(() => commands.length === 1);
    expect(commands).toEqual([{ _tag: "PanToTask", project: "demo", id }]);
    // Flying to the task closes the panel, and the button's state with it.
    await until(() => !SubscriptionRef.getUnsafe(open));
  } finally {
    await run(Scope.close(scope, Exit.void));
    world.cleanup();
  }
});
