import { ScratchWorld } from "foreman/scratch-world";
import { until, waitFor } from "foreman/test-wait";
import { connectionAt } from "tasks";
import { expect, layer } from "@effect/vitest";
import { Effect, Equal, Layer, Option, Schema, Stream, SubscriptionRef } from "effect";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { TaskBoard } from "foreman/task-board";
import type { Graph } from "../../src/foreman-client.ts";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { graphOf } from "./fixtures.ts";
import { Tasks } from "./index.ts";
import { height, width } from "./layout.ts";
import { sample } from "./sample.ts";

/** One task board over a scratch world with the ladder seeded, for the whole file. */
const boardLayer = ScratchWorld.with("demo", (world) =>
  TaskBoard.layerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer).pipe(
    Layer.provide(Layer.effectDiscard(seedLadder(world.tasksDb))),
  ),
);

type Board = Parameters<typeof Tasks>[1];

/** The panel over the fleet's task `graph`, with `selected` picked. */
const mounted = (options: {
  readonly board: Board;
  readonly graph: Stream.Stream<typeof Graph.Type, string>;
  readonly selected?: Selectable;
}) =>
  Effect.gen(function* () {
    const selection = yield* SubscriptionRef.make(Option.fromUndefinedOr(options.selected));
    const page = yield* drawn(Tasks(options.graph, options.board, selection));
    const strings = (value: unknown) => Option.getOrElse(decodeStrings(value), () => []);
    const input = (placeholder: string) =>
      page.elements("input").find(({ props }) => props["placeholder"] === placeholder);
    /** The picker of projects: the one select whose first option is this title. */
    const picker = () =>
      page.elements("select").find(({ props }) => strings(props["options"])[0] === "Projects…");
    return {
      ...page,
      input,
      list: () => page.elements("list")[0],
      items: () => strings(page.elements("list")[0]?.props["items"]),
      projects: () => strings(picker()?.props["options"]),
      pickProject: (index: number) => expect(picker()?.send("select", { index })).toBe(true),
      type: (placeholder: string, value: string) =>
        expect(input(placeholder)?.send("change", { value })).toBe(true),
      select: (next: Selectable) => SubscriptionRef.set(selection, Option.some(next)),
      deselect: SubscriptionRef.set(selection, Option.none()),
      /** Waits until the selection is `next`. */
      selects: (next: Selectable) =>
        waitFor(
          Effect.map(SubscriptionRef.get(selection), (now) => Equal.equals(now, Option.some(next))),
          "the selection",
        ),
    };
  });

const decodeStrings = Schema.decodeUnknownOption(Schema.Array(Schema.String));
const project = (name: string): Selectable => ({ _tag: "Project", name });

layer(boardLayer, { excludeTestServices: true })("tasks panel", (it) => {
  it.effect("creates a task in the selected project, and a row selects its task", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const panel = yield* mounted({ board, graph: graphOf(board), selected: project("demo") });
      // An empty project says so, with no empty list under the filters.
      yield* until(() => panel.texts().includes("no task matches"));
      expect(panel.list()).toBeUndefined();

      panel.type("title", "write the docs");
      yield* until(() =>
        panel.elements("button").some((one) => one.text === "create" && !one.props["disabled"]),
      );
      yield* panel.click("create");
      yield* until(() => panel.items().length === 1);
      const [task] = yield* board.tasks("demo");
      expect(panel.items()).toEqual([`${task?.id} [open] p2 write the docs`]);
      // The panel holds no edit form: a task is edited in the detail panel.
      expect(panel.hasButton("save")).toBe(false);

      panel.list()?.send("select", { index: 0 });
      yield* panel.selects({ _tag: "Task", id: task?.id ?? "", project: "demo" });
      expect((yield* board.tasks("demo"))[0]).toMatchObject({ status: "open" });
    }),
  );

  it.effect("the list and the graph share one filter and one selection", () =>
    Effect.gen(function* () {
      const board = yield* TaskBoard;
      const id = "ts-tree";
      const graph = [
        ...sample,
        { ...sample[1]!, id, project: "demo", epic: null, title: "Tree card" },
      ];
      const panel = yield* mounted({
        board,
        graph: Stream.make(graph),
        selected: project("demo"),
      });
      yield* until(() => panel.items().length === 1);

      panel.type("Find task", "nothing like it");
      yield* until(() => panel.texts().includes("no task matches"));
      panel.type("Find task", "tree");
      yield* until(() => panel.items().length === 1);

      yield* panel.click("Graph");
      yield* until(() => panel.elements("shapes").length === 1);
      expect(panel.list()).toBeUndefined();
      yield* until(() => panel.texts().some((text) => text.startsWith("1 tasks")));
      expect(panel.input("Find task")?.props["value"]).toBe("tree");

      // The one node stands in the middle of the drawing.
      panel.elements("shapes")[0]?.send("press", { x: width / 2, y: height / 2 });
      yield* panel.selects({ _tag: "Task", id, project: "demo" });

      yield* panel.click("List");
      yield* until(() => panel.list()?.props["selected"] === 0);
      expect(panel.input("Find task")?.props["value"]).toBe("tree");
      // A selected project selects no row.
      yield* panel.select(project("demo"));
      yield* until(() => panel.list()?.props["selected"] === null);
    }),
  );

  it.effect("shows the selected project and the pinned ones, and every project with neither", () =>
    Effect.gen(function* () {
      const board: Board = {
        projects: Effect.succeed(["Studio", "Hosting"]),
        create: () => Effect.die("this test writes nothing"),
      };
      const panel = yield* mounted({
        board,
        graph: Stream.make(sample),
        selected: project("Studio"),
      });
      const rows = () =>
        panel
          .items()
          .map((row) => row.split(" ")[0] ?? "")
          .toSorted();
      const studio = ["a", "b", "c", "d", "e", "f", "g", "h"];
      const show = (...ids: ReadonlyArray<string>) =>
        until(() => rows().join() === ids.join(), `the rows ${ids.join()}`);
      yield* show(...studio);
      yield* panel.select(project("Hosting"));
      yield* show("i");

      // Pin Studio: both show. The picker lists the selected project first.
      expect(panel.projects().map((option) => option.split(" ")[1])).toEqual([
        undefined,
        "projects",
        "Hosting",
        "Studio",
      ]);
      panel.pickProject(3);
      yield* show(...studio, "i");
      expect(panel.projects()).toContain("− Studio");

      // The pin keeps Studio, and Hosting leaves with the selection.
      yield* panel.select(project("Studio"));
      yield* show(...studio);

      // "All projects" clears the pins, and with nothing selected every project shows.
      panel.pickProject(1);
      yield* panel.deselect;
      yield* show(...studio, "i");
    }),
  );
});
