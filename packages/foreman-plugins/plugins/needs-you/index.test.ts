import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit, Scope, Stream } from "effect";
import type { FactoryAlert } from "foreman/factory-view";
import type { Op } from "../../src/contract.ts";
import { NO_CANVAS, viewOf } from "../../src/views.ts";
import { makeWireHost } from "../../src/wire-host.ts";
import type { Item as Waiting } from "../agent-attention/attention.ts";
import { boxOf, reading, token } from "../dashboard/fixtures.ts";
import { NeedsYouList, needsYou } from "./index.ts";
import { until } from "foreman/test-wait";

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
  test("a blocked terminal's row carries the question its program reports", () => {
    const asking: Waiting = {
      ...waiting("t7", 5, "beta / 2"),
      question: "answer: Which branch? (main · develop)",
    };
    expect(needsYou(reading([]), [asking])).toEqual([
      {
        mark: "status_blocked",
        project: "",
        text: "blocked · beta / 2 · answer: Which branch? (main · develop)",
        since: 5,
        fly: { _tag: "Terminal", address: "t7" },
      },
    ]);
  });

  test("a checkup that waits for an answer is the first row, ahead of alerts and older waits", () => {
    const view = { ...reading([]), alerts: [alert({})] };
    const checkup: Waiting = { ...waiting("t3", 9, "checkup"), checkup: true };
    const texts = needsYou(view, [waiting("t1", 1), checkup]).map((row) => row.text);
    expect(texts).toEqual(["blocked · checkup", "dispatcher stopped", "blocked · t1"]);
    const finished = needsYou(view, [{ ...checkup, urgency: "done" }]).map((row) => row.text);
    expect(finished).toEqual(["dispatcher stopped", "finished · checkup"]);
  });

  test("one list: foreman's alerts in its order, then waiting terminals oldest first; a task whose agent waits is that card's row", () => {
    const view = {
      ...reading([boxOf("demo", [token({ key: "ts-1", terminal: "t1" }), token({ key: "ts-2" })])]),
      alerts: [
        alert({ scope: "task", key: "ts-1", project: "demo", text: "review stopped" }),
        alert({ scope: "task", key: "ts-2", project: "demo", text: "needs you: landing returned" }),
        alert({ scope: "line", project: "demo", text: "held: dirty" }),
        alert({}),
      ],
    };
    const rows = needsYou(view, [waiting("t9", 5, "beta / 1"), waiting("t1", 9, "demo / 1")]);
    expect(rows).toEqual([
      {
        mark: "token_waiting",
        project: "demo",
        text: "landing returned",
        since: null,
        fly: { _tag: "Task", project: "demo", id: "ts-2" },
      },
      {
        mark: "status_blocked",
        project: "demo",
        text: "held: dirty",
        since: null,
        fly: { _tag: "Project", project: "demo" },
      },
      { mark: "status_blocked", project: "", text: "dispatcher stopped", since: null, fly: null },
      {
        mark: "status_blocked",
        project: "",
        text: "blocked · beta / 1",
        since: 5,
        fly: { _tag: "Terminal", address: "t9" },
      },
      {
        mark: "status_blocked",
        project: "",
        text: "blocked · demo / 1",
        since: 9,
        fly: { _tag: "Terminal", address: "t1" },
      },
    ]);
  });

  it.live("a row's click flies to what it names, and a row with nowhere to fly is text", () =>
    Effect.gen(function* () {
      const view = {
        ...reading([]),
        alerts: [
          alert({ scope: "task", key: "ts-2", project: "demo", text: "x" }),
          alert({}),
          alert({ key: "ts-3", project: "demo", text: "y", actions: ["overrule"] }),
        ],
      };
      const commands: Array<unknown> = [];
      const patches: Array<Op> = [];
      const wire = makeWireHost((ops) => void patches.push(...ops));
      const scope = Scope.makeUnsafe();
      yield* viewOf(
        "needs-you",
        "hud.left",
        "Needs you",
        NeedsYouList(Stream.make(view), Stream.make([waiting("t9", 1)])),
      )
        .mount(wire, {
          command: (command) =>
            Effect.sync(() => {
              commands.push(command);
            }),
          ...NO_CANVAS,
        })
        .pipe(Effect.provideService(Scope.Scope, scope));
      // The rows' ages and the title that counts them come in separate commits.
      yield* until(
        () =>
          patches.some(
            (op) => op._tag === "Prop" && op.name === "title" && op.value === "needs you · 4",
          ) && patches.some((op) => op._tag === "Prop" && op.name === "figure" && op.value !== ""),
        "the rows and their title",
      );
      const prop = (id: number, name: string) => {
        const found = patches.findLast(
          (op) => op._tag === "Prop" && op.id === id && op.name === name,
        );
        return found?._tag === "Prop" ? found.value : undefined;
      };
      expect(patches).toContainEqual(
        expect.objectContaining({ _tag: "Prop", name: "title", value: "needs you · 4" }),
      );
      const lines = patches.flatMap((op) =>
        op._tag === "Create" && op.tag === "line" ? [op.id] : [],
      );
      expect(lines.map((id) => [prop(id, "mark"), prop(id, "text"), prop(id, "wrap")])).toEqual([
        ["status_blocked", "x · demo", true],
        ["status_blocked", "dispatcher stopped", true],
        ["status_blocked", "y · demo", true],
        ["status_blocked", "blocked · t9", true],
      ]);
      // The terminal has waited since 1 ms after the epoch: its age is in days.
      expect(prop(lines[3]!, "figure")).toEqual(expect.stringMatching(/^\d+d \d+h$/));
      expect(prop(lines[0]!, "figure")).toBe("");
      const listening = patches.flatMap((op) => (op._tag === "Listen" ? [op.id] : []));
      expect(listening).toEqual([lines[0]!, lines[2]!, lines[3]!]);
      const buttons = [lines[0]!, lines[3]!, lines[2]!];
      wire.event(buttons[0]!, "click", {});
      wire.event(buttons[1]!, "click", {});
      wire.event(buttons[2]!, "click", {});
      yield* until(() => commands.length === 4, "every click's commands");
      expect(commands).toEqual([
        { _tag: "PanToTask", project: "demo", id: "ts-2" },
        { _tag: "FocusTerminal", address: "t9" },
        { _tag: "PanTo", project: "demo" },
        { _tag: "Select", selection: { _tag: "Task", id: "ts-3", project: "demo" } },
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
