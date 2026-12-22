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
import type { Graph } from "../../src/foreman-client.ts";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { sample } from "../tasks/sample.ts";
import { TaskDetail } from "./index.ts";
import { statusOffers, supportOf } from "./offers.ts";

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

/** The panel on a page, driven by the selection and the fleet's graph. */
const mounted = (options: {
  readonly board: Board;
  readonly tokens?: ReadonlyArray<FactoryToken>;
}) =>
  Effect.gen(function* () {
    const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
    const graph = yield* SubscriptionRef.make<typeof Graph.Type>([]);
    const page = yield* drawn(
      TaskDetail(options.board, {
        selection,
        graph: SubscriptionRef.changes(graph),
        factory: Stream.make({ boxes: [{ tokens: options.tokens ?? [] }] }),
        logEvery: "30 millis",
      }),
    );
    const field = (placeholder: string) =>
      page
        .elements()
        .find(
          ({ tag, props }) =>
            (tag === "input" || tag === "textarea") && props["placeholder"] === placeholder,
        );
    return {
      ...page,
      selection,
      field,
      type: (placeholder: string, value: string, event = "change") =>
        expect(field(placeholder)?.send(event, { value })).toBe(true),
      pickPriority: (index: number) =>
        expect(page.elements("select")[0]?.send("select", { index })).toBe(true),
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

      // A project is not a task: nothing is drawn.
      yield* SubscriptionRef.set(
        panel.selection,
        Option.some<Selectable>({ _tag: "Project", name: "demo" }),
      );
      expect(panel.texts()).toEqual([]);

      yield* panel.pick(id);
      yield* until(() => panel.field("title") !== undefined);
      yield* until(() => panel.field("title")?.props["value"] === "write the docs");
      // The floor's step and time in step stand beside the tracker's status.
      yield* until(() => panel.texts().some((line) => line.includes("step author · 2m")));
      // Nothing differs yet, so there is nothing to save.
      expect(panel.hasButton("save title")).toBe(false);

      // A text field saves on its own, and only its own.
      panel.type("title", "write the manual");
      panel.type("description", "not yet saved");
      yield* until(() => panel.hasButton("save title"));
      yield* panel.click("save title");
      yield* until(() => panel.texts().includes("saved title"));
      expect((yield* board.tasks("demo"))[0]).toMatchObject({
        title: "write the manual",
        description: "",
      });
      // The description's edit is still the operator's, with its own buttons.
      expect(panel.hasButton("save description")).toBe(true);
      yield* panel.click("revert description");
      yield* until(() => !panel.hasButton("save description"));

      // Labels save on Enter; the priority saves when it is picked.
      panel.type("labels, comma separated", "docs, urgent, docs");
      panel.type("labels, comma separated", "docs, urgent, docs", "submit");
      yield* until(() => panel.texts().includes("saved labels"));
      panel.pickPriority(0);
      yield* until(() => panel.texts().includes("saved priority"));
      expect((yield* board.tasks("demo"))[0]).toMatchObject({
        priority: 1,
        labels: ["docs", "urgent"],
      });

      // The panel shows facts: the status moves and the dispatch are the command card's.
      for (const title of ["dispatch", "propose", "open", "start", "done", "cancel", "draft"]) {
        expect(panel.hasButton(title)).toBe(false);
      }

      yield* SubscriptionRef.set(panel.selection, Option.none());
      yield* until(() => panel.texts().length === 0);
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
            const task = (yield* board.tasks("demo")).find((one) => one.id === id)!;
            const supports = yield* supportOf(tracker);
            return statusOffers(task, yield* supports("demo"), tracker);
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
      const supports = yield* supportOf(narrow);
      const offers = statusOffers({ id, status: "open" }, yield* supports("demo"), narrow);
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
      yield* until(() => panel.field("title") !== undefined);
      yield* until(() => panel.field("title")?.props["disabled"] === true);
      expect(panel.texts()).toContain("the demo tracker cannot change the title");
      expect(panel.texts()).toContain("the demo tracker cannot change the priority");
      expect(panel.field("labels, comma separated")?.props["disabled"]).toBe(false);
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
        yield* until(() => panel.field("title")?.props["value"] === "renamed elsewhere");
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
      yield* until(() => panel.field("title") !== undefined);
      const node = { ...sample[1]!, id, project: "demo", epic: null, title: "before" };
      yield* panel.publish([node]);
      // The graph says the task changed: the second read starts, and its answer is late.
      yield* panel.publish([{ ...node, title: "changed" }]);
      yield* until(() => reads === 2);

      panel.type("title", "after");
      yield* panel.click("save title");
      yield* until(() => panel.texts().includes("saved title"));
      // Once the late answer has arrived, the title is still the saved one.
      yield* Deferred.succeed(gate, undefined);
      yield* until(() => delivered);
      // fixed wait: the late answer changes nothing when it is ignored, so no event says it was handled.
      yield* Effect.sleep("300 millis");
      expect(panel.field("title")?.props["value"]).toBe("after");
    }),
  );
});
