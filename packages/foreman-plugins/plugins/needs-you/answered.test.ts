import { describe, expect, test } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { RowAction } from "foreman/ui-contract";
import { EMPTY_FLEET, type FleetState } from "../../../foreman/src/dispatcher/model.ts";
import { factoryOf } from "../../../foreman/src/factory.ts";
import { publishedOf } from "../../../foreman/src/published.ts";
import type { Item } from "../../../foreman/src/records.ts";
import { offersOf } from "../task-detail/offers.ts";
import { needsYou } from "./index.ts";

const question: Item = {
  id: "ts-asked",
  title: "What holds release storage?",
  status: "done",
  project: "demo",
  type: "task",
  priority: 2,
  labels: ["question", "answered-from:ts-decided"],
  description: "",
  parent: Option.none(),
  lastActivityAt: new Date(0),
  closedAt: Option.none(),
  createdAt: new Date(0),
  updatedAt: new Date(0),
  definitionOfDone: Option.none(),
  runs: [],
  charges: [],
  parked: undefined,
  tip: undefined,
};

describe("a question answered from a decision", () => {
  test("is selected from its row and offers overrule, though the floor draws no token", () => {
    const state: FleetState = {
      ...EMPTY_FLEET,
      projects: [
        {
          name: "demo",
          directory: "/work/demo",
          verify: undefined,
          preview: undefined,
          removing: false,
        },
      ],
      decisions: [
        {
          task: question,
          worker: undefined,
          kind: undefined,
          cause: { _tag: "Answered", detail: "answered from decision ts-decided" },
        },
      ],
    };
    const view = factoryOf(publishedOf(state, Option.none()), []);
    expect(view.boxes.flatMap((box) => box.tokens)).toEqual([]);

    expect(needsYou(view, []).map((row) => row.fly)).toEqual([
      { _tag: "Unplaced", project: "demo", id: "ts-asked" },
    ]);
    const sent: Array<[string, RowAction]> = [];
    const offers = offersOf(view, {
      run: (id, action) => Effect.sync(() => void sent.push([id, action])),
    });
    expect(offers.map((offer) => [offer.label, offer.target])).toEqual([
      ["overrule", { _tag: "Task", id: "ts-asked", project: "demo" }],
    ]);
    Effect.runSync(offers[0]!.run(""));
    expect(sent).toEqual([["ts-asked", { _tag: "overrule" }]]);
  });
});
