import { describe, expect, test } from "bun:test";
import { Effect, Exit, Scope, Stream } from "effect";
import type { FactoryAlert } from "foreman/factory-view";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import type { Item as Waiting } from "../agent-attention/attention.ts";
import { boxOf, reading, token } from "../dashboard/fixtures.ts";
import { NeedsYouList, needsYou } from "./index.ts";

const alert = (over: Partial<FactoryAlert>): FactoryAlert => ({
  scope: "floor",
  key: null,
  project: null,
  text: "dispatcher stopped",
  detail: null,
  actions: [],
  ...over,
});

const waiting = (address: string, since: number, title = address): Waiting => ({
  address,
  urgency: "blocked",
  title,
  since,
});

describe("needs you", () => {
  test("one list: foreman's alerts in its order, then waiting terminals oldest first; a task whose agent waits is that card's row", () => {
    const view = {
      ...reading([boxOf("demo", [token({ key: "ts-1", terminal: "t1" }), token({ key: "ts-2" })])]),
      alerts: [
        alert({ scope: "task", key: "ts-1", project: "demo", text: "review stopped" }),
        alert({ scope: "task", key: "ts-2", project: "demo", text: "landing returned" }),
        alert({ scope: "line", project: "demo", text: "held: dirty" }),
        alert({}),
      ],
    };
    const rows = needsYou(view, [waiting("t9", 5, "beta / 1"), waiting("t1", 9, "demo / 1")]);
    expect(rows).toEqual([
      { text: "demo: landing returned", fly: { _tag: "Task", project: "demo", id: "ts-2" } },
      { text: "demo: held: dirty", fly: { _tag: "Project", project: "demo" } },
      { text: "dispatcher stopped", fly: null },
      { text: "beta / 1: blocked", fly: { _tag: "Terminal", address: "t9" } },
      { text: "demo / 1: blocked", fly: { _tag: "Terminal", address: "t1" } },
    ]);
  });

  test("a row's click flies to what it names, and a row with nowhere to fly is text", async () => {
    const view = {
      ...reading([]),
      alerts: [alert({ scope: "task", key: "ts-2", project: "demo", text: "x" }), alert({})],
    };
    const commands: Array<unknown> = [];
    const patches: Array<Op> = [];
    const wire = makeWireHost((ops) => patches.push(...ops));
    const scope = Scope.makeUnsafe();
    await Effect.runPromise(
      viewOf(
        "needs-you",
        "hud.left",
        NeedsYouList(Stream.make(view), Stream.make([waiting("t9", 1)])),
      )
        .mount(wire, {
          command: (command) => Effect.sync(() => void commands.push(command)),
          ...NO_CANVAS,
        })
        .pipe(Effect.provideService(Scope.Scope, scope)),
    );
    await Effect.runPromise(Effect.sleep("30 millis"));
    const texts = patches.flatMap((op) =>
      op._tag === "Text" || op._tag === "SetText" ? [op.text] : [],
    );
    expect(texts).toContain("needs you: 3");
    expect(texts).toContain("dispatcher stopped");
    const buttons = patches.flatMap((op) =>
      op._tag === "Create" && op.tag === "button" ? [op.id] : [],
    );
    expect(buttons).toHaveLength(2);
    wire.event(buttons[0]!, "click", {});
    wire.event(buttons[1]!, "click", {});
    await Effect.runPromise(Effect.sleep("30 millis"));
    expect(commands).toEqual([
      { _tag: "PanToTask", project: "demo", id: "ts-2" },
      { _tag: "FocusTerminal", address: "t9" },
    ]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
