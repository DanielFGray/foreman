import { ScratchWorld } from "foreman/scratch-world";
import { until } from "foreman/test-wait";
import { connectionAt } from "tasks";
import { expect, layer } from "@effect/vitest";
import { Deferred, Effect, Exit, Layer, Option, Stream, SubscriptionRef } from "effect";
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

/** One task board over a scratch world with the ladder seeded, for the whole file. */
const boardLayer = ScratchWorld.with("demo", (world) =>
  TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer).pipe(
    Layer.provide(Layer.effectDiscard(seedLadder(world.tasksDb))),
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

/**
 * The panel drawn to a wire host, driven by the canvas's selection and the
 * fleet's graph. The view stays until the test's scope closes.
 */
const mounted = (options: {
  readonly board: Board;
  readonly tokens?: ReadonlyArray<FactoryToken>;
}) =>
  Effect.gen(function* () {
    const ops: Array<Op> = [];
    const commands: Array<CanvasCommand> = [];
    const wire = makeWireHost((patch) => ops.push(...patch));
    const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
    const graph = yield* SubscriptionRef.make<typeof Graph.Type>([]);
    const open = yield* SubscriptionRef.make(true);
    yield* viewFor(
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
    ).mount(wire, {
      ...NO_CANVAS,
      selection: SubscriptionRef.changes(selection),
      command: (command) => Effect.sync(() => void commands.push(command)),
    });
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
    const click = (title: string) =>
      until(() => button(title) !== undefined).pipe(
        Effect.andThen(Effect.sync(() => send(button(title), "click", {}))),
      );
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
      select: (title: string) =>
        nodes().find(
          (node) =>
            node.tag === "select" &&
            (prop(node.id, "options") as ReadonlyArray<string> | undefined)?.[0] === title,
        ),
      select_: (node: WireNode | undefined, index: number) => send(node, "select", { index }),
      /** What the frame's close button runs. */
      close: SubscriptionRef.set(open, false),
      pick: (id: string) => SubscriptionRef.set(selection, picked(id)),
      publish: (value: typeof Graph.Type) => SubscriptionRef.set(graph, value),
    };
  });

const createTask = (board: TaskBoard["Service"], title: string) =>
  board.create({ title, description: "", labels: [], project: "demo" });

