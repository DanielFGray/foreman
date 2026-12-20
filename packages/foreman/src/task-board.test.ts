import { describe, expect, layer, test } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { connectionAt } from "tasks";
import { idleFleet } from "./idle-fleet.ts";
import { noQuota } from "./offline-host.ts";
import { seedLadder, testLoginsLayer } from "./scratch-store.ts";
import { ScratchWorld } from "./scratch-world.ts";
import { movesFrom, TaskBoard } from "./task-board.ts";

/**
 * A board over the scratch world, with a ladder to dispatch to, and an idle
 * fleet. The board reads the policy file on each call, so a test may change it.
 */
const boardLayer = ScratchWorld.with("demo", (world) =>
  TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer).pipe(
    Layer.provide(Layer.effectDiscard(seedLadder(world.tasksDb))),
  ),
);

const onBoard = <A, E>(use: (board: TaskBoard["Service"]) => Effect.Effect<A, E>) =>
  TaskBoard.use(use);

describe("movesFrom", () => {
  test("lists the moves the task machine takes from a status", () => {
    expect(movesFrom("open")).toEqual(["propose", "draft", "start", "done", "cancel"]);
    expect(movesFrom("proposed")).toEqual(["draft", "open", "cancel"]);
    expect(movesFrom("done")).toEqual(["open", "start"]);
    expect(movesFrom("blocked")).toEqual([]);
  });
});

layer(boardLayer, { excludeTestServices: true })("the task board over a tasks project", (it) => {
  it.effect("lists the registered projects, and says every field and move is supported", () =>
    Effect.gen(function* () {
      const seen = yield* onBoard((board) =>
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
    }),
  );

  it.effect("creates, edits, labels, prioritises and moves a task through the tracker", () =>
    Effect.gen(function* () {
      const shown = yield* onBoard((board) =>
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
    }),
  );

  it.effect("a move the task's status does not allow fails with the tracker's reason", () =>
    Effect.gen(function* () {
      const failure = yield* onBoard((board) =>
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
    }),
  );

  it.effect(
    "hold names a paused project a dispatch would override, and a dispatch overrides it",
    () =>
      Effect.gen(function* () {
        const world = yield* ScratchWorld;
        for (const [paused, held] of [
          [true, Option.some("the project is paused")],
          [false, Option.none()],
        ] as const) {
          world.writePolicy((policy) => ({
            ...policy,
            projects: { ...policy.projects, demo: { ...policy.projects["demo"], paused } },
          }));
          const seen = yield* onBoard((board) =>
            Effect.gen(function* () {
              const id = yield* board.create({
                project: "demo",
                title: "go",
                description: "",
                labels: [],
              });
              return {
                hold: yield* board.hold(id),
                // The override ignores the pause: it gets as far as the fleet, which here is idle.
                dispatch: yield* board.dispatch(id).pipe(Effect.flip),
              };
            }),
          );
          expect(seen.hold).toEqual(held);
          expect(seen.dispatch.detail).toContain("this fleet is idle");
        }
      }),
  );
});
