import { world } from "foreman/scratch-demo-world";
import { listening, until as untilTrue } from "foreman/test-wait";
import { connectionAt } from "tasks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { idleFleet } from "foreman/idle-fleet";
import { noQuota } from "foreman/offline-host";
import { seedLadder, testLoginsLayer } from "foreman/scratch-store";
import { PluginContract, type Op } from "../../src/contract.ts";
import { foremanTrackerOn } from "../../src/foreman-tracker.ts";
import { makePluginHost } from "../../src/plugin-host.ts";
import { pluginServer } from "../../src/server.ts";
import { TaskGraphs } from "../../src/foreman-client.ts";
import { Tracker } from "../../src/foreman-tracker.ts";
import { definePlugin } from "../../src/plugin-host.ts";
import { Panels } from "../top-bar/panels.ts";
import tasks from "./index.ts";
import { graphOf } from "./fixtures.ts";

// A port far from foreman serve's (7341) and the plugin host's (7342).
const PORT = 17443;

beforeAll(() => Effect.runPromise(seedLadder(world.tasksDb)));

/** The fleet's task graph, read from the task store, and the top bar's board of panels. */
const surroundings = [
  definePlugin({
    id: "foreman-client",
    inject: { board: Tracker },
    provide: [TaskGraphs],
    activate: (context, { board }) => context.provide(TaskGraphs, graphOf(board)),
  }),
  definePlugin({
    id: "top-bar",
    provide: [Panels],
    activate: (context) => context.provide(Panels, { list: () => Effect.void }),
  }),
];

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("the tasks plugin in a real plugin host", () => {
  test("follows the canvas's focus, and creates a task through the Tracker service", async () => {
    const program = Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* host.load(
        foremanTrackerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer),
      );
      for (const plugin of surroundings) yield* host.load(plugin);
      yield* host.load(tasks);
      yield* Effect.forkScoped(Layer.launch(pluginServer(host, PORT)));
      yield* Effect.promise(() => listening(PORT));

      const client = yield* RpcClient.make(PluginContract).pipe(
        Effect.provide(yield* Layer.build(canvasClient)),
      );
      const ops: Array<Op> = [];
      let view = "";
      let closable = false;
      yield* Effect.forkScoped(
        client.Views().pipe(
          Stream.runForEach((frame) =>
            Effect.sync(() => {
              if (frame._tag === "Opened") {
                view = frame.view;
                closable = frame.closable;
              }
              if (frame._tag === "Patch") ops.push(...frame.ops);
            }),
          ),
        ),
      );
      const until = (check: () => boolean) => Effect.promise(() => untilTrue(check));
      const ids = (tag: string) =>
        ops.flatMap((op) => (op._tag === "Create" && op.tag === tag ? [op.id] : []));
      const texts = () =>
        ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? [op.text] : []));
      const event = (node: number, name: string, payload: unknown) =>
        client.Event({ view, node, event: name, payload });

      yield* until(() => view !== "" && ids("button").length > 4);
      // The canvas settles on project demo: the panel loads its tasks.
      yield* client.Focus({ project: "demo" });
      // The inputs are the search, the new task's title and the form's; the
      // buttons are the view switch (2), the done toggle and reset, then create.
      const [, newTitle] = ids("input") as [number, number];
      const [, , , , create] = ids("button") as [number, number, number, number, number];
      expect(yield* event(newTitle, "change", { value: "from the canvas" })).toBe(true);
      yield* until(() =>
        ops.some((op) => op._tag === "Prop" && op.id === create && op.value === false),
      );
      expect(yield* event(create, "click", {})).toBe(true);
      yield* until(() => texts().some((text) => text.startsWith("created ts-")));
      yield* until(() =>
        ops.some(
          (op) =>
            op._tag === "Prop" &&
            op.name === "items" &&
            Array.isArray(op.value) &&
            op.value.some((row) => String(row).endsWith("from the canvas")),
        ),
      );

      // The title bar's close button shuts the panel: its content is replaced by an empty stack.
      expect(closable).toBe(true);
      const mark = ops.length;
      expect(yield* event(0, "close", {})).toBe(true);
      yield* until(() => ops.slice(mark).some((op) => op._tag === "Insert" && op.parent === 0));
    }).pipe(Effect.scoped);
    await Effect.runPromise(program);
  });

  // The test files of one process share the scratch store, so this one leaves it as it found it.
  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM items WHERE project = 'demo'`;
      }).pipe(Effect.provide(connectionAt(world.tasksDb))),
    ),
  );
});
