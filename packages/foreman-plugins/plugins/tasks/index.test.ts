import { ScratchWorld } from "foreman/scratch-world";
import { until } from "foreman/test-wait";
import { connectionAt } from "tasks";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Stream, SubscriptionRef } from "effect";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import type { Graph } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewFor } from "../../src/views.ts";
import { makeWireHost, type WireNode } from "../../src/wire-host.ts";
import { graphOf } from "./fixtures.ts";
import { Tasks } from "./index.ts";
import { height } from "./layout.ts";
import { sample } from "./sample.ts";

/** One task board over a scratch world with the ladder seeded, for the whole file. */
const boardLayer = ScratchWorld.with("demo", (world) =>
  TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer).pipe(
    Layer.provide(Layer.effectDiscard(seedLadder(world.tasksDb))),
  ),
);

type Board = Parameters<typeof Tasks>[1];

/**
 * The panel drawn to a wire host and driven by the client events a canvas
 * would send. `graph` is the fleet's task graph; `focus` is the camera and
 * `selection` the canvas's selection. The view stays until the test's scope
 * closes.
 */
const mounted = (options: {
  readonly board: Board;
  readonly graph: Stream.Stream<typeof Graph.Type, string>;
  readonly focus: SubscriptionRef.SubscriptionRef<Option.Option<string>>;
  readonly selection?: SubscriptionRef.SubscriptionRef<Option.Option<Selectable>>;
}) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const commands: Array<CanvasCommand> = [];
    const wire = makeWireHost((patch) => ops.push(...patch));
    const open = yield* SubscriptionRef.make(true);
    yield* viewFor("tasks", "hud.float", "Tasks", (canvas) =>
      Tasks(options.graph, options.board, canvas.focus, canvas.selection, canvas.room, open),
    ).mount(wire, {
      ...NO_CANVAS,
      focus: SubscriptionRef.changes(options.focus),
      ...(options.selection === undefined
        ? {}
        : { selection: SubscriptionRef.changes(options.selection) }),
      room: Stream.make(Option.some({ w: 900, h: 640 })),
      command: (command) =>
        Effect.sync(() => {
          commands.push(command);
        }),
    });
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
      nodes().filter(
        (node) => node.tag === "input" && prop(node.id, "placeholder") === placeholder,
      );
    const list = () => nodes().find((node) => node.tag === "list");
    const items = () => (list() === undefined ? [] : (prop(list()!.id, "items") as string[])) ?? [];
    const send = (node: WireNode | undefined, event: string, payload: unknown) => {
      expect(node).toBeDefined();
      expect(wire.event(node!.id, event, payload)).toBe(true);
    };
    const click = (title: string) =>
      until(() => button(title) !== undefined).pipe(
        Effect.andThen(Effect.sync(() => send(button(title), "click", {}))),
      );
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
  });

const focusOn = (project: string | null) =>
  SubscriptionRef.make(project === null ? Option.none<string>() : Option.some(project));

