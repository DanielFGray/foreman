import { world } from "foreman/scratch-demo-world";
import { until as untilTrue } from "foreman/test-wait";
import { connectionAt } from "tasks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Context, Effect, Exit, Layer, Option, Scope, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import type { FactoryToken } from "foreman/factory-view";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { CanvasCommand, Op, Selectable } from "../../src/contract.ts";
import type { Graph } from "../../src/foreman-client.ts";
import { NO_CANVAS, viewFor } from "../../src/views.ts";
import { makeWireHost, type WireNode } from "../../src/wire-host.ts";
import { sample } from "../tasks/sample.ts";
import { TaskDetail } from "./index.ts";
import { statusOffers, supportsOf } from "./offers.ts";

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

type Board = Parameters<typeof TaskDetail>[0];

const token = (key: string): FactoryToken => ({
  key,
  label: "Fix the belt",
  project: "demo",
  parent: null,
  lane: "authoring",
  state: "running",
  node: "author",
  via: null,
  waitsFor: [],
  actions: [],
  url: null,
  terminal: "t1",
  startedAt: new Date(Date.now() - 125_000).toISOString(),
  changes: null,
});

const picked = (id: string) => Option.some<Selectable>({ _tag: "Task", id, project: "demo" });

/** The panel drawn to a wire host, driven by the canvas's selection and the fleet's graph. */
const mounted = async (options: {
  readonly board: Board;
  readonly scope: Scope.Closeable;
  readonly tokens?: ReadonlyArray<FactoryToken>;
}) => {
  const ops: Array<Op> = [];
  const commands: Array<CanvasCommand> = [];
  const wire = makeWireHost((patch) => ops.push(...patch));
  const selection = await Effect.runPromise(SubscriptionRef.make(Option.none<Selectable>()));
  const graph = await Effect.runPromise(SubscriptionRef.make<typeof Graph.Type>([]));
  const open = await Effect.runPromise(SubscriptionRef.make(true));
  await Effect.runPromise(
    viewFor(
      "task-detail",
      "hud.right",
      "Task",
      (canvas) =>
        TaskDetail(options.board, {
          selection: canvas.selection,
          graph: SubscriptionRef.changes(graph),
          factory: Stream.make({ boxes: [{ tokens: options.tokens ?? [] }] }),
          open,
          logEvery: "30 millis",
        }),
      SubscriptionRef.set(open, false),
    )
      .mount(wire, {
        ...NO_CANVAS,
        selection: SubscriptionRef.changes(selection),
        command: (command) => Effect.sync(() => void commands.push(command)),
      })
      .pipe(Effect.provideService(Scope.Scope, options.scope)),
  );
  const nodes = (node: WireNode = wire.root): Array<WireNode> => [
    node,
    ...node.children.flatMap((child) => nodes(child)),
  ];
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
  const field = (tag: "input" | "textarea", placeholder: string) =>
    nodes().find((node) => node.tag === tag && prop(node.id, "placeholder") === placeholder);
  const send = (node: WireNode | undefined, event: string, payload: unknown) => {
    expect(node).toBeDefined();
    expect(wire.event(node!.id, event, payload)).toBe(true);
  };
  const click = async (title: string) => {
    await untilTrue(() => button(title) !== undefined);
    send(button(title), "click", {});
  };
  return {
    commands,
    selection,
    graph,
    prop,
    texts,
    button,
    field,
    send,
    click,
    until: untilTrue,
    select: (title: string) =>
      nodes().find(
        (node) =>
          node.tag === "select" &&
          (prop(node.id, "options") as ReadonlyArray<string> | undefined)?.[0] === title,
      ),
    select_: (node: WireNode | undefined, index: number) => send(node, "select", { index }),
    /** What the frame's close button runs. */
    close: () => Effect.runPromise(SubscriptionRef.set(open, false)),
    pick: (id: string) => Effect.runPromise(SubscriptionRef.set(selection, picked(id))),
    publish: (value: typeof Graph.Type) => Effect.runPromise(SubscriptionRef.set(graph, value)),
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

const createTask = (board: TaskBoard["Service"], title: string) =>
  Effect.runPromise(board.create({ title, description: "", labels: [], project: "demo" }));

describe("the task detail panel", () => {
  test("draws nothing until a task is selected, then edits each field in place", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      world.writePolicy((policy) => ({
        ...policy,
        projects: { ...policy.projects, demo: { ...policy.projects["demo"], paused: true } },
      }));
      const id = await createTask(board, "write the docs");
      const panel = await mounted({ board, scope, tokens: [token(id)] });

      // A card is not a task: nothing is drawn.
      await Effect.runPromise(
        SubscriptionRef.set(
          panel.selection,
          Option.some<Selectable>({ _tag: "Card", address: "t1" }),
        ),
      );
      expect(panel.texts()).not.toContain("title");

      await panel.pick(id);
      await untilTrue(() => panel.field("input", "title") !== undefined);
      await untilTrue(
        () => panel.prop(panel.field("input", "title")!.id, "value") === "write the docs",
      );
      // The floor's step and time in step stand beside the tracker's status.
      await untilTrue(() => panel.texts().some((line) => line.includes("step author · 2m")));
      // Nothing differs yet, so there is nothing to save.
      expect(panel.button("save title")).toBeUndefined();

      // A text field saves on its own, and only its own.
      panel.send(panel.field("input", "title"), "change", { value: "write the manual" });
      panel.send(panel.field("textarea", "description"), "change", { value: "not yet saved" });
      await untilTrue(() => panel.button("save title") !== undefined);
      await panel.click("save title");
      await untilTrue(() => panel.texts().includes("saved title"));
      expect((await Effect.runPromise(board.tasks("demo")))[0]).toMatchObject({
        title: "write the manual",
        description: "",
      });
      // The description's edit is still the operator's, with its own buttons.
      expect(panel.button("save description")).toBeDefined();
      await panel.click("revert description");
      await untilTrue(() => panel.button("save description") === undefined);

      // Labels save on Enter; the priority saves when it is picked.
      panel.send(panel.field("input", "labels, comma separated"), "change", {
        value: "docs, urgent, docs",
      });
      panel.send(panel.field("input", "labels, comma separated"), "submit", {
        value: "docs, urgent, docs",
      });
      await untilTrue(() => panel.texts().includes("saved labels"));
      panel.select_(panel.select("1 high"), 0);
      await untilTrue(() => panel.texts().includes("saved priority"));
      expect((await Effect.runPromise(board.tasks("demo")))[0]).toMatchObject({
        priority: 1,
        labels: ["docs", "urgent"],
      });

      // The panel shows facts: the status moves and the dispatch are the command card's.
      for (const title of ["dispatch", "propose", "open", "start", "done", "cancel", "draft"]) {
        expect(panel.button(title)).toBeUndefined();
      }

      // Fly to the task, then close from the frame: the panel draws nothing until a task is picked.
      await panel.click("Fly to task");
      await untilTrue(() => panel.commands.length === 1);
      expect(panel.commands).toEqual([{ _tag: "PanToTask", project: "demo", id }]);
      await panel.close();
      await untilTrue(() => panel.button("Fly to task") === undefined);
      await panel.pick(id);
      await untilTrue(() => panel.button("Fly to task") !== undefined);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("the status offers move a task and dispatch it past a held step, through the real board", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      world.writePolicy((policy) => ({
        ...policy,
        projects: { ...policy.projects, demo: { ...policy.projects["demo"], paused: true } },
      }));
      const id = await createTask(board, "offered moves");
      const offersNow = async (tracker: TaskBoard["Service"] = board) => {
        const nodes = (await Effect.runPromise(board.tasks("demo")))
          .filter((task) => task.id === id)
          .map((task) => ({
            ...sample[0]!,
            id: task.id,
            project: task.project,
            status: task.status,
          }));
        const supports = await Effect.runPromise(supportsOf(tracker, nodes));
        return statusOffers(nodes, supports, tracker);
      };
      const named = async (label: string) => (await offersNow()).find((o) => o.label === label)!;

      // A queued task offers the moves its status allows, and its dispatch.
      const labels = (await offersNow()).map((offer) => offer.label);
      expect(labels).toContain("status: propose");
      expect(labels).toContain("dispatch");
      expect(labels).not.toContain("status: open");

      // The project is paused: the dispatch says so before it runs, then runs through the override.
      const dispatch = await named("dispatch");
      expect(await Effect.runPromise(dispatch.warn!)).toBe(
        "the project is paused; dispatch anyway?",
      );
      const sent = await Effect.runPromiseExit(dispatch.run(""));
      expect(Exit.isFailure(sent) && String(sent.cause)).toContain("this fleet is idle");

      const done = await Effect.runPromise((await named("status: propose")).run(""));
      expect(done.note).toBe(`${id}: propose`);
      const tasks = await Effect.runPromise(board.tasks("demo"));
      expect(tasks.find((task) => task.id === id)?.status).toBe("proposed");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("greys a status move its tracker cannot make", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      const id = await createTask(board, "narrow tracker");
      const narrow: TaskBoard["Service"] = {
        ...board,
        supports: () => Effect.succeed({ fields: ["labels"], moves: ["open", "start"] }),
      };
      const node = { ...sample[0]!, id, project: "demo", status: "open" as const };
      const supports = await Effect.runPromise(supportsOf(narrow, [node]));
      const offers = statusOffers([node], supports, narrow);
      expect(Object.fromEntries(offers.map((offer) => [offer.label, offer.disabled]))).toEqual({
        "status: start": false,
        "status: done": true,
        "status: cancel": true,
        "status: propose": true,
        "status: draft": true,
        dispatch: false,
      });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("greys a field its tracker cannot change, and says why", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      const id = await createTask(board, "read only title");
      const narrow: Board = {
        ...board,
        supports: () => Effect.succeed({ fields: ["labels"], moves: ["open", "start"] }),
      };
      const panel = await mounted({ board: narrow, scope });
      await panel.pick(id);
      await untilTrue(() => panel.field("input", "title") !== undefined);
      const title = () => panel.field("input", "title")!;
      await untilTrue(() => panel.prop(title().id, "disabled") === true);
      expect(panel.texts()).toContain("the demo tracker cannot change the title");
      expect(panel.texts()).toContain("the demo tracker cannot change the priority");
      expect(panel.prop(panel.field("input", "labels, comma separated")!.id, "disabled")).toBe(
        false,
      );
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("streams the log, and reads the task again when the fleet's graph says it changed", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      const id = await createTask(board, "watched");
      // The tracker's log, which the test appends to as an agent would.
      const log: Array<{ message: string; createdAt: Date }> = [];
      const panel = await mounted({
        board: { ...board, logs: () => Effect.sync(() => [...log]) },
        scope,
      });
      await panel.pick(id);
      await untilTrue(() => panel.texts().includes("no log"));
      log.push({ message: "picked up", createdAt: new Date(0) });
      await untilTrue(() => panel.texts().includes("picked up"));
      log.push({ message: "tests green", createdAt: new Date(1) });
      await untilTrue(() =>
        panel.texts().some((line) => line === "picked up\ntests green" || line === "tests green"),
      );

      // A change the fleet's graph reports is read again; the first sighting reads nothing.
      const node = { ...sample[1]!, id, project: "demo", epic: null, title: "watched" };
      await panel.publish([node]);
      await Effect.runPromise(board.edit(id, { title: "renamed elsewhere" }));
      await panel.publish([{ ...node, title: "renamed elsewhere" }]);
      await untilTrue(
        () => panel.prop(panel.field("input", "title")?.id ?? -1, "value") === "renamed elsewhere",
      );
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("an answer to an earlier read cannot put the task back after a save", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const board = await boardOn(scope);
      const id = await createTask(board, "before");
      // The second read of the task reads at once and answers when the test lets it, as a slow tracker would.
      let reads = 0;
      let delivered = false;
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const slow: Board = {
        ...board,
        tasks: (project) =>
          board
            .tasks(project)
            .pipe(
              Effect.tap(() =>
                ++reads === 2
                  ? Effect.promise(() => gate).pipe(
                      Effect.andThen(Effect.sync(() => (delivered = true))),
                    )
                  : Effect.void,
              ),
            ),
      };
      const panel = await mounted({ board: slow, scope });
      await panel.pick(id);
      await untilTrue(() => panel.field("input", "title") !== undefined);
      const node = { ...sample[1]!, id, project: "demo", epic: null, title: "before" };
      await panel.publish([node]);
      // The graph says the task changed: the second read starts, and its answer is late.
      await panel.publish([{ ...node, title: "changed" }]);
      await untilTrue(() => reads === 2);

      panel.send(panel.field("input", "title"), "change", { value: "after" });
      await panel.click("save title");
      await untilTrue(() => panel.texts().includes("saved title"));
      // Once the late answer has arrived, the title is still the saved one.
      release();
      await untilTrue(() => delivered);
      // fixed wait: the late answer changes nothing when it is ignored, so no event says it was handled.
      await Bun.sleep(300);
      expect(panel.prop(panel.field("input", "title")!.id, "value")).toBe("after");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
