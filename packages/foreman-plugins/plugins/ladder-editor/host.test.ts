import { describe, expect, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, SubscriptionRef } from "effect";
import { ScratchStore, seed, testLoginsLayer } from "foreman/scratch-store";
import { connectionAt } from "tasks";
import { foremanLadderOn } from "../../src/foreman-ladder.ts";
import { definePlugin, makePluginHost } from "../../src/plugin-host.ts";
import { makePanelBoard, Panels, type Panel } from "../top-bar/panels.ts";
import ladderEditor from "./index.ts";
import { HANG_GUARD, waitFor, quiet } from "foreman/test-wait";

const rig = readFileSync(
  join(import.meta.dirname, "..", "..", "..", "foreman", "e2e", "registry.sql"),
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
  it.live(
    "waits for foreman-ladder and the top bar's panels, then offers its command to the palette",
    () =>
      Effect.gen(function* () {
        const store = connectionAt((yield* ScratchStore).file);
        yield* seed(rig).pipe(Effect.provide(store));
        const host = yield* makePluginHost;
        yield* host.load(ladderEditor);
        yield* quiet();
        expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe(
          "waiting",
        );
        expect(yield* SubscriptionRef.get(host.commands)).toEqual([]);

        yield* host.load(foremanLadderOn(store, testLoginsLayer));
        yield* quiet();
        expect((yield* host.status).find((one) => one.id === "ladder-editor")?.phase).toBe(
          "waiting",
        );

        yield* host.load(panelBoard);
        yield* waitFor(
          Effect.map(
            host.status,
            (status) => status.length === 3 && status.every((one) => one.phase === "active"),
          ),
          "every plugin active",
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
      }).pipe(Effect.timeout(HANG_GUARD), Effect.provide(ScratchStore.layer)),
  );
});
