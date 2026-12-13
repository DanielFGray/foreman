import { world } from "foreman/scratch-demo-world";
import { connectionAt } from "tasks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Context, Effect, Exit, Layer, Option, Scope, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { setProjectStep } from "foreman/policy";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { CanvasCommand, Op } from "../../src/contract.ts";
import type { Graph } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewFor } from "../../src/views.ts";
import { makeWireHost, type WireNode } from "../../src/wire-host.ts";
import { graphOf } from "./fixtures.ts";
import { Tasks } from "./index.ts";
import { height } from "./layout.ts";
import { sample } from "./sample.ts";

beforeAll(() => Effect.runPromise(seedLadder(world.tasksDb)));

// The test files of one process share the scratch store, so this one leaves it as it found it.
afterAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM items WHERE project = 'demo'`;
    }).pipe(Effect.provide(connectionAt(world.tasksDb))),
  ),
);

type Board = Parameters<typeof Tasks>[1];

/**
 * The panel drawn to a wire host and driven by the client events a canvas
 * would send. `graph` is the fleet's task graph; `focus` is the camera.
 */
const mounted = async (options: {
  readonly board: Board;
  readonly graph: Stream.Stream<typeof Graph.Type, string>;
  readonly focus: SubscriptionRef.SubscriptionRef<Option.Option<string>>;
  readonly scope: Scope.Closeable;
}) => {
  const ops: Array<Op> = [];
  const commands: Array<CanvasCommand> = [];
  const wire = makeWireHost((patch) => ops.push(...patch));
  const open = await Effect.runPromise(SubscriptionRef.make(true));
  await Effect.runPromise(
    viewFor("tasks", "hud.float", "Tasks", (canvas) =>
      Tasks(options.graph, options.board, canvas.focus, canvas.room, open),
    )
      .mount(wire, {
        ...NO_CANVAS,
        focus: SubscriptionRef.changes(options.focus),
        room: Stream.make(Option.some({ w: 900, h: 640 })),
        command: (command) =>
          Effect.sync(() => {
            commands.push(command);
          }),
      })
      .pipe(Effect.provideService(Scope.Scope, options.scope)),
  );
  const nodes = (node: WireNode = wire.root): Array<WireNode> => [
    node,
    ...node.children.flatMap((child) => nodes(child)),
  ];
  /** The latest value of `name` on node `id`. */
  const prop = (id: number, name: string) =>
    ops
      .flatMap((op) => (op._tag === "Prop" && op.id === id && op.name === name ? [op.value] : []))
      .at(-1);
  const textOf = (node: WireNode) => {
    const child = node.children[0]?.id;
    const op = ops.findLast((o) => (o._tag === "Text" || o._tag === "SetText") && o.id === child);
    return op !== undefined && "text" in op ? op.text : undefined;
  };
  const texts = () =>
    ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? op.text.split("\n") : []));
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 25) await Bun.sleep(25);
    expect(check()).toBe(true);
  };
  const button = (title: string) =>
    nodes().find((node) => node.tag === "button" && textOf(node) === title);
  /** The selects whose first option is `title`. */
  const select = (title: string) =>
    nodes().find(
      (node) =>
        node.tag === "select" &&
        (prop(node.id, "options") as ReadonlyArray<string> | undefined)?.[0] === title,
    );
  const inputs = (placeholder: string) =>
    nodes().filter((node) => node.tag === "input" && prop(node.id, "placeholder") === placeholder);
  const list = () => nodes().find((node) => node.tag === "list");
  const items = () => (list() === undefined ? [] : (prop(list()!.id, "items") as string[])) ?? [];
  const send = (node: WireNode | undefined, event: string, payload: unknown) => {
    expect(node).toBeDefined();
    expect(wire.event(node!.id, event, payload)).toBe(true);
  };
  const click = async (title: string) => {
    await until(() => button(title) !== undefined);
    send(button(title), "click", {});
  };
  return {
    ...options,
    commands,
    open,
    nodes,
    prop,
    texts,
    until,
    button,
    select,
    inputs,
    list,
    items,
    send,
    click,
    shapes: () => nodes().find((node) => node.tag === "shapes"),
  };
};

const boardOn = async (scope: Scope.Closeable) =>
  Context.get(
    await Effect.runPromise(
      Layer.buildWithScope(
        TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer),
        scope,
      ),
    ),
    TaskBoard,
  );

const focusOn = (project: string | null) =>
  Effect.runPromise(SubscriptionRef.make(project === null ? Option.none() : Option.some(project)));

describe("tasks panel", () => {
  test("creates a task, edits it, moves its status and dispatches past an off step once confirmed", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      const panel = await mounted({
        board,
        graph: graphOf(board),
        focus: await focusOn("demo"),
        scope,
      });
      world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "off"));
      // An empty project says so, with no empty list under the filters.
      await panel.until(() => panel.texts().includes("no task matches"));
      expect(panel.list()).toBeUndefined();

      // Create.
      panel.send(panel.inputs("title")[0], "change", { value: "write the docs" });
      await panel.until(() => panel.prop(panel.button("create")!.id, "disabled") === false);
      await panel.click("create");
      await panel.until(() => panel.items().length === 1);
      const id = (await Effect.runPromise(board.tasks("demo")))[0]!.id;
      expect(panel.items()).toEqual([`${id} [open] p2 write the docs`]);
      // Nothing is selected, so nothing can be saved or moved.
      expect(panel.prop(panel.button("save")!.id, "disabled")).toBe(true);
      expect(panel.prop(panel.button("propose")!.id, "disabled")).toBe(true);

      // Edit: selecting a row only selects; the form below holds the task.
      panel.send(panel.list(), "select", { index: 0 });
      const form = () => panel.inputs("title")[1]!;
      await panel.until(() => panel.prop(form().id, "value") === "write the docs");
      panel.send(form(), "change", { value: "write the manual" });
      panel.send(panel.inputs("labels, comma separated")[0], "change", { value: "docs, urgent" });
      panel.send(panel.select("1 high"), "select", { index: 0 });
      await panel.until(() => panel.prop(panel.button("save")!.id, "disabled") === false);
      await panel.click("save");
      await panel.until(() => panel.texts().includes(`saved ${id}`));
      expect((await Effect.runPromise(board.tasks("demo")))[0]).toMatchObject({
        title: "write the manual",
        priority: 1,
        labels: ["docs", "urgent"],
      });

      // Dispatch: the panel shows the off step first, asks to confirm, then
      // dispatches through the operator's override, which reaches the (idle) fleet.
      await panel.until(() => panel.texts().includes("the author step is off for this task"));
      await panel.click("dispatch");
      await panel.until(() =>
        panel.texts().includes("the author step is off for this task; dispatch anyway?"),
      );
      await panel.click("confirm dispatch");
      await panel.until(() => panel.texts().some((line) => line.includes("this fleet is idle")));

      // Move: the moves the status allows are enabled, the rest are not.
      expect(panel.prop(panel.button("propose")!.id, "disabled")).toBe(false);
      expect(panel.prop(panel.button("open")!.id, "disabled")).toBe(true);
      await panel.click("propose");
      await panel.until(() => panel.texts().includes(`${id}: propose`));
      expect((await Effect.runPromise(board.tasks("demo")))[0]!.status).toBe("proposed");
      await panel.click("open");
      await panel.until(() => panel.texts().includes(`${id}: open`));
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }, 30_000);

  test("the graph's nodes select, and the list keeps the filter and the selection", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "off"));
      const id = await Effect.runPromise(
        board.create({
          title: "Tree card",
          description: "Read from tracker",
          labels: [],
          project: "demo",
        }),
      );
      // The fleet's graph: the sample plan and the task the board holds.
      const graph = [
        ...sample,
        { ...sample[1]!, id, project: "demo", epic: null, title: "Tree card" },
      ];
      const panel = await mounted({
        board,
        graph: Stream.make(graph),
        focus: await focusOn("demo"),
        scope,
      });
      await panel.until(() => panel.items().length === 1);

      // The filter reaches the list and, after the switch, the graph.
      const search = () => panel.inputs("Find task")[0];
      panel.send(search(), "change", { value: "nothing like it" });
      await panel.until(() => panel.texts().includes("no task matches"));
      panel.send(search(), "change", { value: "tree" });
      await panel.until(() => panel.items().length === 1);

      await panel.click("Graph");
      await panel.until(() => panel.shapes() !== undefined);
      expect(panel.list()).toBeUndefined();
      await panel.until(() => panel.texts().some((text) => text.startsWith("1 tasks")));
      expect(panel.prop(panel.inputs("Find task")[0]!.id, "value")).toBe("tree");

      // A press on the node selects it: nothing else happens to the task.
      expect(panel.prop(panel.button("save")!.id, "disabled")).toBe(true);
      panel.send(panel.shapes(), "press", { x: 450, y: height / 2 });
      await panel.until(() => panel.texts().includes(`edit ${id} · ready`));
      await panel.until(() => panel.prop(panel.inputs("title")[0]!.id, "value") === "Tree card");
      expect(
        (await Effect.runPromise(board.tasks("demo"))).find((t) => t.id === id)?.priority,
      ).toBe(2);

      // Back in the list, the row is the selected one and the form is still the task's.
      await panel.click("List");
      await panel.until(() => panel.list() !== undefined);
      expect(panel.prop(panel.list()!.id, "selected")).toBe(0);
      expect(panel.prop(panel.inputs("title")[1]!.id, "value")).toBe("Tree card");
      expect(panel.prop(panel.inputs("Find task")[0]!.id, "value")).toBe("tree");

      // The form edits the priority, confirms a held dispatch and flies to the task.
      panel.send(panel.select("1 high"), "select", { index: 0 });
      await panel.click("save");
      await panel.until(() => panel.texts().includes(`saved ${id}`));
      expect(
        (await Effect.runPromise(board.tasks("demo"))).find((t) => t.id === id)?.priority,
      ).toBe(1);
      await panel.click("dispatch");
      await panel.click("confirm dispatch");
      await panel.until(() => panel.texts().some((line) => line.includes("this fleet is idle")));
      await panel.click("Fly to task");
      await panel.until(() => panel.commands.length === 1);
      expect(panel.commands).toEqual([{ _tag: "PanToTask", project: "demo", id }]);
      // Flying leaves the panel where it is.
      expect(SubscriptionRef.getUnsafe(panel.open)).toBe(true);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }, 30_000);

  test("follows the camera's project, keeps the pinned ones, and shows every project with neither", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const refused = () => Effect.die("this test writes nothing");
      const board = {
        projects: Effect.succeed(["Studio", "Hosting"]),
        tasks: refused,
        supports: refused,
        hold: refused,
        edit: refused,
        setPriority: refused,
        setLabels: refused,
        create: refused,
        move: refused,
        dispatch: refused,
      } as unknown as Board;
      const focus = await focusOn("Studio");
      const panel = await mounted({ board, graph: Stream.make(sample), focus, scope });
      const rows = () => panel.items().map((row) => row.split(" ")[0]);
      const studio = ["a", "f", "b", "c", "d", "e", "h", "g"].sort();
      await panel.until(() => rows().length > 0);
      // The camera's project: Hosting's task `i` is not a row.
      expect(rows().toSorted()).toEqual(studio);

      // The camera moves to Hosting, and the list follows it.
      await Effect.runPromise(SubscriptionRef.set(focus, Option.some("Hosting")));
      await panel.until(() => rows().join() === "i");

      // Pin Studio: both show. The picker lists the camera's project first.
      const picker = () => panel.select("Projects…")!;
      expect(panel.prop(picker().id, "options")).toEqual([
        "Projects…",
        "All projects",
        "+ Hosting (camera)",
        "+ Studio",
      ]);
      panel.send(picker(), "select", { index: 3 });
      await panel.until(() => rows().length === studio.length + 1);
      expect(panel.prop(picker().id, "options")).toContain("− Studio");

      // The camera goes back to Studio: the pin keeps Studio, and Hosting leaves with the camera.
      await Effect.runPromise(SubscriptionRef.set(focus, Option.some("Studio")));
      await panel.until(() => !rows().includes("i"));
      expect(rows().toSorted()).toEqual(studio);

      // "All projects" clears the pins; a camera on no project shows every project.
      panel.send(picker(), "select", { index: 1 });
      await Effect.runPromise(SubscriptionRef.set(focus, Option.none()));
      await panel.until(() => rows().includes("i"));
      expect(rows().length).toBe(studio.length + 1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }, 30_000);
});
