import { world } from "./scratch-demo-world.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { connectionAt } from "tasks";
import { idleFleet } from "./idle-fleet.ts";
import { noQuota } from "./offline-host.ts";
import { setProjectStep } from "./policy.ts";
import { seedLadder } from "./scratch-store.ts";
import { movesFrom, TaskBoard } from "./task-board.ts";

beforeAll(() => Effect.runPromise(seedLadder(world.tasksDb)));

/** Runs `use` on a board built over the scratch world and an idle fleet. */
const onBoard = <A, E>(use: (board: TaskBoard["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Layer.build(TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb))).pipe(
        Effect.flatMap((context) => TaskBoard.use(use).pipe(Effect.provideContext(context))),
      ),
    ),
  );

describe("movesFrom", () => {
  test("lists the moves the task machine takes from a status", () => {
    expect(movesFrom("open")).toEqual(["propose", "draft", "start", "done", "cancel"]);
    expect(movesFrom("proposed")).toEqual(["draft", "open", "cancel"]);
    expect(movesFrom("done")).toEqual(["open", "start"]);
    expect(movesFrom("blocked")).toEqual([]);
  });
});

describe("the task board over a tasks project", () => {
  test("lists the registered projects, and says every field and move is supported", async () => {
    const seen = await onBoard((board) =>
      Effect.all({
        projects: board.projects,
        supports: board.supports("demo"),
        tasks: board.tasks("demo"),
      }),
    );
    // Guards the other tests: a store that is not the scratch one holds tasks already.
    expect(seen.tasks).toEqual([]);
    expect(seen.projects).toEqual(["demo"]);
    expect(seen.supports).toEqual({
      fields: ["title", "description", "definitionOfDone", "priority", "labels"],
      moves: ["open", "start", "done", "cancel", "propose", "draft"],
    });
  });

  test("creates, edits, labels, prioritises and moves a task through the tracker", async () => {
    const shown = await onBoard((board) =>
      Effect.gen(function* () {
        const id = yield* board.create({
          project: "demo",
          title: "first",
          description: "text",
          labels: ["a"],
        });
        yield* board.edit(id, { title: "renamed", definitionOfDone: "it works" });
        yield* board.setPriority(id, 1);
        yield* board.setLabels(id, ["b", "c"]);
        const created = (yield* board.tasks("demo")).find((task) => task.id === id);
        yield* board.move(id, "propose");
        const proposed = (yield* board.tasks("demo")).find((task) => task.id === id);
        yield* board.move(id, "open");
        yield* board.move(id, "start");
        yield* board.move(id, "done");
        const done = (yield* board.tasks("demo")).find((task) => task.id === id);
        return { created, proposed, done };
      }),
    );
    expect(shown.created).toMatchObject({
      title: "renamed",
      description: "text",
      definitionOfDone: "it works",
      priority: 1,
      labels: ["b", "c"],
      status: "open",
      epic: Option.none(),
    });
    expect(shown.proposed?.status).toBe("proposed");
    expect(shown.proposed?.moves).toEqual(["draft", "open", "cancel"]);
    expect(shown.done?.status).toBe("done");
  });

  test("a move the task's status does not allow fails with the tracker's reason", async () => {
    const failure = await onBoard((board) =>
      Effect.gen(function* () {
        const id = yield* board.create({
          project: "demo",
          title: "t",
          description: "",
          labels: [],
        });
        yield* board.move(id, "cancel");
        return yield* board.move(id, "done").pipe(Effect.flip);
      }),
    );
    expect(failure._tag).toBe("BoardError");
    expect(failure.detail.length).toBeGreaterThan(0);
  });

  test("a dispatch obeys the policy: an off author step refuses and says why, an ask step asks", async () => {
    world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "off"));
    const off = await onBoard((board) =>
      Effect.gen(function* () {
        const id = yield* board.create({
          project: "demo",
          title: "go",
          description: "",
          labels: [],
        });
        return yield* board.dispatch(id).pipe(Effect.flip);
      }),
    );
    expect(off.detail).toBe(
      "the author step is off: set it with foreman policy, then dispatch again",
    );

    world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "ask"));
    const asks = await onBoard((board) =>
      Effect.gen(function* () {
        const id = yield* board.create({
          project: "demo",
          title: "go",
          description: "",
          labels: [],
        });
        const failure = yield* board.dispatch(id).pipe(Effect.flip);
        return { id, failure };
      }),
    );
    expect(asks.failure.detail).toBe(`the author step asks first: foreman approve ${asks.id}`);
  });

  test("a dispatch the policy allows reaches the fleet, which here has no multiplexer", async () => {
    world.writePolicy((policy) => setProjectStep(policy, "demo", "author", "on"));
    const failure = await onBoard((board) =>
      Effect.gen(function* () {
        const id = yield* board.create({
          project: "demo",
          title: "go",
          description: "",
          labels: [],
        });
        return yield* board.dispatch(id).pipe(Effect.flip);
      }),
    );
    expect(failure.detail).toContain("this fleet is idle");
  });
});
