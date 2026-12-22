import { expect, it } from "@effect/vitest";
import { Effect, Option, SubscriptionRef } from "effect";
import type { Selectable } from "../../src/selection.ts";
import { boxOf, reading, token } from "../dashboard/fixtures.ts";
import { entriesOf } from "./entries.ts";

const view = reading([
  boxOf("alpha", [
    token({ key: "ts-1", label: "fix the belt", project: "alpha", terminal: "t9" }),
    token({ key: "ts-2", label: "write docs", project: "alpha" }),
    token({ key: "ts-3", label: "done long ago", project: "alpha", state: "landed" }),
  ]),
]);

it.effect("each project and each open task is an entry that selects it", () =>
  Effect.gen(function* () {
    const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
    const [project, running, queued, ...rest] = entriesOf(view, selection);
    expect(rest).toEqual([]);
    expect([project?.title, running?.title, queued?.title]).toEqual([
      "alpha",
      "fix the belt",
      "write docs",
    ]);
    const choose = (entry: typeof project) =>
      Effect.gen(function* () {
        const terminal = yield* entry?.run ?? Effect.succeedNone;
        return [
          Option.getOrNull(yield* SubscriptionRef.get(selection)),
          Option.getOrNull(terminal),
        ];
      });
    expect(yield* choose(project)).toEqual([{ _tag: "Project", name: "alpha" }, null]);
    // A task with an agent opens its terminal too.
    expect(yield* choose(running)).toEqual([{ _tag: "Task", id: "ts-1", project: "alpha" }, "t9"]);
    expect(yield* choose(queued)).toEqual([{ _tag: "Task", id: "ts-2", project: "alpha" }, null]);
  }),
);