layer(boardLayer, { excludeTestServices: true })("the task detail panel", (it) => {
  it.effect("draws nothing until a task is selected, then edits each field in place", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const world = yield* ScratchWorld;
      world.writePolicy((policy) => ({
        ...policy,
        projects: { ...policy.projects, demo: { ...policy.projects["demo"], paused: true } },
      }));
      const id = yield* createTask(board, "write the docs");
      const panel = yield* mounted({ board, tokens: [token(id)] });

      // A card is not a task: nothing is drawn.
      yield* SubscriptionRef.set(
        panel.selection,
        Option.some<Selectable>({ _tag: "Card", address: "t1" }),
      );
      expect(panel.texts()).not.toContain("title");

      yield* panel.pick(id);
      yield* until(() => panel.field("input", "title") !== undefined);
      yield* until(
        () => panel.prop(panel.field("input", "title")!.id, "value") === "write the docs",
      );
      // The floor's step and time in step stand beside the tracker's status.
      yield* until(() => panel.texts().some((line) => line.includes("step author · 2m")));
      // Nothing differs yet, so there is nothing to save.
      expect(panel.button("save title")).toBeUndefined();

      // A text field saves on its own, and only its own.
      panel.send(panel.field("input", "title"), "change", { value: "write the manual" });
      panel.send(panel.field("textarea", "description"), "change", { value: "not yet saved" });
      yield* until(() => panel.button("save title") !== undefined);
      yield* panel.click("save title");
      yield* until(() => panel.texts().includes("saved title"));
      expect((yield* board.tasks("demo"))[0]).toMatchObject({
        title: "write the manual",
        description: "",
      });
      // The description's edit is still the operator's, with its own buttons.
      expect(panel.button("save description")).toBeDefined();
      yield* panel.click("revert description");
      yield* until(() => panel.button("save description") === undefined);

      // Labels save on Enter; the priority saves when it is picked.
      panel.send(panel.field("input", "labels, comma separated"), "change", {
        value: "docs, urgent, docs",
      });
      panel.send(panel.field("input", "labels, comma separated"), "submit", {
        value: "docs, urgent, docs",
      });
      yield* until(() => panel.texts().includes("saved labels"));
      panel.select_(panel.select("1 high"), 0);
      yield* until(() => panel.texts().includes("saved priority"));
      expect((yield* board.tasks("demo"))[0]).toMatchObject({
        priority: 1,
        labels: ["docs", "urgent"],
      });

      // The panel shows facts: the status moves and the dispatch are the command card's.
      for (const title of ["dispatch", "propose", "open", "start", "done", "cancel", "draft"]) {
        expect(panel.button(title)).toBeUndefined();
      }

      // Fly to the task, then close from the frame: the panel draws nothing until a task is picked.
      yield* panel.click("Fly to task");
      yield* until(() => panel.commands.length === 1);
      expect(panel.commands).toEqual([{ _tag: "PanToTask", project: "demo", id }]);
      yield* panel.close;
      yield* until(() => panel.button("Fly to task") === undefined);
      yield* panel.pick(id);
      yield* until(() => panel.button("Fly to task") !== undefined);
    }),
  );

  it.effect(
    "the status offers move a task and dispatch it past a pause, through the real board",
    () =>
      Effect.gen(function* () {
        const board = yield* TaskBoard;
        const world = yield* ScratchWorld;
        world.writePolicy((policy) => ({
          ...policy,
          projects: { ...policy.projects, demo: { ...policy.projects["demo"], paused: true } },
        }));
        const id = yield* createTask(board, "offered moves");
        const offersNow = (tracker: TaskBoard["Service"] = board) =>
          Effect.gen(function* () {
            const nodes = (yield* board.tasks("demo"))
              .filter((task) => task.id === id)
              .map((task) => ({
                ...sample[0]!,
                id: task.id,
                project: task.project,
                status: task.status,
              }));
            const supports = yield* supportsOf(tracker, nodes);
            return statusOffers(nodes, supports, tracker);
          });
        const named = (label: string) =>
          Effect.map(offersNow(), (offers) => offers.find((o) => o.label === label)!);

        // A queued task offers the moves its status allows, and its dispatch.
        const labels = (yield* offersNow()).map((offer) => offer.label);
        expect(labels).toContain("status: propose");
        expect(labels).toContain("dispatch");
        expect(labels).not.toContain("status: open");

        // The project is paused: the dispatch says so before it runs, then runs through the override.
        const dispatch = yield* named("dispatch");
        expect(yield* dispatch.warn!).toBe("the project is paused; dispatch anyway?");
        const sent = yield* Effect.exit(dispatch.run(""));
        expect(Exit.isFailure(sent) && String(sent.cause)).toContain("this fleet is idle");

        const done = yield* (yield* named("status: propose")).run("");
        expect(done.note).toBe(`${id}: propose`);
        const tasks = yield* board.tasks("demo");
        expect(tasks.find((task) => task.id === id)?.status).toBe("proposed");
      }),
  );

  it.effect("greys a status move its tracker cannot make", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const id = yield* createTask(board, "narrow tracker");
      const narrow: TaskBoard["Service"] = {
        ...board,
        supports: () => Effect.succeed({ fields: ["labels"], moves: ["open", "start"] }),
      };
      const node = { ...sample[0]!, id, project: "demo", status: "open" as const };
      const supports = yield* supportsOf(narrow, [node]);
      const offers = statusOffers([node], supports, narrow);
      expect(Object.fromEntries(offers.map((offer) => [offer.label, offer.disabled]))).toEqual({
        "status: start": false,
        "status: done": true,
        "status: cancel": true,
        "status: propose": true,
        "status: draft": true,
        dispatch: false,
      });
    }),
  );

  it.effect("greys a field its tracker cannot change, and says why", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const id = yield* createTask(board, "read only title");
      const narrow: Board = {
        ...board,
        supports: () => Effect.succeed({ fields: ["labels"], moves: ["open", "start"] }),
      };
      const panel = yield* mounted({ board: narrow });
      yield* panel.pick(id);
      yield* until(() => panel.field("input", "title") !== undefined);
      const title = () => panel.field("input", "title")!;
      yield* until(() => panel.prop(title().id, "disabled") === true);
      expect(panel.texts()).toContain("the demo tracker cannot change the title");
      expect(panel.texts()).toContain("the demo tracker cannot change the priority");
      expect(panel.prop(panel.field("input", "labels, comma separated")!.id, "disabled")).toBe(
        false,
      );
    }),
  );

  it.effect(
    "streams the log, and reads the task again when the fleet's graph says it changed",
    () =>
      Effect.gen(function* () {
        const board = yield* TaskBoard;
        const id = yield* createTask(board, "watched");
        // The tracker's log, which the test appends to as an agent would.
        const log: Array<{ message: string; createdAt: Date; author?: string }> = [];
        const panel = yield* mounted({
          board: { ...board, logs: () => Effect.sync(() => [...log]) },
        });
        yield* panel.pick(id);
        yield* until(() => panel.texts().includes("no log"));
        log.push({ message: "picked up", createdAt: new Date(0) });
        yield* until(() => panel.texts().includes("picked up"));
        // A GitHub or Linear comment keeps its author, shown as the show command does.
        log.push({ message: "tests green", createdAt: new Date(1), author: "ann" });
        yield* until(() =>
          panel
            .texts()
            .some((line) => line === "picked up\nann: tests green" || line === "ann: tests green"),
        );

        // A change the fleet's graph reports is read again; the first sighting reads nothing.
        const node = { ...sample[1]!, id, project: "demo", epic: null, title: "watched" };
        yield* panel.publish([node]);
        yield* board.edit(id, { title: "renamed elsewhere" });
        yield* panel.publish([{ ...node, title: "renamed elsewhere" }]);
        yield* until(
          () =>
            panel.prop(panel.field("input", "title")?.id ?? -1, "value") === "renamed elsewhere",
        );
      }),
  );

  it.effect("an answer to an earlier read cannot put the task back after a save", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const id = yield* createTask(board, "before");
      // The second read of the task reads at once and answers when the test lets it, as a slow tracker would.
      let reads = 0;
      let delivered = false;
      const gate = yield* Deferred.make<void>();
      const slow: Board = {
        ...board,
        tasks: (project) =>
          board
            .tasks(project)
            .pipe(
              Effect.tap(() =>
                ++reads === 2
                  ? Deferred.await(gate).pipe(Effect.andThen(Effect.sync(() => (delivered = true))))
                  : Effect.void,
              ),
            ),
      };
      const panel = yield* mounted({ board: slow });
      yield* panel.pick(id);
      yield* until(() => panel.field("input", "title") !== undefined);
      const node = { ...sample[1]!, id, project: "demo", epic: null, title: "before" };
      yield* panel.publish([node]);
      // The graph says the task changed: the second read starts, and its answer is late.
      yield* panel.publish([{ ...node, title: "changed" }]);
      yield* until(() => reads === 2);

      panel.send(panel.field("input", "title"), "change", { value: "after" });
      yield* panel.click("save title");
      yield* until(() => panel.texts().includes("saved title"));
      // Once the late answer has arrived, the title is still the saved one.
      yield* Deferred.succeed(gate, undefined);
      yield* until(() => delivered);
      // fixed wait: the late answer changes nothing when it is ignored, so no event says it was handled.
      yield* Effect.sleep("300 millis");
      expect(panel.prop(panel.field("input", "title")!.id, "value")).toBe("after");
    }),
  );
});
