import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Option, Stream, SubscriptionRef } from "effect";
import type { FactoryAlert } from "foreman/factory-view";
import { quiet, until } from "foreman/test-wait";
import type { Item as Waiting } from "../../src/attention.ts";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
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
  key: `blocked@${since}`,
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
        goal: { _tag: "Terminal", address: "t7" },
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
        mark: "warning",
        project: "demo",
        text: "landing returned",
        since: null,
        goal: { _tag: "Task", project: "demo", id: "ts-2" },
      },
      {
        mark: "status_blocked",
        project: "demo",
        text: "held: dirty",
        since: null,
        goal: { _tag: "Project", name: "demo" },
      },
      { mark: "status_blocked", project: "", text: "dispatcher stopped", since: null, goal: null },
      {
        mark: "status_blocked",
        project: "",
        text: "blocked · beta / 1",
        since: 5,
        goal: { _tag: "Terminal", address: "t9" },
      },
      {
        mark: "status_blocked",
        project: "",
        text: "blocked · demo / 1",
        since: 9,
        goal: { _tag: "Terminal", address: "t1" },
      },
    ]);
  });

  it.live("a click opens what the row names, and a row that names nothing has no click", () =>
    Effect.gen(function* () {
      const view = {
        ...reading([]),
        alerts: [
          alert({ scope: "task", key: "ts-2", project: "demo", text: "x" }),
          alert({}),
          alert({ project: "demo", text: "held" }),
        ],
      };
      const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
      const list = yield* drawn(
        NeedsYouList(Stream.make(view), Stream.make([waiting("t9", 1)]), selection),
      );
      const rows = () => list.elements("line");
      // The rows' ages and the title that counts them come in separate commits.
      yield* until(
        () =>
          list.elements("panel")[0]?.props["title"] === "needs you · 4" &&
          rows()[3]?.props["figure"] !== "",
        "the rows and their title",
      );
      expect(rows().map(({ props }) => props["text"])).toEqual([
        "x · demo",
        "dispatcher stopped",
        "held · demo",
        "blocked · t9",
      ]);
      // The terminal has waited since 1 ms after the epoch: its age is in days.
      expect(rows()[3]?.props["figure"]).toEqual(expect.stringMatching(/^\d+d \d+h$/));
      const picks = (index: number) =>
        Effect.gen(function* () {
          const took = rows()[index]?.send("click", {});
          yield* quiet();
          return [took, Option.getOrNull(yield* SubscriptionRef.get(selection))];
        });
      expect(yield* picks(1)).toEqual([false, null]);
      expect(yield* picks(0)).toEqual([true, { _tag: "Task", project: "demo", id: "ts-2" }]);
      expect(yield* picks(2)).toEqual([true, { _tag: "Project", name: "demo" }]);
      yield* picks(3);
      expect(list.opened()).toEqual(["t9"]);
    }),
  );
});
