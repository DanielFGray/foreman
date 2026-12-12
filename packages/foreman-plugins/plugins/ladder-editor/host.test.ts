import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, SubscriptionRef } from "effect";
import { scratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import { foremanLadderOn } from "../../src/foreman-ladder.ts";
import { definePlugin, makePluginHost } from "../../src/plugin-host.ts";
import { makePanelBoard, Panels } from "../top-bar/panels.ts";
import ladderEditor from "./index.ts";

const rig = readFileSync(
  join(import.meta.dir, "..", "..", "..", "foreman", "e2e", "registry.sql"),
  "utf8",
);

/** The top bar's panel board, without the bar. */
const panelBoard = definePlugin({
  id: "panels",
  provide: [Panels],
  activate: (context) =>
    makePanelBoard.pipe(Effect.flatMap(({ board }) => context.provide(Panels, board))),
});

describe("the ladder editor in a plugin host", () => {
  test("waits for foreman-ladder and the top bar's panels, then offers its command to the palette", async () => {
    const store = scratchStore();
    await Effect.runPromise(seed(rig).pipe(Effect.provide(store.layer)));
    const program = Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* host.load(ladderEditor);
      yield* Effect.sleep("50 millis");
      expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe("waiting");
      expect(yield* SubscriptionRef.get(host.commands)).toEqual([]);

      yield* host.load(foremanLadderOn(store.layer, testLoginsLayer));
      yield* Effect.sleep("50 millis");
      expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe("waiting");

      yield* host.load(panelBoard);
      for (let waited = 0; waited < 4000; waited += 25) {
        const phases = (yield* host.status).map((one) => one.phase);
        if (phases.length === 3 && phases.every((phase) => phase === "active")) break;
        yield* Effect.sleep("25 millis");
      }
      const commands = yield* SubscriptionRef.get(host.commands);
      expect(
        commands.map((command) => `${command.plugin}/${command.id}: ${command.title}`),
      ).toEqual(["ladder-editor/open: ladder: open editor"]);
      expect(yield* commands[0]!.run).toEqual(Option.none());
    });
    await Effect.runPromise(Effect.scoped(program).pipe(Effect.timeout("10 seconds")));
    store.cleanup();
  });
});
