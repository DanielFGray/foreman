import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, SubscriptionRef } from "effect";
import { scratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import { foremanLadderOn } from "../../src/foreman-ladder.ts";
import { definePlugin, makePluginHost } from "../../src/plugin-host.ts";
import { makePanelBoard, Panels, type Panel } from "../top-bar/panels.ts";
import ladderEditor from "./index.ts";
import { HANG_GUARD, quiet, until } from "foreman/test-wait";

const rig = readFileSync(
  join(import.meta.dir, "..", "..", "..", "foreman", "e2e", "registry.sql"),
  "utf8",
);

/** The panels the board lists, for the test to read. */
let listed: SubscriptionRef.SubscriptionRef<ReadonlyArray<Panel>>;

/** The top bar's panel board, without the bar. */
const panelBoard = definePlugin({
  id: "panels",
  provide: [Panels],
  activate: (context) =>
    makePanelBoard.pipe(
      Effect.flatMap(({ board, panels }) => {
        listed = panels;
        return context.provide(Panels, board);
      }),
    ),
});

describe("the ladder editor in a plugin host", () => {
  test("waits for foreman-ladder and the top bar's panels, then offers its command to the palette", async () => {
    const store = scratchStore();
    await Effect.runPromise(seed(rig).pipe(Effect.provide(store.layer)));
    const program = Effect.gen(function* () {
      const host = yield* makePluginHost;
      yield* host.load(ladderEditor);
      yield* Effect.promise(() => quiet());
      expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe("waiting");
      expect(yield* SubscriptionRef.get(host.commands)).toEqual([]);

      yield* host.load(foremanLadderOn(store.layer, testLoginsLayer));
      yield* Effect.promise(() => quiet());
      expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe("waiting");

      yield* host.load(panelBoard);
      yield* Effect.promise(() =>
        until(async () => {
          const status = await Effect.runPromise(host.status);
          return status.length === 3 && status.every((one) => one.phase === "active");
        }, "every plugin active"),
      );
      const commands = yield* SubscriptionRef.get(host.commands);
      expect(
        commands.map((command) => `${command.plugin}/${command.id}: ${command.title}`),
      ).toEqual(["ladder-editor/open: ladder: open editor"]);
      expect(yield* commands[0]!.run).toEqual(Option.none());

      // The title bar's close button closes the panel the palette command opened.
      const [panel] = yield* SubscriptionRef.get(listed);
      expect(yield* SubscriptionRef.get(panel!.open)).toBe(true);
      const view = (yield* SubscriptionRef.get(host.views)).find(
        (one) => one.plugin === "ladder-editor",
      );
      yield* view!.spec.close!;
      expect(yield* SubscriptionRef.get(panel!.open)).toBe(false);
    });
    await Effect.runPromise(Effect.scoped(program).pipe(Effect.timeout(HANG_GUARD)));
    store.cleanup();
  });
});