layer(boardLayer, { excludeTestServices: true })("tasks panel", (it) => {
  it.effect("creates a task, and a row asks the canvas to select it", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const panel = yield* mounted({
        board,
        graph: graphOf(board),
        focus: yield* focusOn("demo"),
      });
      // An empty project says so, with no empty list under the filters.
      yield* panel.until(() => panel.texts().includes("no task matches"));
      expect(panel.list()).toBeUndefined();

      // Create.
      panel.send(panel.inputs("title")[0], "change", { value: "write the docs" });
      yield* panel.until(() => panel.prop(panel.button("create")!.id, "disabled") === false);
      yield* panel.click("create");
      yield* panel.until(() => panel.items().length === 1);
      const id = (yield* board.tasks("demo"))[0]!.id;
      expect(panel.items()).toEqual([`${id} [open] p2 write the docs`]);
      // The panel holds no edit form: a task is edited in the detail panel.
      expect(panel.button("save")).toBeUndefined();
      expect(panel.inputs("description")).toEqual([]);

      // A row only selects: it asks the canvas, and writes nothing.
      panel.send(panel.list(), "select", { index: 0 });
      yield* panel.until(() => panel.commands.length === 1);
      expect(panel.commands).toEqual([
        { _tag: "Select", selection: { _tag: "Task", id, project: "demo" } },
      ]);
      expect((yield* board.tasks("demo"))[0]).toMatchObject({
        title: "write the docs",
        status: "open",
      });
    }),
  );

  it.effect(
    "the graph's nodes select, and the list keeps the filter and shows the canvas's selection",
    () =>
      Effect.gen(function* () {
        const board = yield* TaskBoard;
        const id = yield* board.create({
          title: "Tree card",
          description: "Read from tracker",
          labels: [],
          project: "demo",
        });
        // The fleet's graph: the sample plan and the task the board holds.
        const graph = [
          ...sample,
          { ...sample[1]!, id, project: "demo", epic: null, title: "Tree card" },
        ];
        const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
        const panel = yield* mounted({
          board,
          graph: Stream.make(graph),
          focus: yield* focusOn("demo"),
          selection,
        });
        yield* panel.until(() => panel.items().length === 1);

        // The filter reaches the list and, after the switch, the graph.
        const search = () => panel.inputs("Find task")[0];
        panel.send(search(), "change", { value: "nothing like it" });
        yield* panel.until(() => panel.texts().includes("no task matches"));
        panel.send(search(), "change", { value: "tree" });
        yield* panel.until(() => panel.items().length === 1);

        yield* panel.click("Graph");
        yield* panel.until(() => panel.shapes() !== undefined);
        expect(panel.list()).toBeUndefined();
        yield* panel.until(() => panel.texts().some((text) => text.startsWith("1 tasks")));
        expect(panel.prop(panel.inputs("Find task")[0]!.id, "value")).toBe("tree");

        // A press on the node asks the canvas to select the task, and nothing else happens to it.
        panel.send(panel.shapes(), "press", { x: 450, y: height / 2 });
        yield* panel.until(() => panel.commands.length === 1);
        expect(panel.commands).toEqual([
          { _tag: "Select", selection: { _tag: "Task", id, project: "demo" } },
        ]);

        // The canvas answers with the selection (a dot on the floor would too): the list shows it.
        yield* SubscriptionRef.set(
          selection,
          Option.some<Selectable>({ _tag: "Task", id, project: "demo" }),
        );
        yield* panel.click("List");
        yield* panel.until(() => panel.list() !== undefined);
        yield* panel.until(() => panel.prop(panel.list()!.id, "selected") === 0);
        expect(panel.prop(panel.inputs("Find task")[0]!.id, "value")).toBe("tree");

        // A selection that is not a task selects no row.
        yield* SubscriptionRef.set(
          selection,
          Option.some<Selectable>({ _tag: "Card", address: "t1" }),
        );
        yield* panel.until(() => panel.prop(panel.list()!.id, "selected") === null);
      }),
  );

  it.effect(
    "follows the camera's project, keeps the pinned ones, and shows every project with neither",
    () =>
      Effect.gen(function* () {
        const refused = () => Effect.die("this test writes nothing");
        const board = {
          projects: Effect.succeed(["Studio", "Hosting"]),
          create: refused,
        } as unknown as Board;
        const focus = yield* focusOn("Studio");
        const panel = yield* mounted({ board, graph: Stream.make(sample), focus });
        const rows = () => panel.items().map((row) => row.split(" ")[0]);
        const studio = ["a", "f", "b", "c", "d", "e", "h", "g"].sort();
        yield* panel.until(() => rows().length > 0);
        // The camera's project: Hosting's task `i` is not a row.
        expect(rows().toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual(studio);

        // The camera moves to Hosting, and the list follows it.
        yield* SubscriptionRef.set(focus, Option.some("Hosting"));
        yield* panel.until(() => rows().join() === "i");

        // Pin Studio: both show. The picker lists the camera's project first.
        const picker = () => panel.select("Projects…")!;
        expect(panel.prop(picker().id, "options")).toEqual([
          "Projects…",
          "All projects",
          "+ Hosting (camera)",
          "+ Studio",
        ]);
        panel.send(picker(), "select", { index: 3 });
        yield* panel.until(() => rows().length === studio.length + 1);
        expect(panel.prop(picker().id, "options")).toContain("− Studio");

        // The camera goes back to Studio: the pin keeps Studio, and Hosting leaves with the camera.
        yield* SubscriptionRef.set(focus, Option.some("Studio"));
        yield* panel.until(() => !rows().includes("i"));
        expect(rows().toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual(studio);

        // "All projects" clears the pins; a camera on no project shows every project.
        panel.send(picker(), "select", { index: 1 });
        yield* SubscriptionRef.set(focus, Option.none());
        yield* panel.until(() => rows().includes("i"));
        expect(rows().length).toBe(studio.length + 1);
      }),
  );
});
