import { expect, it } from "@effect/vitest";
import { Effect, Option, Stream, SubscriptionRef } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { until, waitFor } from "foreman/test-wait";
import { drawn } from "../../src/panel-fixture.ts";
import type { Selectable } from "../../src/selection.ts";
import { boxOf, reading, token } from "./fixtures.ts";
import { Dashboard } from "./index.ts";

/** The panel over one reading, once it shows a project. */
const mounted = (view: FactoryView) =>
  Effect.gen(function* () {
    const selection = yield* SubscriptionRef.make(Option.none<Selectable>());
    const panel = yield* drawn(Dashboard(Stream.make(view), selection));
    yield* until(() => panel.elements("button").length > 0, "a project's card");
    return { ...panel, selection };
  });

it.live("shows each project with tasks: its count, its steps and what needs the operator", () =>
  Effect.gen(function* () {
    const panel = yield* mounted(
      reading([
        boxOf("alpha", [
          token({ key: "a", lane: "queue" }),
          token({ key: "b", lane: "authoring", state: "running", node: "author" }),
          token({ key: "c", lane: "needs-you" }),
        ]),
        boxOf("bravo", []),
        boxOf("charlie", [token({ key: "d", project: "charlie" })]),
      ]),
    );
    expect(panel.elements("button").map(({ text }) => text)).toEqual(["alpha", "charlie"]);
    expect(panel.line()).toContain("3 tasks");
    expect(panel.line()).toContain("1 need you");
    // A step's count wears the colour of its tasks' state.
    const roleOf = (step: string) =>
      panel
        .elements("row")
        .find(({ text }) => text === `1 ${step}`)
        ?.children()[0]?.props["role"];
    expect(roleOf("queued")).toBe("warning");
    expect(roleOf("author")).toBe("status_working");
  }),
);

it.live("a click on a project selects it", () =>
  Effect.gen(function* () {
    const panel = yield* mounted(reading([boxOf("alpha", [token()])]));
    yield* panel.click("alpha");
    yield* waitFor(Effect.map(SubscriptionRef.get(panel.selection), Option.isSome));
    expect(yield* SubscriptionRef.get(panel.selection)).toEqual(
      Option.some({ _tag: "Project", name: "alpha" }),
    );
  }),
);
