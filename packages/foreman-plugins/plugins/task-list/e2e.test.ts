import { world } from "foreman/scratch-demo-world";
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
import taskList from "./index.ts";

// A port far from foreman serve's (7341) and the plugin host's (7342).
const PORT = 17443;

beforeAll(() => Effect.runPromise(seedLadder(world.tasksDb)));

const canvasClient = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${PORT}/rpc`)),
  Layer.provide(RpcSerialization.layerJson),
);

describe("the task-list plugin in a real plugin host", () => {
  test("follows the canvas's focus, and creates a task through the Tracker service", async () => {
    const program = Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* host.load(
        foremanTrackerOn(idleFleet, noQuota, connectionAt(world.tasksDb), testLoginsLayer),
      );
      yield* host.load(taskList);
      yield* Effect.forkScoped(Layer.launch(pluginServer(host, PORT)));
      yield* Effect.sleep("300 millis");

      const client = yield* RpcClient.make(PluginContract).pipe(
        Effect.provide(yield* Layer.build(canvasClient)),
      );
      const ops: Array<Op> = [];
      let view = "";
      yield* Effect.forkScoped(
        client.Views().pipe(
          Stream.runForEach((frame) =>
            Effect.sync(() => {
              if (frame._tag === "Opened") view = frame.view;
              if (frame._tag === "Patch") ops.push(...frame.ops);
            }),
          ),
        ),
      );
      const until = (check: () => boolean) =>
        Effect.gen(function* () {
          for (let waited = 0; waited < 8000 && !check(); waited += 50) {
            yield* Effect.sleep("50 millis");
          }
          expect(check()).toBe(true);
        });
      const ids = (tag: string) =>
        ops.flatMap((op) => (op._tag === "Create" && op.tag === tag ? [op.id] : []));
      const texts = () =>
        ops.flatMap((op) => (op._tag === "Text" || op._tag === "SetText" ? [op.text] : []));
      const event = (node: number, name: string, payload: unknown) =>
        client.Event({ view, node, event: name, payload });

      yield* until(() => view !== "" && ids("button").length === 9);
      // The canvas settles on project demo: the panel loads its tasks.
      yield* client.Focus({ project: "demo" });
      const [newTitle] = ids("input") as [number];
      const [create] = ids("button") as [number];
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
    }).pipe(Effect.scoped);
    await Effect.runPromise(program);
  }, 30_000);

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
